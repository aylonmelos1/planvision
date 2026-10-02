import path from "node:path";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import multer, { MulterError } from "multer";
import { z } from "zod";
import { catalogItemById } from "../../infrastructure/catalog";
import { PlanvisionError } from "../../domain/errors";
import { appendAnalysisTraceEvent } from "../../infrastructure/logger";
import { finalizeReports } from "../../application/analysis/pipeline";
import { buildReviewFeedbackDraft } from "../../application/learning/review-feedback";
import { Storage } from "../../infrastructure/storage";
import { AnalysisRepository, BBox, CandidateStatus, Catalog, ReviewFeedbackAction, ReviewFeedbackTarget, ReviewSnapshot, SymbolImageUpload, SymbolLibraryInput, SymbolReferenceImage } from "../../domain/types";
import type { MuseConfig } from "../../adapters/ai/muse";
import { draftSymbolFromImages } from "../../adapters/ai/symbol-image-drafter";
import type { AppConfig } from "../../config/index";
import { clearedSecretSetting, isSecretRuntimeSetting, makeRuntimeSettingRecord, runtimeSettingsView } from "../../application/settings/runtime-settings";
import { encryptSettingSecret, hasValidSettingsEncryptionKey } from "../../infrastructure/settings-crypto";
import { formatVisualDescriptionProfile, parseVisualProfile } from "../../domain/visual-description";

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
  adminPassword?: string;
  maxUploadBytes?: number;
  muse?: MuseConfig;
  runtimeConfig?: AppConfig;
  getRuntimeConfig?: () => Promise<AppConfig>;
  databaseSettingsEnabled?: boolean;
};

const ADMIN_SESSION_COOKIE = "planvision_admin";
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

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
const updateCandidateSchema = z.object({ action: z.enum(["classify", "reject"]), itemId: z.string().optional(), bbox: bboxSchema.optional() });
const learningFeedbackQuerySchema = z.object({
  analysisId: z.string().optional(),
  effectiveOnly: z.enum(["true", "false"]).default("true"),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0)
});
const runtimeSettingsBodySchema = z.object({
  values: z.record(z.string(), z.unknown()).default({}),
  secrets: z.record(z.string(), z.string()).default({}),
  clearSecrets: z.array(z.string()).max(20).default([]),
  resetKeys: z.array(z.string()).max(50).default([])
}).strict();
const symbolLibraryBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(4_000),
  visualDescription: z.string().trim().max(4_000).optional().default(""),
  visualProfile: z.unknown().optional(),
  category: z.string().trim().min(1).max(120),
  unit: z.string().trim().min(1).max(24).default("un"),
  measurementType: z.enum(["point", "line_area"]),
  aliases: z.array(z.string().trim().min(1).max(120)).max(40).default([]),
  changeNote: z.string().trim().max(500).default("Atualização da biblioteca"),
  removeImageIds: z.array(z.string().uuid()).max(20).default([])
});

function parseMultipartList(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return [];
  try { return JSON.parse(value); } catch { return value.split(/[\n,;]/).map((entry) => entry.trim()).filter(Boolean); }
}

function parseSymbolLibraryBody(body: Record<string, unknown>): SymbolLibraryInput {
  let visualProfile = body.visualProfile;
  if (typeof visualProfile === "string" && visualProfile.trim()) {
    try { visualProfile = JSON.parse(visualProfile); } catch { visualProfile = undefined; }
  }
  const parsed = symbolLibraryBodySchema.parse({
    ...body,
    aliases: parseMultipartList(body.aliases),
    removeImageIds: parseMultipartList(body.removeImageIds),
    visualProfile
  });
  const profile = parseVisualProfile(parsed.visualProfile);
  if (profile) profile.source = "human_reviewed";
  return {
    ...parsed,
    visualProfile: profile,
    visualDescription: parsed.visualDescription || (profile ? formatVisualDescriptionProfile(profile) : "")
  };
}

