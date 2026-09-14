import path from "node:path";
import { randomUUID } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import multer, { MulterError } from "multer";
import { z } from "zod";
import { catalogItemById } from "./catalog";
import { PlanvisionError } from "./errors";
import { finalizeReports } from "./pipeline";
import { Storage } from "./storage";
import { AnalysisRepository, BBox, Catalog } from "./types";

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export type ServerDependencies = {
  repo: AnalysisRepository;
  storage: Storage;
  catalog: Catalog;
  enqueue: (analysisId: string) => Promise<void>;
  logger: LoggerLike;
  singleUserPassword?: string;
  maxUploadBytes?: number;
};

const bboxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
  coordinateSpace: z.literal("normalized").default("normalized")
}).refine((value) => value.x + value.width <= 1.001 && value.y + value.height <= 1.001, "A área precisa ficar dentro da prancha");

const updateFindingSchema = z.object({
  action: z.enum(["accept", "reject", "move", "reclassify"]),
  itemId: z.string().optional(),
  bbox: bboxSchema.optional()
});

const addFindingSchema = z.object({ sheetId: z.string().min(1), itemId: z.string().min(1), bbox: bboxSchema });
const reviewStatusSchema = z.enum(["suggested", "accepted", "corrected", "rejected"]);

function sendError(res: Response, error: unknown): void {
  if (error instanceof PlanvisionError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: { code: "INVALID_INPUT", message: error.issues[0]?.message || "Confira os campos informados" } });
    return;
  }
  if (error instanceof MulterError) {
    const message = error.code === "LIMIT_FILE_SIZE" ? "O PDF passa do limite de tamanho permitido" : "Não foi possível receber esse arquivo";
    res.status(400).json({ error: { code: error.code, message } });
    return;
  }
  const message = error instanceof Error ? error.message : "Erro interno";
  res.status(500).json({ error: { code: "INTERNAL_ERROR", message } });
}

function validatePdf(file: Express.Multer.File | undefined): Express.Multer.File {
  if (!file) throw new PlanvisionError("PDF_REQUIRED", "Envie um arquivo PDF para começar");
  if (file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") throw new PlanvisionError("INVALID_PDF", "O arquivo enviado não parece ser um PDF válido");
  return file;
}

export function createApp(dependencies: ServerDependencies): express.Express {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: dependencies.maxUploadBytes || 200 * 1024 * 1024 } });
  const publicDir = path.resolve(process.cwd(), "public");

  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(publicDir));

  app.get("/healthz", async (_req, res) => {
    res.json({ ok: true, service: "planvision" });
  });

  app.use("/api", (req, res, next) => {
    if (!dependencies.singleUserPassword || req.header("x-planvision-password") === dependencies.singleUserPassword) {
      next();
      return;
    }
    res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Informe a senha de acesso" } });
  });

  app.get("/api/v1/catalog/items", (_req, res) => {
    res.json({ version: dependencies.catalog.version, items: dependencies.catalog.items });
  });

  app.post("/api/v1/analyses", upload.single("file"), async (req, res) => {
    try {
      const file = validatePdf(req.file);
      const name = typeof req.body.name === "string" && req.body.name.trim()
        ? req.body.name.trim().slice(0, 160)
        : path.basename(file.originalname, path.extname(file.originalname));
      const id = randomUUID();
      await dependencies.storage.saveUpload(id, file.originalname, file.buffer);
      const inputSha256 = await dependencies.storage.hashFile(path.join(dependencies.storage.jobDir(id), "original.pdf"));
      const analysis = await dependencies.repo.createAnalysis({ id, name, originalFilename: file.originalname, inputSha256, catalogVersion: dependencies.catalog.version });
      await dependencies.enqueue(id);
      res.status(202).json({ analysis });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/v1/analyses/:id", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      res.json({ analysis });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/sheets", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const sheets = await dependencies.repo.listSheets(req.params.id);
      res.json({ sheets: sheets.map((sheet) => ({
        id: sheet.id,
        pageNumber: sheet.pageNumber,
        widthPt: sheet.widthPt,
        heightPt: sheet.heightPt,
        rotation: sheet.rotation,
        sheetType: sheet.sheetType,
        name: sheet.name,
        text: sheet.text,
        ocrUsed: sheet.ocrUsed,
        countRegion: sheet.countRegion,
        excludedRegions: sheet.excludedRegions,
        previewUrl: `/api/v1/analyses/${req.params.id}/sheets/${sheet.id}/preview`
      })) });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/sheets/:sheetId/preview", async (req, res) => {
    try {
      const sheets = await dependencies.repo.listSheets(req.params.id);
      const sheet = sheets.find((candidate) => candidate.id === req.params.sheetId);
      if (!sheet?.previewPath) throw new PlanvisionError("PREVIEW_NOT_FOUND", "Prévia da prancha não encontrada", 404);
      res.sendFile(dependencies.storage.safeDownloadPath(sheet.previewPath));
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/findings", async (req, res) => {
    try {
      const findings = await dependencies.repo.listFindings(req.params.id, {
        sheetId: typeof req.query.sheetId === "string" ? req.query.sheetId : undefined,
        itemId: typeof req.query.itemId === "string" ? req.query.itemId : undefined,
        reviewStatus: typeof req.query.reviewStatus === "string" ? reviewStatusSchema.parse(req.query.reviewStatus) : undefined
      });
      res.json({ findings: findings.map((finding) => ({ ...finding, item: catalogItemById(dependencies.catalog, finding.itemId) })) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/findings/:findingId", async (req, res) => {
    try {
      const input = updateFindingSchema.parse(req.body);
      const finding = await dependencies.repo.updateFinding(req.params.id, req.params.findingId, input);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ finding: { ...finding, item: catalogItemById(dependencies.catalog, finding.itemId) } });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/findings", async (req, res) => {
    try {
      const input = addFindingSchema.parse(req.body) as { sheetId: string; itemId: string; bbox: BBox };
      const finding = await dependencies.repo.addFinding(req.params.id, input);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.status(201).json({ finding: { ...finding, item: catalogItemById(dependencies.catalog, finding.itemId) } });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/approve", async (req, res) => {
    try {
      const analysis = await dependencies.repo.approveAnalysis(req.params.id);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ analysis });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/artifacts/:kind", async (req, res) => {
    try {
      const kind = req.params.kind;
      if (kind !== "csv" && kind !== "md") throw new PlanvisionError("ARTIFACT_INVALID", "Relatório não reconhecido", 404);
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (analysis.status !== "approved") throw new PlanvisionError("REPORT_NOT_READY", "Aprove a análise antes de baixar os relatórios", 409);
      const artifact = await dependencies.repo.getArtifact(req.params.id, kind);
      if (!artifact) throw new PlanvisionError("ARTIFACT_NOT_FOUND", "O relatório ainda não foi gerado", 404);
      res.download(dependencies.storage.safeDownloadPath(artifact.path), kind === "csv" ? "quantificacao.csv" : "relatorio.md");
    } catch (error) { sendError(res, error); }
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => sendError(res, error));
  return app;
}
