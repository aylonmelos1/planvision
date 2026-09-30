import path from "node:path";
import { randomUUID } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import multer, { MulterError } from "multer";
import { z } from "zod";
import { catalogItemById } from "./catalog";
import { PlanvisionError } from "./errors";
import { appendAnalysisTraceEvent } from "./logger";
import { finalizeReports } from "./pipeline";
import { Storage } from "./storage";
import { AnalysisRepository, BBox, CandidateStatus, Catalog, ReviewSnapshot } from "./types";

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
  action: z.enum(["accept", "reject", "move", "resize", "reclassify"]),
  itemId: z.string().optional(),
  bbox: bboxSchema.optional()
});

const addFindingSchema = z.object({ sheetId: z.string().min(1), itemId: z.string().min(1), bbox: bboxSchema });
const reviewStatusSchema = z.enum(["suggested", "accepted", "corrected", "rejected"]);
const candidateStatusSchema = z.enum(["classified", "ambiguous", "unclassified", "rejected"]);
const updateCandidateSchema = z.object({ action: z.enum(["classify", "reject"]), itemId: z.string().optional() });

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

function safeOperationalMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || "erro desconhecido");
  return message
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/(MUSE_API_KEY|DATABASE_URL|REDIS_URL)\s*[=:]\s*[^\s"']+/gi, "$1=<redacted>")
    .slice(0, 400);
}

function validatePdf(file: Express.Multer.File | undefined): Express.Multer.File {
  if (!file) throw new PlanvisionError("PDF_REQUIRED", "Envie um arquivo PDF para começar");
  if (file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") throw new PlanvisionError("INVALID_PDF", "O arquivo enviado não parece ser um PDF válido");
  return file;
}

async function withReviewHistory<T>(repo: AnalysisRepository, analysisId: string, label: string, operation: () => Promise<T>): Promise<T> {
  const before: ReviewSnapshot = await repo.getReviewSnapshot(analysisId);
  const result = await operation();
  const after: ReviewSnapshot = await repo.getReviewSnapshot(analysisId);
  await repo.recordReviewHistory(analysisId, label, before, after);
  return result;
}

const findingHistoryLabels = {
  accept: "Aceitar ocorrência",
  reject: "Descartar ocorrência",
  move: "Corrigir posição",
  resize: "Ajustar área",
  reclassify: "Reclassificar ocorrência"
} as const;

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
      dependencies.logger.info("analysis_created", { analysisId: id, filename: file.originalname, bytes: file.size });
      try {
        await dependencies.enqueue(id);
        dependencies.logger.info("analysis_enqueue_confirmed", { analysisId: id });
        res.status(202).json({ analysis });
      } catch (error) {
        const message = "O arquivo foi recebido, mas não foi possível iniciar o processamento. O PDF foi preservado para você tentar novamente.";
        await dependencies.repo.failAnalysis(id, "QUEUE_ENQUEUE_FAILED", message);
        dependencies.logger.error("analysis_enqueue_failed", {
          analysisId: id,
          message: safeOperationalMessage(error)
        });
        await appendAnalysisTraceEvent(dependencies.storage, id, "error", "analysis_failed", {
          code: "QUEUE_ENQUEUE_FAILED",
          message,
          source: "api"
        }).catch((traceError) => dependencies.logger.warn("analysis_trace_persist_failed", {
          analysisId: id,
          sourceEvent: "analysis_failed",
          message: safeOperationalMessage(traceError)
        }));
        res.status(202).json({ analysis: await dependencies.repo.getAnalysis(id) });
      }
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

  app.get("/api/v1/analyses/:id/events", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      let events: unknown[] = [];
      let totalEvents = 0;
      let lastEventAt: string | undefined;
      let lastEvent: string | undefined;
      let lastLevel: string | undefined;
      let traceAvailable = false;
      try {
        const text = await dependencies.storage.readJobText(req.params.id, "artifacts/analysis-trace.jsonl");
        const parsed = text.split("\n").filter(Boolean).flatMap((line) => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
        events = parsed.slice(-250);
        totalEvents = parsed.length;
        const latest = parsed[parsed.length - 1] as Record<string, unknown> | undefined;
        lastEventAt = typeof latest?.timestamp === "string" ? latest.timestamp : undefined;
        lastEvent = typeof latest?.event === "string" ? latest.event : undefined;
        lastLevel = typeof latest?.level === "string" ? latest.level : undefined;
        traceAvailable = true;
      } catch {
        // A análise ainda pode estar em andamento antes do primeiro flush.
      }
      res.json({ events, totalEvents, lastEventAt, lastEvent, lastLevel, traceAvailable });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/history", async (req, res) => {
    try {
      const history = await dependencies.repo.getReviewHistory(req.params.id);
      res.json({ history });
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

  app.get("/api/v1/analyses/:id/candidates", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const status = typeof req.query.status === "string" ? candidateStatusSchema.parse(req.query.status) as CandidateStatus : undefined;
      const candidates = await dependencies.repo.listCandidates(req.params.id, {
        sheetId: typeof req.query.sheetId === "string" ? req.query.sheetId : undefined,
        status
      });
      res.json({ candidates: candidates.map((candidate) => ({
        ...candidate,
        item: candidate.selectedItemId ? catalogItemById(dependencies.catalog, candidate.selectedItemId) : undefined,
        alternatives: candidate.alternatives.map((alternative) => ({
          ...alternative,
          item: catalogItemById(dependencies.catalog, alternative.itemId)
        }))
      })) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/candidates/:candidateId", async (req, res) => {
    try {
      const input = updateCandidateSchema.parse(req.body);
      const candidate = await withReviewHistory(dependencies.repo, req.params.id, input.action === "classify" ? "Classificar candidato" : "Descartar candidato", () => dependencies.repo.updateCandidate(req.params.id, req.params.candidateId, input));
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ candidate: {
        ...candidate,
        item: candidate.selectedItemId ? catalogItemById(dependencies.catalog, candidate.selectedItemId) : undefined,
        alternatives: candidate.alternatives.map((alternative) => ({ ...alternative, item: catalogItemById(dependencies.catalog, alternative.itemId) }))
      }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/findings/:findingId", async (req, res) => {
    try {
      const input = updateFindingSchema.parse(req.body);
      const finding = await withReviewHistory(dependencies.repo, req.params.id, findingHistoryLabels[input.action], () => dependencies.repo.updateFinding(req.params.id, req.params.findingId, input));
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ finding: { ...finding, item: catalogItemById(dependencies.catalog, finding.itemId) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/findings", async (req, res) => {
    try {
      const input = addFindingSchema.parse(req.body) as { sheetId: string; itemId: string; bbox: BBox };
      const finding = await withReviewHistory(dependencies.repo, req.params.id, "Adicionar ocorrência", () => dependencies.repo.addFinding(req.params.id, input));
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.status(201).json({ finding: { ...finding, item: catalogItemById(dependencies.catalog, finding.itemId) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/history/undo", async (req, res) => {
    try {
      const history = await dependencies.repo.undoReviewHistory(req.params.id);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ history });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/history/redo", async (req, res) => {
    try {
      const history = await dependencies.repo.redoReviewHistory(req.params.id);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ history });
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