function adminSignature(secret: string, issuedAt: number, expiresAt: number): string {
  return createHmac("sha256", secret).update(`${issuedAt}.${expiresAt}`).digest("base64url");
}

function adminCookieToken(secret: string, now = Date.now()): string {
  const expiresAt = now + ADMIN_SESSION_TTL_MS;
  return `${now}.${expiresAt}.${adminSignature(secret, now, expiresAt)}`;
}

function cookieFromHeader(header: string | undefined, name: string): string | undefined {
  return header?.split(";").map((entry) => entry.trim()).find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
}

function validAdminCookie(header: string | undefined, secret: string | undefined, now = Date.now()): boolean {
  if (!secret) return false;
  const token = cookieFromHeader(header, ADMIN_SESSION_COOKIE);
  const parts = token?.split(".");
  if (!parts || parts.length !== 3) return false;
  const issuedAt = Number(parts[0]);
  const expiresAt = Number(parts[1]);
  if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt > now || expiresAt <= now || expiresAt - issuedAt > ADMIN_SESSION_TTL_MS) return false;
  const expected = Buffer.from(adminSignature(secret, issuedAt, expiresAt));
  const actual = Buffer.from(parts[2]);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function passwordsMatch(provided: string, expected: string): boolean {
  const left = createHash("sha256").update(provided).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function adminCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "strict" as const, secure, path: "/api/v1/admin", maxAge: ADMIN_SESSION_TTL_MS };
}

function requireAdminSession(dependencies: ServerDependencies) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!dependencies.adminPassword) {
      res.status(503).json({ error: { code: "ADMIN_AUTH_NOT_CONFIGURED", message: "ADMIN_PASSWORD está ausente ou ainda usa o valor de exemplo. Defina uma senha própria no .env e reinicie o PlanVision." } });
      return;
    }
    if (!validAdminCookie(req.headers.cookie, dependencies.adminPassword)) {
      res.status(401).json({ error: { code: "ADMIN_SESSION_REQUIRED", message: "Entre na sessão administrativa para continuar" } });
      return;
    }
    next();
  };
}

function publicCatalogItem<T extends Catalog["items"][number]>(item: T): Omit<T, "referenceImages"> & { referenceImages?: Array<Omit<SymbolReferenceImage, "dataBase64"> & { imageUrl: string }> } {
  const { referenceImages, ...rest } = item;
  return {
    ...rest,
    referenceImages: referenceImages?.map(({ dataBase64: _dataBase64, ...image }) => ({
      ...image,
      imageUrl: `/api/v1/admin/symbols/images/${image.id}`
    }))
  };
}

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
    const message = error.code === "LIMIT_FILE_SIZE" ? "O arquivo ultrapassa o limite de tamanho permitido" : "Não foi possível receber esse arquivo";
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

function routeParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

function validatePdf(file: Express.Multer.File | undefined): Express.Multer.File {
  if (!file) throw new PlanvisionError("PDF_REQUIRED", "Envie um arquivo PDF para começar");
  if (file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") throw new PlanvisionError("INVALID_PDF", "O arquivo enviado não parece ser um PDF válido");
  return file;
}

function symbolImageUploads(files: unknown): SymbolImageUpload[] {
  const entries = Array.isArray(files) ? files as Express.Multer.File[] : [];
  return entries.map((file) => {
    const bytes = file.buffer;
    const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    const mediaType: SymbolReferenceImage["mediaType"] | undefined = isPng ? "image/png" : isJpeg ? "image/jpeg" : isWebp ? "image/webp" : undefined;
    if (!mediaType || file.mimetype !== mediaType) throw new PlanvisionError("INVALID_SYMBOL_IMAGE", "Use uma imagem PNG, JPEG ou WebP válida");
    return { filename: file.originalname, mediaType, bytes };
  });
}

async function withReviewHistory<T>(
  repo: AnalysisRepository,
  analysisId: string,
  label: string,
  feedback: { action: ReviewFeedbackAction; targetType: ReviewFeedbackTarget; targetId: string | ((result: T) => string) },
  operation: () => Promise<T>
): Promise<T> {
  const before: ReviewSnapshot = await repo.getReviewSnapshot(analysisId);
  const sheets = await repo.listSheets(analysisId);
  const result = await operation();
  const after: ReviewSnapshot = await repo.getReviewSnapshot(analysisId);
  const targetId = typeof feedback.targetId === "function" ? feedback.targetId(result) : feedback.targetId;
  const draft = buildReviewFeedbackDraft({
    ...feedback,
    targetId,
    before,
    after,
    pageNumbersBySheetId: new Map(sheets.map((sheet) => [sheet.id, sheet.pageNumber]))
  });
  await repo.recordReviewHistory(analysisId, label, before, after, draft);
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
  const adminLoginFailures = new Map<string, { attempts: number; resetAt: number }>();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: dependencies.maxUploadBytes || 200 * 1024 * 1024 } });
  const symbolUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 6, fields: 12, fieldSize: 8_000 } });
  const symbolDraftUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 6 } });
  const publicDir = path.resolve(process.cwd(), "public");
  const getCurrentRuntimeConfig = async (): Promise<AppConfig | undefined> => {
    if (dependencies.getRuntimeConfig) return dependencies.getRuntimeConfig();
    return dependencies.runtimeConfig;
  };
  const uploadPdf = dependencies.getRuntimeConfig
    ? ((req: Request, res: Response, next: NextFunction): void => {
        void dependencies.getRuntimeConfig?.().then((runtimeConfig) => {
          multer({ storage: multer.memoryStorage(), limits: { fileSize: runtimeConfig.maxUploadBytes } }).single("file")(req, res, next);
        }).catch(next);
      })
    : upload.single("file");

  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(publicDir));

  app.get("/healthz", async (_req, res) => {
    res.json({ ok: true, service: "planvision" });
  });

  // Login is deliberately outside the ordinary application-password gate.
  // The rest of the administrative API is protected by its own signed cookie.
  app.post("/api/v1/admin/session", (req, res) => {
    if (!dependencies.adminPassword) {
      res.status(503).json({ error: { code: "ADMIN_AUTH_NOT_CONFIGURED", message: "ADMIN_PASSWORD está ausente ou ainda usa o valor de exemplo. Defina uma senha própria no .env e reinicie o PlanVision." } });
      return;
    }
    const clientKey = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const attempts = adminLoginFailures.get(clientKey);
    if (attempts && attempts.resetAt > now && attempts.attempts >= 5) {
      res.status(429).json({ error: { code: "ADMIN_LOGIN_RATE_LIMITED", message: "Muitas tentativas. Aguarde alguns minutos e tente novamente." } });
      return;
    }
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || !passwordsMatch(password, dependencies.adminPassword)) {
      const next = attempts && attempts.resetAt > now ? attempts : { attempts: 0, resetAt: now + 15 * 60 * 1000 };
      next.attempts += 1;
      adminLoginFailures.set(clientKey, next);
      res.status(401).json({ error: { code: "ADMIN_PASSWORD_INVALID", message: "A senha administrativa não confere" } });
      return;
    }
    adminLoginFailures.delete(clientKey);
    const secure = process.env.NODE_ENV === "production";
    res.cookie(ADMIN_SESSION_COOKIE, adminCookieToken(dependencies.adminPassword), adminCookieOptions(secure));
    res.json({ authenticated: true, expiresInSeconds: ADMIN_SESSION_TTL_MS / 1_000 });
  });

  app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/v1/admin/")) { next(); return; }
    if (!dependencies.singleUserPassword || req.header("x-planvision-password") === dependencies.singleUserPassword) {
      next();
      return;
    }
    res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Informe a senha de acesso" } });
  });

  app.use("/api/v1/admin", requireAdminSession(dependencies));

  app.get("/api/v1/admin/session", (_req, res) => res.json({ authenticated: true }));
  app.delete("/api/v1/admin/session", (_req, res) => {
    res.clearCookie(ADMIN_SESSION_COOKIE, adminCookieOptions(process.env.NODE_ENV === "production"));
    res.json({ authenticated: false });
  });

  app.get("/api/v1/admin/settings", async (_req, res) => {
    try {
      const effectiveConfig = await getCurrentRuntimeConfig();
      if (!effectiveConfig) throw new PlanvisionError("RUNTIME_SETTINGS_UNAVAILABLE", "Configurações de execução indisponíveis neste processo", 503);
      const records = await dependencies.repo.listRuntimeSettings();
      res.json({
        settings: runtimeSettingsView(effectiveConfig, records),
        databaseAvailable: Boolean(dependencies.databaseSettingsEnabled),
        encryptionReady: hasValidSettingsEncryptionKey(effectiveConfig.settingsEncryptionKey),
        requiresRestart: false,
        appliesToNextOperation: true
      });
    } catch (error) { sendError(res, error); }
  });

  app.put("/api/v1/admin/settings", async (req, res) => {
    try {
      if (!dependencies.databaseSettingsEnabled) throw new PlanvisionError("DATABASE_REQUIRED", "Configurações persistentes precisam de PostgreSQL configurado em DATABASE_URL", 503);
      const runtimeConfig = await getCurrentRuntimeConfig();
      if (!runtimeConfig) throw new PlanvisionError("RUNTIME_SETTINGS_UNAVAILABLE", "Configurações de execução indisponíveis neste processo", 503);
      const body = runtimeSettingsBodySchema.parse(req.body);
      const updates = [];
      for (const [key, value] of Object.entries(body.values)) {
        if (isSecretRuntimeSetting(key)) throw new PlanvisionError("SECRET_FIELD_REQUIRED", "Use o campo de segredo para atualizar credenciais", 400);
        updates.push(makeRuntimeSettingRecord(key, value));
      }
      for (const [key, value] of Object.entries(body.secrets)) {
        if (!isSecretRuntimeSetting(key)) throw new PlanvisionError("NOT_A_SECRET_SETTING", "Essa configuração não aceita segredo", 400);
        if (value.length > 5_000) throw new PlanvisionError("INVALID_RUNTIME_SETTING", "A chave informada é muito longa", 400);
        const encryptedSecret = encryptSettingSecret(key, value.trim(), runtimeConfig.settingsEncryptionKey);
        updates.push({ key, encryptedSecret, secretCleared: false, updatedAt: new Date().toISOString() });
      }
      for (const key of body.clearSecrets) updates.push(clearedSecretSetting(key));
      const keys = updates.map((setting) => setting.key);
      for (const key of body.resetKeys) isSecretRuntimeSetting(key);
      const allKeys = [...keys, ...body.resetKeys];
      if (new Set(allKeys).size !== allKeys.length) throw new PlanvisionError("DUPLICATE_RUNTIME_SETTING", "Cada configuração pode aparecer uma vez por salvamento", 400);
      await dependencies.repo.saveRuntimeSettings(updates, body.resetKeys);
      const records = await dependencies.repo.listRuntimeSettings();
      const effectiveConfig = await getCurrentRuntimeConfig();
      if (!effectiveConfig) throw new PlanvisionError("RUNTIME_SETTINGS_UNAVAILABLE", "Configurações de execução indisponíveis neste processo", 503);
      res.json({
        saved: true,
        settings: runtimeSettingsView(effectiveConfig, records),
        databaseAvailable: true,
        encryptionReady: hasValidSettingsEncryptionKey(runtimeConfig.settingsEncryptionKey),
        requiresRestart: false,
        appliesToNextOperation: true
      });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/admin/symbols", async (req, res) => {
    try {
      const includeInactive = req.query.includeInactive === "true";
      const [items, catalog] = await Promise.all([dependencies.repo.getSymbolLibrary(includeInactive), dependencies.repo.getCurrentCatalog()]);
      res.json({ version: catalog.version, items: items.map((item) => ({ ...publicCatalogItem(item), active: item.active, createdAt: item.createdAt, updatedAt: item.updatedAt })) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/admin/symbols/image-draft", symbolDraftUpload.array("referenceImages", 6), async (req, res) => {
    try {
      const uploaded = symbolImageUploads(req.files);
      if (uploaded.length === 0) throw new PlanvisionError("IMAGE_DRAFT_REQUIRED", "Selecione ao menos uma imagem de referência.");
      const runtimeConfig = await getCurrentRuntimeConfig();
      const draft = await draftSymbolFromImages(runtimeConfig?.muse || dependencies.muse || {
        enabled: false, baseUrl: "https://api.meta.ai/v1", model: "", apiKey: undefined
      }, uploaded.map((image) => ({ filename: image.filename, mediaType: image.mediaType, bytes: Buffer.from(image.bytes) })));
      res.json({ draft, saved: false });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/admin/symbols", symbolUpload.array("referenceImages", 6), async (req, res) => {
    try {
      const input = parseSymbolLibraryBody(req.body as Record<string, unknown>);
      const images = symbolImageUploads(req.files);
      const item = await dependencies.repo.createSymbolLibraryItem(input, images);
      res.status(201).json({ item: { ...publicCatalogItem(item), active: item.active, createdAt: item.createdAt, updatedAt: item.updatedAt } });
    } catch (error) { sendError(res, error); }
  });

  app.put("/api/v1/admin/symbols/:itemId", symbolUpload.array("referenceImages", 6), async (req, res) => {
    try {
      const input = parseSymbolLibraryBody(req.body as Record<string, unknown>);
      const images = symbolImageUploads(req.files);
      const item = await dependencies.repo.updateSymbolLibraryItem(String(req.params.itemId), input, images);
      res.json({ item: { ...publicCatalogItem(item), active: item.active, createdAt: item.createdAt, updatedAt: item.updatedAt } });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/admin/symbols/:itemId/active", async (req, res) => {
    try {
      const active = z.object({ active: z.boolean() }).parse(req.body).active;
      const item = await dependencies.repo.setSymbolLibraryItemActive(req.params.itemId, active);
      res.json({ item: { ...publicCatalogItem(item), active: item.active, createdAt: item.createdAt, updatedAt: item.updatedAt } });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/admin/symbols/:itemId/versions", async (req, res) => {
    try { res.json({ versions: await dependencies.repo.getSymbolLibraryVersions(req.params.itemId) }); }
    catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/admin/symbols/images/:imageId", async (req, res) => {
    try {
      const image = await dependencies.repo.getSymbolLibraryImage(req.params.imageId);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=300");
      res.type(image.mediaType).send(Buffer.from(image.bytes));
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/catalog/items", async (_req, res) => {
    try {
      const catalog = await dependencies.repo.getCurrentCatalog();
      res.json({ version: catalog.version, items: catalog.items.map(publicCatalogItem) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses", uploadPdf, async (req, res) => {
    try {
      const file = validatePdf(req.file);
      const name = typeof req.body.name === "string" && req.body.name.trim()
        ? req.body.name.trim().slice(0, 160)
        : path.basename(file.originalname, path.extname(file.originalname));
      const id = randomUUID();
      await dependencies.storage.saveUpload(id, file.originalname, file.buffer);
      const inputSha256 = await dependencies.storage.hashFile(path.join(dependencies.storage.jobDir(id), "original.pdf"));
      const currentCatalog = await dependencies.repo.getCurrentCatalog();
      const analysis = await dependencies.repo.createAnalysis({ id, name, originalFilename: file.originalname, inputSha256, catalogVersion: currentCatalog.version });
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

  app.get("/api/v1/analyses/:id/catalog", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.json({ version: catalog.version, source: catalog.source, items: catalog.items.map(publicCatalogItem) });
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

  app.get("/api/v1/learning/feedback", async (req, res) => {
    try {
      const query = learningFeedbackQuerySchema.parse(req.query);
      const result = await dependencies.repo.listReviewFeedback({
        analysisId: query.analysisId,
        effectiveOnly: query.effectiveOnly === "true",
        limit: query.limit,
        offset: query.offset
      });
      res.json({ ...result, effectiveOnly: query.effectiveOnly === "true" });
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
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      const findings = await dependencies.repo.listFindings(req.params.id, {
        sheetId: typeof req.query.sheetId === "string" ? req.query.sheetId : undefined,
        itemId: typeof req.query.itemId === "string" ? req.query.itemId : undefined,
        reviewStatus: typeof req.query.reviewStatus === "string" ? reviewStatusSchema.parse(req.query.reviewStatus) : undefined
      });
      res.json({ findings: findings.map((finding) => ({ ...finding, item: publicCatalogItem(catalogItemById(catalog, finding.itemId)) })) });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/candidates", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      const status = typeof req.query.status === "string" ? candidateStatusSchema.parse(req.query.status) as CandidateStatus : undefined;
      const candidates = await dependencies.repo.listCandidates(req.params.id, {
        sheetId: typeof req.query.sheetId === "string" ? req.query.sheetId : undefined,
        status
      });
      res.json({ candidates: candidates.map((candidate) => ({
        ...candidate,
        item: candidate.selectedItemId ? publicCatalogItem(catalogItemById(catalog, candidate.selectedItemId)) : undefined,
        alternatives: candidate.alternatives.map((alternative) => ({
          ...alternative,
          item: publicCatalogItem(catalogItemById(catalog, alternative.itemId))
        }))
      })) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/candidates/:candidateId/symbol-image-draft", symbolDraftUpload.single("referenceImage"), async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const candidateId = routeParam(req.params.candidateId);
      const analysis = await dependencies.repo.getAnalysis(analysisId);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const candidate = (await dependencies.repo.listCandidates(analysisId)).find((entry) => entry.candidateId === candidateId);
      if (!candidate || !["ambiguous", "unclassified"].includes(candidate.status)) throw new PlanvisionError("CANDIDATE_NOT_REVIEWABLE", "Só é possível criar um item a partir de um candidato pendente de classificação", 409);
      const images = symbolImageUploads(req.file ? [req.file] : []);
      if (images.length !== 1) throw new PlanvisionError("IMAGE_DRAFT_REQUIRED", "Gere um recorte do símbolo antes de pedir sugestões.");
      const runtimeConfig = await getCurrentRuntimeConfig();
      const draft = await draftSymbolFromImages(runtimeConfig?.muse || dependencies.muse || {
        enabled: false, baseUrl: "https://api.meta.ai/v1", model: "", apiKey: undefined
      }, images.map((image) => ({ filename: image.filename, mediaType: image.mediaType, bytes: Buffer.from(image.bytes) })));
      res.json({ draft, saved: false });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/candidates/:candidateId/create-symbol", symbolUpload.array("referenceImages", 1), async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const candidateId = routeParam(req.params.candidateId);
      const analysis = await dependencies.repo.getAnalysis(analysisId);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const candidate = (await dependencies.repo.listCandidates(analysisId)).find((entry) => entry.candidateId === candidateId);
      if (!candidate || !["ambiguous", "unclassified"].includes(candidate.status)) throw new PlanvisionError("CANDIDATE_NOT_REVIEWABLE", "Só é possível criar um item a partir de um candidato pendente de classificação", 409);
      const input = parseSymbolLibraryBody(req.body as Record<string, unknown>);
      let requestedBbox: unknown = req.body.bbox;
      if (typeof requestedBbox === "string") {
        try { requestedBbox = JSON.parse(requestedBbox); }
        catch { throw new PlanvisionError("BBOX_INVALID", "A área escolhida para a referência não é válida"); }
      }
      const bbox = bboxSchema.parse(requestedBbox) as BBox;
      const uploadedImages = symbolImageUploads(req.files);
      if (uploadedImages.length !== 1) throw new PlanvisionError("SYMBOL_REFERENCE_REQUIRED", "A imagem da área selecionada é necessária para cadastrar o símbolo.");
      const anchor = candidate.evidence.anchorText || candidate.candidateId;
      const sheet = (await dependencies.repo.listSheets(analysisId)).find((entry) => entry.id === candidate.sheetId);
      const images = uploadedImages.map((image) => ({ ...image, caption: `Recorte de referência confirmado na página ${sheet?.pageNumber || candidate.sheetId}; rótulo observado: ${anchor}` }));
      const result = await withReviewHistory(
        dependencies.repo,
        analysisId,
        `Criar símbolo e classificar candidato: ${input.name}`,
        { action: "classify_candidate", targetType: "candidate", targetId: candidateId },
        async () => {
          const item = await dependencies.repo.createSymbolLibraryItem(input, images);
          await dependencies.repo.addSymbolToAnalysisCatalog(analysisId, item.id);
          const updatedCandidate = await dependencies.repo.updateCandidate(analysisId, candidateId, {
            action: "classify", itemId: item.id, bbox
          });
          return { item, candidate: updatedCandidate };
        }
      );
      await finalizeReports(analysisId, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(analysisId);
      res.status(201).json({
        item: { id: result.item.id, name: result.item.name, category: result.item.category, itemVersion: result.item.itemVersion, origin: result.item.origin },
        candidate: {
          ...result.candidate,
          item: publicCatalogItem(catalogItemById(catalog, result.item.id)),
          alternatives: result.candidate.alternatives.map((alternative) => ({ ...alternative, item: publicCatalogItem(catalogItemById(catalog, alternative.itemId)) }))
        },
        history: await dependencies.repo.getReviewHistory(analysisId)
      });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/candidates/:candidateId", async (req, res) => {
    try {
      const input = updateCandidateSchema.parse(req.body);
      const candidate = await withReviewHistory(
        dependencies.repo,
        req.params.id,
        input.action === "classify" ? "Classificar candidato" : "Descartar candidato",
        { action: input.action === "classify" ? "classify_candidate" : "reject_candidate", targetType: "candidate", targetId: req.params.candidateId },
        () => dependencies.repo.updateCandidate(req.params.id, req.params.candidateId, input)
      );
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.json({ candidate: {
        ...candidate,
        item: candidate.selectedItemId ? publicCatalogItem(catalogItemById(catalog, candidate.selectedItemId)) : undefined,
        alternatives: candidate.alternatives.map((alternative) => ({ ...alternative, item: publicCatalogItem(catalogItemById(catalog, alternative.itemId)) }))
      }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/findings/:findingId", async (req, res) => {
    try {
      const input = updateFindingSchema.parse(req.body);
      const finding = await withReviewHistory(
        dependencies.repo,
        req.params.id,
        findingHistoryLabels[input.action],
        { action: input.action, targetType: "finding", targetId: req.params.findingId },
        () => dependencies.repo.updateFinding(req.params.id, req.params.findingId, input)
      );
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.json({ finding: { ...finding, item: publicCatalogItem(catalogItemById(catalog, finding.itemId)) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/findings", async (req, res) => {
    try {
      const input = addFindingSchema.parse(req.body) as { sheetId: string; itemId: string; bbox: BBox };
      const finding = await withReviewHistory(
        dependencies.repo,
        req.params.id,
        "Adicionar ocorrência",
        { action: "add", targetType: "finding", targetId: (result) => result.id },
        () => dependencies.repo.addFinding(req.params.id, input)
      );
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.status(201).json({ finding: { ...finding, item: publicCatalogItem(catalogItemById(catalog, finding.itemId)) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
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
