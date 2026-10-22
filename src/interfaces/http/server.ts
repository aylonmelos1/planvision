import path from "node:path";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { open, rm } from "node:fs/promises";
import { captureHttpException } from "../../infrastructure/error-tracking";
import express, { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import multer, { MulterError } from "multer";
import sharp from "sharp";
import { z } from "zod";
import { catalogItemById } from "../../infrastructure/catalog";
import { PlanvisionError } from "../../domain/errors";
import { appendAnalysisTraceEvent } from "../../infrastructure/logger";
import { finalizeReports } from "../../application/analysis/pipeline";
import { cleanupDeletedAnalysisStorage } from "../../application/analysis/analysis-storage-cleanup";
import { buildReviewFeedbackDraft } from "../../application/learning/review-feedback";
import { buildReviewGroups, buildReviewGroupsDetailed } from "../../application/review-groups";
import { Storage } from "../../infrastructure/storage";
import { AnalysisRecord, AnalysisRepository, BBox, CandidateStatus, Catalog, DiscardReasonCode, Finding, ReviewFeedbackAction, ReviewFeedbackTarget, ReviewSnapshot, ReviewTransaction, SymbolImageUpload, SymbolLibraryInput, SymbolLibraryRecord, SymbolReferenceImage } from "../../domain/types";
import type { MuseConfig } from "../../adapters/ai/muse";
import { draftSymbolFromImages } from "../../adapters/ai/symbol-image-drafter";
import type { AppConfig } from "../../config/index";
import { runtimeEnvironment } from "../../config/index";
import { clearedSecretSetting, isSecretRuntimeSetting, makeRuntimeSettingRecord, runtimeSettingsView, validateRuntimeSettingSecret } from "../../application/settings/runtime-settings";
import { encryptSettingSecret, hasValidSettingsEncryptionKey } from "../../infrastructure/settings-crypto";
import { formatVisualDescriptionProfile, parseVisualProfile } from "../../domain/visual-description";
import { ACCESS_PERMISSIONS, AccessPermission, Principal, canAccessAnalysisWorkspace, canManageUsers, canReadAnalysis, canReviewAnalysis, hasPermission } from "../../domain/access-control";
import { AccessControlService } from "../../application/access-control";
import { EmailAuthenticationService } from "../../application/email-authentication";
import { buildAnalysisMemorial } from "../../application/dossier/analysis-memorial";
import { summarizeAiUsage } from "../../infrastructure/ai-usage";
import { recordAnalysisFinal } from "../../infrastructure/observability-metrics";
import { assertAnalysisCanBeReflected, generateAndRecordAnalysisReflection } from "../../application/dossier/generate-analysis-reflection";
import { generateDossierReflection } from "../../adapters/ai/dossier-reflection";
import { createObservabilityMiddleware } from "./observability-middleware";
import { UploadAdmission, type UploadAdmissionLease } from "../../application/analysis/upload-admission";
import { recordUploadBytes, recordUploadLimitRejection, recordUploadRejection } from "../../infrastructure/observability-metrics";

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export type ServerDependencies = {
  repo: AnalysisRepository;
  storage: Storage;
  catalog: Catalog;
  enqueue: (analysisId: string, executionAttempt?: number) => Promise<void>;
  prepareRetry?: (analysisId: string, nextExecutionAttempt: number) => Promise<void>;
  logger: LoggerLike;
  singleUserPassword?: string;
  adminPassword?: string;
  adminUsername?: string;
  accessControl?: AccessControlService;
  emailAuthentication?: EmailAuthenticationService;
  maxUploadBytes?: number;
  maxConcurrentUploadsPerUser?: number;
  maxActiveAnalysesPerUser?: number;
  muse?: MuseConfig;
  runtimeConfig?: AppConfig;
  getRuntimeConfig?: () => Promise<AppConfig>;
  databaseSettingsEnabled?: boolean;
  checkReadiness?: () => Promise<void>;
};

const ADMIN_SESSION_COOKIE = "planvision_admin";
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const ACCESS_SESSION_COOKIE = "planvision_session";
const ACCESS_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const bboxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
  coordinateSpace: z.literal("normalized").default("normalized")
}).refine((value) => value.x + value.width <= 1.001 && value.y + value.height <= 1.001, "A área precisa ficar dentro da prancha");

const discardReasonCodeSchema = z.enum(["not_security_item", "outside_plan_area", "duplicate", "detection_artifact", "wrong_class", "uncertain", "other"]);
const discardReasonFields = {
  discardReasonCode: discardReasonCodeSchema.optional(),
  discardReasonNote: z.string().trim().max(500).optional()
};
const updateFindingSchema = z.object({
  action: z.enum(["accept", "reject", "move", "resize", "reclassify"]),
  itemId: z.string().optional(),
  bbox: bboxSchema.optional(),
  ...discardReasonFields
}).refine((value) => value.action === "reject" || (!value.discardReasonCode && !value.discardReasonNote), "O motivo só pode ser enviado ao descartar")
  .refine((value) => !value.discardReasonNote || value.discardReasonCode, "Escolha uma categoria para o motivo")
  .refine((value) => value.action !== "reject" || Boolean(value.discardReasonCode), "Escolha um motivo para registrar o descarte");

const addFindingSchema = z.object({ sheetId: z.string().min(1), itemId: z.string().min(1), bbox: bboxSchema });
const candidateBboxUpdateSchema = z.object({ bbox: bboxSchema }).strict();
const reviewStatusSchema = z.enum(["suggested", "accepted", "corrected", "rejected"]);
const candidateStatusSchema = z.enum(["classified", "ambiguous", "unclassified", "rejected"]);
const updateCandidateSchema = z.object({ action: z.enum(["classify", "reject"]), itemId: z.string().optional(), bbox: bboxSchema.optional(), ...discardReasonFields })
  .refine((value) => value.action === "reject" || (!value.discardReasonCode && !value.discardReasonNote), "O motivo só pode ser enviado ao descartar")
  .refine((value) => !value.discardReasonNote || value.discardReasonCode, "Escolha uma categoria para o motivo")
  .refine((value) => value.action !== "reject" || Boolean(value.discardReasonCode), "Escolha um motivo para registrar o descarte");
const reviewGroupDecisionSchema = z.object({ action: z.enum(["confirm", "not_item"]), itemId: z.string().min(1).optional(), excludedCandidateIds: z.array(z.string().min(1)).max(500).default([]) }).strict()
  .refine((value) => value.action !== "confirm" || Boolean(value.itemId), "Escolha o item para confirmar o grupo");
const learningFeedbackQuerySchema = z.object({
  analysisId: z.string().optional(),
  effectiveOnly: z.enum(["true", "false"]).default("true"),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0)
});
const analysisListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
  cursorId: z.string().uuid().optional(),
  search: z.string().trim().max(160).optional(),
  status: z.enum(["queued", "inspecting", "detecting", "validating", "ready_for_review", "approved", "failed"]).optional()
}).refine((value) => !value.cursorId || value.offset === 0, "Use cursor ou offset, não os dois");
const sheetNameSchema = z.object({
  name: z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value), "O nome não pode ter caracteres de controle")
}).strict();
const analysisNameSchema = z.object({ name: z.string().trim().min(1).max(160) }).strict();
const createAccessUserSchema = z.object({
  username: z.string().trim().min(2).max(80),
  displayName: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(200),
  managerUserId: z.string().uuid().optional(),
  permissions: z.array(z.object({ permission: z.string().min(1), canDelegate: z.boolean().optional() })).max(30).default([])
}).strict();
const registerBodySchema = z.object({
  username: z.string().trim().min(2).max(80),
  displayName: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(200)
}).strict();
const passwordResetRequestSchema = z.object({ email: z.string().trim().email().max(254) }).strict();
const passwordResetCompleteSchema = z.object({
  challengeId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/),
  newPassword: z.string().min(12).max(200)
}).strict();
const authLoginBodySchema = z.object({ username: z.string().trim().min(1).max(80), password: z.string().min(1).max(200) }).strict();
const authChallengeVerifySchema = z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) }).strict();
const authLoginVerifySchema = z.object({ challengeId: z.string().uuid(), code: z.string().trim().min(6).max(64) }).strict();
const totpCodeSchema = z.object({ code: z.string().trim().min(6).max(64) }).strict();
const registrationApprovalSchema = z.object({
  managerUserId: z.string().uuid().optional(),
  permissions: z.array(z.object({ permission: z.string().min(1), canDelegate: z.boolean().optional() }).strict()).max(30).default([])
}).strict();
const emailUpdateSchema = z.object({ email: z.string().trim().email().max(254) }).strict();
const permissionGrantSchema = z.object({ canDelegate: z.boolean().default(false) }).strict();
const activeUserSchema = z.object({ active: z.boolean() }).strict();
const ownProfileSchema = z.object({ displayName: z.string().trim().min(1).max(120) }).strict();
const ownPasswordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(12).max(200) }).strict();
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

function cookieFromHeader(header: string | undefined, name: string): string | undefined {
  return header?.split(";").map((entry) => entry.trim()).find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
}

function hasSameOrigin(req: Request, publicOrigin?: string): boolean {
  const origin = req.get("origin");
  const host = req.get("host");
  if (!origin || (!publicOrigin && !host)) return false;
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
    if (publicOrigin) return parsed.origin.toLowerCase() === publicOrigin.toLowerCase();
    return parsed.host.toLowerCase() === host!.toLowerCase();
  } catch {
    return false;
  }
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

function adminCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "strict" as const, secure, path: "/api/v1/admin", maxAge: ADMIN_SESSION_TTL_MS };
}

function accessCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "strict" as const, secure, path: "/", maxAge: ACCESS_SESSION_TTL_MS };
}

function preventCaching(res: Response): void {
  res.setHeader("Cache-Control", "private, no-store, no-cache, max-age=0, must-revalidate");
  res.setHeader("CDN-Cache-Control", "no-store");
  res.setHeader("Cloudflare-CDN-Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.vary("Cookie");
}

function requireAdminSession(dependencies: ServerDependencies) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!dependencies.adminPassword) {
      sendUnavailable(res, "ADMIN_AUTH_NOT_CONFIGURED", "ADMIN_PASSWORD está ausente ou ainda usa o valor de exemplo. Defina uma senha própria no .env e reinicie o PlanVision.");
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

type SendErrorOptions = {
  status?: number;
  code?: string;
  message?: string;
  response?: Record<string, unknown>;
};

function sendError(res: Response, error: unknown, options: SendErrorOptions = {}): void {
  if (options.status === undefined && error instanceof PlanvisionError && error.status < 500) {
    res.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.details || {}) } });
    return;
  }
  if (options.status === undefined && error instanceof z.ZodError) {
    res.status(400).json({ error: { code: "INVALID_INPUT", message: error.issues[0]?.message || "Confira os campos informados" } });
    return;
  }
  if (options.status === undefined && error instanceof MulterError) {
    const message = error.code === "LIMIT_FILE_SIZE" ? "O arquivo ultrapassa o limite de tamanho permitido" : "Não foi possível receber esse arquivo";
    res.status(400).json({ error: { code: error.code, message } });
    return;
  }
  const status = options.status ?? (error instanceof PlanvisionError && error.status >= 500 ? error.status : 500);
  const correlationId = typeof res.locals.requestId === "string" ? res.locals.requestId
    : typeof res.locals.correlationId === "string" ? res.locals.correlationId : randomUUID();
  const code = options.code ?? (error instanceof PlanvisionError ? error.code : "INTERNAL_ERROR");
  const knownOperational503 = status === 503 && error instanceof PlanvisionError
    && ["ADMIN_AUTH_NOT_CONFIGURED", "AUTHENTICATION_NOT_CONFIGURED", "ACCESS_CONTROL_UNAVAILABLE"].includes(error.code);
  const message = knownOperational503
    ? safeOperationalMessage(error)
    : status >= 500
      ? status === 503
        ? "Serviço temporariamente indisponível. Tente novamente mais tarde."
        : "Ocorreu um erro interno. Tente novamente mais tarde."
      : options.message ?? "Ocorreu um erro interno. Tente novamente mais tarde.";
  res.setHeader("X-Correlation-ID", correlationId);
  const logger = res.app.get("server error logger") as LoggerLike | undefined;
  const errorDetails = error instanceof Error ? error.stack || `${error.name}: ${error.message}` : String(error);
  logger?.error("http_request_failed", {
    correlationId,
    clientIp: res.locals.clientIp,
    error,
    errorType: error instanceof Error ? error.name : typeof error,
    errorStack: errorDetails.split("\n")
  });
  // Ponto de integração do pacote C para encaminhar o erro ao Sentry.
  if (status >= 500) captureHttpException(error, { requestId: typeof res.locals.requestId === "string" ? res.locals.requestId : undefined, correlationId, code });
  res.status(status).json({ ...(options.response || {}), error: { code, message, correlationId } });
}

function sendAuthenticationError(res: Response, error: unknown): void {
  if (error instanceof PlanvisionError || error instanceof z.ZodError) {
    sendError(res, error);
    return;
  }
  sendError(res, error, { code: "AUTHENTICATION_FAILED", message: "Não foi possível concluir a operação de acesso" });
}

function sendUnavailable(res: Response, code: string, detail: string): void {
  sendError(res, new PlanvisionError(code, detail, 503));
}

function clientIp(req: Request): string {
  const socketIp = req.socket.remoteAddress;
  const trustProxy = req.app.get("trust proxy fn") as ((address: string, hop: number) => boolean) | undefined;
  const trustedPeer = Boolean(socketIp && trustProxy?.(socketIp, 0));
  const headerName = req.app.get("client ip header") as string | undefined;
  const headerIp = headerName ? req.get(headerName)?.trim() : undefined;
  if (trustedPeer && headerIp && isIP(headerIp)) return headerIp;
  return req.ip || socketIp || "unknown";
}

function safeOperationalMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || "erro desconhecido");
  return message
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/(MUSE_API_KEY|GEMINI_API_KEY|DATABASE_URL|REDIS_URL)\s*[=:]\s*[^\s"']+/gi, "$1=<redacted>")
    .slice(0, 400);
}

function routeParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

async function validatePdf(file: Express.Multer.File | undefined): Promise<Express.Multer.File> {
  if (!file) {
    recordUploadRejection("missing_file");
    throw new PlanvisionError("PDF_REQUIRED", "Envie um arquivo PDF para começar");
  }
  const handle = await open(file.path, "r");
  const header = Buffer.alloc(5);
  let bytesRead: number;
  try {
    ({ bytesRead } = await handle.read(header, 0, header.length, 0));
  } finally {
    await handle.close();
  }
  if (bytesRead !== header.length || header.toString("ascii") !== "%PDF-") {
    recordUploadRejection("invalid_pdf");
    throw new PlanvisionError("INVALID_PDF", "O arquivo enviado não parece ser um PDF válido");
  }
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
  operation: (transaction: ReviewTransaction) => Promise<T>,
  context: { actorUserId?: string; discardReasonCode?: DiscardReasonCode; discardReasonNote?: string } = {}
): Promise<T> {
  return repo.withReviewTransaction(analysisId, async (transaction) => {
    const before: ReviewSnapshot = await transaction.getSnapshot();
    const sheets = await transaction.listSheets();
    const result = await operation(transaction);
    const after: ReviewSnapshot = await transaction.getSnapshot();
    const targetId = typeof feedback.targetId === "function" ? feedback.targetId(result) : feedback.targetId;
    const draft = buildReviewFeedbackDraft({
      ...feedback,
      targetId,
      discardReasonCode: context.discardReasonCode,
      discardReasonNote: context.discardReasonNote,
      before,
      after,
      pageNumbersBySheetId: new Map(sheets.map((sheet) => [sheet.id, sheet.pageNumber]))
    });
    if (draft) draft.actorUserId = context.actorUserId;
    await transaction.recordHistory(label, before, after, draft, context.actorUserId);
    return result;
  });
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
  const runtimeConfig = dependencies.runtimeConfig;
  const publicOrigin = runtimeConfig?.publicOrigin;
  const secureCookies = publicOrigin ? new URL(publicOrigin).protocol === "https:" : false;
  app.set("trust proxy", runtimeConfig?.trustProxy ?? "loopback");
  app.set("client ip header", runtimeConfig?.clientIpHeader);
  app.set("server error logger", dependencies.logger);
  app.use(createObservabilityMiddleware());
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "data:"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", "data:", "blob:"],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        styleSrcAttr: ["'unsafe-inline'"],
        upgradeInsecureRequests: publicOrigin?.startsWith("https://") ? [] : null
      }
    },
    referrerPolicy: { policy: "same-origin" },
    xFrameOptions: { action: "deny" },
    strictTransportSecurity: publicOrigin?.startsWith("https://") ? { maxAge: 31_536_000 } : false
  }));
  app.use((req, res, next) => {
    res.locals.clientIp = clientIp(req);
    next();
  });
  const symbolUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 6, fields: 12, fieldSize: 8_000 } });
  const symbolDraftUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 6 } });
  const publicDir = path.resolve(process.cwd(), "public");
  const getCurrentRuntimeConfig = async (): Promise<AppConfig | undefined> => {
    if (dependencies.getRuntimeConfig) return dependencies.getRuntimeConfig();
    return dependencies.runtimeConfig;
  };
  const uploadAdmission = new UploadAdmission();
  const uploadTempPaths = new WeakMap<Request, string>();
  type AnalysisUploadState = {
    tempPath?: string;
    cancelled: boolean;
    released: boolean;
    lease: UploadAdmissionLease;
  };
  const uploadStateFrom = (res: Response): AnalysisUploadState | undefined => res.locals.analysisUploadState as AnalysisUploadState | undefined;
  const releaseUpload = async (state: AnalysisUploadState | undefined): Promise<void> => {
    if (!state) return;
    if (!state.released) {
      state.released = true;
      state.lease.release();
    }
    if (state.tempPath) await rm(state.tempPath, { force: true }).catch(() => undefined);
  };
  const activeAnalysisStatuses: AnalysisRecord["status"][] = ["queued", "inspecting", "detecting", "validating", "ready_for_review"];
  const countActiveAnalyses = async (ownerUserId?: string): Promise<number> => {
    const counts = await Promise.all(activeAnalysisStatuses.map((status) => dependencies.repo.countAnalyses({
      ...(ownerUserId ? { ownerUserId } : {}),
      status
    })));
    return counts.reduce((total, count) => total + count, 0);
  };
  const uploadPdf = (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const currentConfig = await getCurrentRuntimeConfig();
      const principal = principalFrom(res);
      const userKey = principal?.id || "single-user-mode";
      let lease: UploadAdmissionLease;
      try {
        lease = await uploadAdmission.reserve(
          userKey,
          {
            concurrentUploads: currentConfig?.maxConcurrentUploadsPerUser ?? dependencies.maxConcurrentUploadsPerUser ?? 2,
            activeAnalyses: currentConfig?.maxActiveAnalysesPerUser ?? dependencies.maxActiveAnalysesPerUser ?? 5
          },
          () => countActiveAnalyses(principal?.id)
        );
      } catch (error) {
        if (error instanceof PlanvisionError && error.code === "UPLOAD_CONCURRENCY_LIMIT") {
          recordUploadLimitRejection("concurrent_uploads");
        } else if (error instanceof PlanvisionError && error.code === "ACTIVE_ANALYSIS_LIMIT") {
          recordUploadLimitRejection("active_analyses");
        }
        next(error);
        return;
      }

      const state: AnalysisUploadState = { cancelled: false, released: false, lease };
      res.locals.analysisUploadState = state;
      const cancel = (): void => {
        state.cancelled = true;
        state.tempPath ||= uploadTempPaths.get(req);
        void releaseUpload(state);
      };
      req.once("aborted", cancel);
      res.once("close", () => {
        if (!res.writableEnded) cancel();
      });
      if (req.aborted) {
        cancel();
        return;
      }

      try {
        const diskStorage = multer.diskStorage({
          destination: (_request, _file, callback) => callback(null, dependencies.storage.uploadTempDirectory()),
          filename: (request, _file, callback) => {
            const filename = `${randomUUID()}.upload`;
            uploadTempPaths.set(request, path.join(dependencies.storage.uploadTempDirectory(), filename));
            callback(null, filename);
          }
        });
        const handler = multer({
          storage: diskStorage,
          limits: { fileSize: currentConfig?.maxUploadBytes ?? dependencies.maxUploadBytes ?? 200 * 1024 * 1024, files: 1, fields: 12, fieldSize: 8_000 }
        }).single("file");
        handler(req, res, (error) => {
          state.tempPath = uploadTempPaths.get(req) || req.file?.path;
          uploadTempPaths.delete(req);
          if (error) {
            if (error instanceof MulterError) recordUploadRejection(error.code === "LIMIT_FILE_SIZE" ? "file_size" : "multipart");
            void releaseUpload(state).finally(() => next(error));
            return;
          }
          if (state.cancelled) {
            void releaseUpload(state);
            return;
          }
          state.lease.releaseUpload();
          next();
        });
      } catch (error) {
        state.tempPath ||= uploadTempPaths.get(req) || req.file?.path;
        uploadTempPaths.delete(req);
        await releaseUpload(state);
        next(error);
      }
    })().catch(next);
  };

  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));
  // Authentication and API responses can contain account data. Keep them out
  // of browser and CDN caches, including unauthenticated errors.
  app.use("/api", (_req, res, next) => {
    preventCaching(res);
    next();
  });
  // The public entry point is always the presentation site. Serve it explicitly
  // so an older SPA/auth bundle or a cached app shell cannot turn `/` into a
  // login dialog again.
  app.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.sendFile(path.join(publicDir, "index.html"));
  });
  // Keep public access screens as real pages. Express static would redirect
  // extensionless directory URLs such as /login to /login/, which caused the
  // old entry flow to surface inconsistently in already-open browser tabs.
  const publicAuthPages: Record<string, string> = {
    "/login": path.join(publicDir, "login", "index.html"),
    "/login/": path.join(publicDir, "login", "index.html"),
    "/login/index.html": path.join(publicDir, "login", "index.html"),
    "/cadastro": path.join(publicDir, "cadastro", "index.html"),
    "/cadastro/": path.join(publicDir, "cadastro", "index.html"),
    "/cadastro/index.html": path.join(publicDir, "cadastro", "index.html"),
    "/register": path.join(publicDir, "register", "index.html"),
    "/register/": path.join(publicDir, "register", "index.html"),
    "/register/index.html": path.join(publicDir, "register", "index.html"),
    "/esqueci-senha": path.join(publicDir, "forgot-password", "index.html"),
    "/esqueci-senha/": path.join(publicDir, "forgot-password", "index.html"),
    "/forgot-password": path.join(publicDir, "forgot-password", "index.html"),
    "/forgot-password/": path.join(publicDir, "forgot-password", "index.html"),
    "/verify": path.join(publicDir, "verify", "index.html"),
    "/verify/": path.join(publicDir, "verify", "index.html"),
    "/verify/index.html": path.join(publicDir, "verify", "index.html")
  };
  app.get(Object.keys(publicAuthPages), (req, res) => {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.sendFile(publicAuthPages[req.path]);
  });
  const canAccessProtectedPage = (pathname: string, principal: Principal): boolean => {
    if (pathname === "/admin.html") return hasPermission(principal, "library.read");
    if (pathname === "/settings.html") return hasPermission(principal, "admin.settings");
    if (pathname === "/access.html") return canManageUsers(principal);
    if (pathname === "/account.html") return true;
    if (pathname.startsWith("/security/totp") || pathname.startsWith("/security-totp")) return true;
    return canAccessAnalysisWorkspace(principal);
  };
  const protectedPages: Record<string, string> = {
    "/app": path.join(publicDir, "app", "index.html"),
    "/app/": path.join(publicDir, "app", "index.html"),
    "/app/index.html": path.join(publicDir, "app", "index.html"),
    "/admin.html": path.join(publicDir, "admin.html"),
    "/settings.html": path.join(publicDir, "settings.html"),
    "/access.html": path.join(publicDir, "access.html"),
    "/account.html": path.join(publicDir, "account.html"),
    "/security/totp": path.join(publicDir, "account.html"),
    "/security/totp/": path.join(publicDir, "account.html"),
    "/security/totp/index.html": path.join(publicDir, "account.html"),
    "/security-totp": path.join(publicDir, "account.html"),
    "/security-totp/": path.join(publicDir, "account.html"),
    "/security-totp/index.html": path.join(publicDir, "account.html")
  };
  const sendAccessDeniedPage = (res: Response): void => {
    preventCaching(res);
    res.status(403).sendFile(path.join(publicDir, "errors", "403.html"));
  };
  app.get(Object.keys(protectedPages), (req, res) => {
    preventCaching(res);
    if (!dependencies.accessControl) { res.redirect(`/login?next=${encodeURIComponent(req.path)}`); return; }
    void dependencies.accessControl.resolveSession(cookieFromHeader(req.headers.cookie, ACCESS_SESSION_COOKIE))
      .then((session) => {
        if (!session) { res.redirect(`/login?next=${encodeURIComponent(req.path)}`); return; }
        if (!canAccessProtectedPage(req.path, session.principal)) {
          sendAccessDeniedPage(res);
          return;
        }
        if (req.path.startsWith("/security/totp") || req.path.startsWith("/security-totp")) {
          res.setHeader("Cache-Control", "no-store, max-age=0");
          res.setHeader("Pragma", "no-cache");
          res.redirect(302, "/account.html#two-factor");
          return;
        }
        if (req.path === "/account.html") {
          res.setHeader("Cache-Control", "no-store, max-age=0");
          res.setHeader("Pragma", "no-cache");
        }
        res.sendFile(protectedPages[req.path]);
      })
      .catch((error) => sendError(res, error));
  });
  // Guard the whole app subtree before static serving, including index.html
  // aliases and any assets added under public/app in future.
  app.use("/app", (req, res, next) => {
    preventCaching(res);
    if (!dependencies.accessControl) {
      res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    void dependencies.accessControl.resolveSession(cookieFromHeader(req.headers.cookie, ACCESS_SESSION_COOKIE))
      .then((session) => {
        if (!session) {
          res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
          return;
        }
        if (!canAccessProtectedPage("/app", session.principal)) {
          sendAccessDeniedPage(res);
          return;
        }
        next();
      })
      .catch((error) => sendError(res, error));
  });
  app.use(express.static(publicDir));

  app.get("/404", (_req, res) => {
    preventCaching(res);
    res.status(404).sendFile(path.join(publicDir, "errors", "404.html"));
  });

  const buildIdentity = () => ({ version: runtimeEnvironment.applicationVersion, buildId: runtimeEnvironment.buildId ?? null });

  app.get("/healthz", async (_req, res) => {
    res.json({ ok: true, service: "planvision", build: buildIdentity() });
  });

  app.get("/readyz", async (_req, res) => {
    try {
      await dependencies.checkReadiness?.();
      res.json({ ready: true, service: "planvision", build: buildIdentity() });
    } catch (error) {
      sendError(res, error, {
        status: 503,
        code: "SERVICE_NOT_READY",
        response: { ready: false, service: "planvision", build: buildIdentity() }
      });
    }
  });

  const sessionToken = (req: Request): string | undefined => cookieFromHeader(req.headers.cookie, ACCESS_SESSION_COOKIE);
  const authClientKey = (req: Request): string => clientIp(req);
  const principalFrom = (res: Response): Principal | undefined => res.locals.principal as Principal | undefined;
  const authenticatedActor = async (req: Request): Promise<Principal> => {
    if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de acesso exige banco de dados configurado", 503);
    const isSafeMethod = ["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (!isSafeMethod && sessionToken(req) && !hasSameOrigin(req, publicOrigin)) {
      throw new PlanvisionError("CSRF_ORIGIN_REJECTED", "A origem da solicitação não corresponde à sessão autenticada", 403);
    }
    const session = await dependencies.accessControl.resolveSession(sessionToken(req));
    if (!session) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
    return session.principal;
  };
  const requirePermission = (permission: AccessPermission) => (_req: Request, res: Response, next: NextFunction): void => {
    if (!dependencies.accessControl) { next(); return; }
    const principal = principalFrom(res);
    if (!principal) { res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Entre no PlanVision para continuar" } }); return; }
    if (!hasPermission(principal, permission)) {
      res.status(403).json({ error: { code: "ACCESS_DENIED", message: "Sua conta não tem acesso a esta função" } });
      return;
    }
    next();
  };

  const emailAuthUnavailable = (res: Response): EmailAuthenticationService | undefined => {
    if (!dependencies.emailAuthentication) {
      sendUnavailable(res, "AUTHENTICATION_NOT_CONFIGURED", "A autenticação de conta não está configurada neste processo");
      return undefined;
    }
    return dependencies.emailAuthentication;
  };

  app.post("/api/v1/auth/register", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = registerBodySchema.parse(req.body);
      res.status(202).json(await emailAuth.beginRegistration(input, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/register/verify", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = authChallengeVerifySchema.parse(req.body);
      res.json(await emailAuth.verifyRegistration(input.challengeId, input.code));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/password-reset/challenge", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = passwordResetRequestSchema.parse(req.body);
      res.status(202).json(await emailAuth.beginPasswordReset(input.email, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/password-reset/complete", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = passwordResetCompleteSchema.parse(req.body);
      res.json(await emailAuth.completePasswordReset(input.challengeId, input.code, input.newPassword, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/login/challenge", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = authLoginBodySchema.parse(req.body);
      const result = await emailAuth.beginLogin(input.username, input.password, authClientKey(req));
      if ("token" in result) {
        res.cookie(ACCESS_SESSION_COOKIE, result.token, accessCookieOptions(secureCookies));
        res.json({ authenticated: true, principal: result.session.principal, expiresAt: result.session.expiresAt });
        return;
      }
      res.json(result);
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/login/verify", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const input = authLoginVerifySchema.parse(req.body);
      const result = await emailAuth.verifyLogin(input.challengeId, input.code, authClientKey(req));
      res.cookie(ACCESS_SESSION_COOKIE, result.token, accessCookieOptions(secureCookies));
      res.json({ authenticated: true, principal: result.session.principal, expiresAt: result.session.expiresAt });
    } catch (error) { sendAuthenticationError(res, error); }
  });

  app.get("/api/v1/auth/totp/status", async (req, res) => {
    if (!dependencies.accessControl) {
      sendUnavailable(res, "ACCESS_CONTROL_UNAVAILABLE", "A gestão de acesso exige banco de dados configurado");
      return;
    }
    try {
      const session = await dependencies.accessControl.resolveSession(sessionToken(req));
      if (!session) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const emailAuth = emailAuthUnavailable(res);
      if (!emailAuth) return;
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.json(await emailAuth.totpStatus(session.principal));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/totp/enrollment", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const enrollment = await emailAuth.beginTotpEnrollment(actor);
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Pragma", "no-cache");
      res.json(enrollment);
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/totp/enrollment/verify", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const input = totpCodeSchema.parse(req.body);
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.json(await emailAuth.confirmTotpEnrollment(actor, input.code, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/auth/totp/disable", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const input = totpCodeSchema.parse(req.body);
      res.json(await emailAuth.disableTotp(actor, input.code, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });

  app.post("/api/v1/admin/access/users/:userId/email/challenge", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const input = emailUpdateSchema.parse(req.body);
      res.status(202).json(await emailAuth.requestUserEmailUpdate(actor, routeParam(req.params.userId), input.email, authClientKey(req)));
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/admin/access/users/:userId/email/verify", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const input = authChallengeVerifySchema.parse(req.body);
      res.json({ user: await emailAuth.verifyUserEmailUpdate(actor, routeParam(req.params.userId), input.challengeId, input.code) });
    } catch (error) { sendAuthenticationError(res, error); }
  });

  const listPendingRegistrationsHandler = async (req: Request, res: Response): Promise<void> => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      res.json({ registrations: await emailAuth.listPendingRegistrations(actor) });
    } catch (error) { sendAuthenticationError(res, error); }
  };
  app.get("/api/v1/admin/access/registrations/pending", listPendingRegistrationsHandler);
  // Account-scoped collection reads use POST as well as no-store headers so a
  // misconfigured CDN cannot reuse one administrator's list for another.
  app.post("/api/v1/admin/access/registrations/pending", listPendingRegistrationsHandler);
  app.post("/api/v1/admin/access/registrations/:userId/approve", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      const input = registrationApprovalSchema.parse(req.body);
      res.json({ user: await emailAuth.approveRegistration(actor, routeParam(req.params.userId), input) });
    } catch (error) { sendAuthenticationError(res, error); }
  });
  app.post("/api/v1/admin/access/registrations/:userId/reject", async (req, res) => {
    const emailAuth = emailAuthUnavailable(res);
    if (!emailAuth) return;
    try {
      const actor = await authenticatedActor(req);
      res.json({ user: await emailAuth.rejectRegistration(actor, routeParam(req.params.userId)) });
    } catch (error) { sendAuthenticationError(res, error); }
  });

  // Legacy endpoints stay closed so no authentication path can bypass the account login flow.
  app.post("/api/v1/auth/session", (req, res) => {
    res.status(410).json({ error: { code: "LEGACY_AUTH_ENDPOINT", message: "Este endpoint foi desativado. Use /api/v1/auth/login/challenge para entrar" } });
  });
  app.post("/api/v1/admin/session", (req, res) => {
    res.status(410).json({ error: { code: "LEGACY_AUTH_ENDPOINT", message: "Este endpoint foi desativado. Use a autenticação de conta do PlanVision" } });
  });

  app.use("/api", (req, res, next) => {
    if (dependencies.accessControl) {
      const publicAuthEndpoints = new Set([
        "POST /v1/auth/register", "POST /v1/auth/register/verify",
        "POST /v1/auth/password-reset/challenge", "POST /v1/auth/password-reset/complete",
        "POST /v1/auth/login/challenge", "POST /v1/auth/login/verify",
        "POST /v1/auth/session", "POST /v1/admin/session"
      ]);
      if (publicAuthEndpoints.has(`${req.method} ${req.path}`) || req.path === "/healthz" || req.path === "/readyz") { next(); return; }
      void dependencies.accessControl.resolveSession(sessionToken(req)).then((session) => {
        if (!session) {
          res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Entre no PlanVision para continuar" } });
          return;
        }
        res.locals.principal = session.principal;
        next();
      }).catch(next);
      return;
    }
    if (req.path.startsWith("/v1/admin/")) { next(); return; }
    if (!dependencies.singleUserPassword || req.header("x-planvision-password") === dependencies.singleUserPassword) {
      next();
      return;
    }
    res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Informe a senha de acesso" } });
  });

  app.use("/api", (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    const hasCookieSession = Boolean(cookieFromHeader(req.headers.cookie, ACCESS_SESSION_COOKIE) || cookieFromHeader(req.headers.cookie, ADMIN_SESSION_COOKIE));
    if (!hasCookieSession || hasSameOrigin(req, publicOrigin)) { next(); return; }
    res.status(403).json({ error: { code: "CSRF_ORIGIN_REJECTED", message: "A origem da solicitação não corresponde à sessão autenticada" } });
  });

  if (!dependencies.accessControl) app.use("/api/v1/admin", requireAdminSession(dependencies));

  app.use("/api/v1/admin/settings", requirePermission("admin.settings"));
  app.use("/api/v1/admin/symbols", (req, res, next) => {
    const permission: AccessPermission = req.method === "GET" ? "library.read" : "library.write";
    requirePermission(permission)(req, res, next);
  });
  app.use("/api/v1/admin/access", requirePermission("admin.users"));

  app.get("/api/v1/admin/ai-usage/summary", (_req, res, next) => {
    if (!dependencies.accessControl) {
      sendUnavailable(res, "ACCESS_CONTROL_UNAVAILABLE", "O resumo de custo de IA exige autenticação de contas");
      return;
    }
    const actor = principalFrom(res);
    if (!actor) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Entre no PlanVision para continuar" } });
      return;
    }
    if (!actor.superadmin) {
      res.status(403).json({ error: { code: "ACCESS_DENIED", message: "Somente um superadministrador pode consultar o custo de IA" } });
      return;
    }
    next();
  }, async (req, res) => {
    const query = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: { code: "INVALID_DATE_RANGE", message: "Informe datas válidas para o período" } });
      return;
    }
    const to = query.data.to || new Date();
    const from = query.data.from || new Date(to.getTime() - 30 * 24 * 60 * 60 * 1_000);
    if (from >= to || to.getTime() - from.getTime() > 366 * 24 * 60 * 60 * 1_000) {
      res.status(400).json({ error: { code: "INVALID_DATE_RANGE", message: "O período precisa ser válido e ter no máximo 366 dias" } });
      return;
    }
    try {
      const summary = await dependencies.repo.summarizeAnalysisAiUsageBetween(from.toISOString(), to.toISOString());
      res.json({ from: from.toISOString(), to: to.toISOString(), ...summary });
    } catch (error) {
      dependencies.logger.error("ai_usage_summary_failed", { error });
      sendError(res, error, { code: "AI_USAGE_SUMMARY_FAILED" });
    }
  });

  app.use("/api/v1/analyses/:id", (req, res, next) => {
    const actor = principalFrom(res);
    if (!dependencies.accessControl || !actor) { next(); return; }
    void dependencies.repo.getAnalysis(routeParam(req.params.id)).then(async (analysis) => {
      if (!analysis) {
        res.status(404).json({ error: { code: "ANALYSIS_NOT_FOUND", message: "Análise não encontrada" } });
        return;
      }
      const ownerId = analysis.ownerUserId;
      const isTeamMember = Boolean(ownerId && await dependencies.accessControl!.userManages(actor.id, ownerId));
      const isRetryRequest = req.method === "POST" && req.path === "/retry";
      const requestPath = req.originalUrl.split("?")[0].replace(/\/+$/, "");
      const analysisPath = `/api/v1/analyses/${analysis.id}`;
      const isMetadataUpdate = req.method === "PATCH" && requestPath.endsWith(`${analysisPath}/metadata`);
      const isAnalysisDelete = req.method === "DELETE" && requestPath.endsWith(analysisPath);
      const ownerCanManage = actor.superadmin || ownerId === actor.id;
      const allowed = req.method === "GET"
        ? canReadAnalysis(actor, ownerId, isTeamMember)
        : isRetryRequest
          ? canReadAnalysis(actor, ownerId, isTeamMember) && hasPermission(actor, "analyses.create")
          : isMetadataUpdate || isAnalysisDelete
            ? ownerCanManage && canReadAnalysis(actor, ownerId, isTeamMember)
            : canReviewAnalysis(actor, ownerId, isTeamMember);
      if (!allowed) {
        res.status(403).json({ error: { code: "ANALYSIS_ACCESS_DENIED", message: "Você não tem acesso a esta análise" } });
        return;
      }
      next();
    }).catch(next);
  });

  const currentSessionHandler = async (req: Request, res: Response): Promise<void> => {
    preventCaching(res);
    if (!dependencies.accessControl) {
      sendUnavailable(res, "AUTHENTICATION_NOT_CONFIGURED", "A autenticação de conta não está configurada neste processo");
      return;
    }
    const session = await dependencies.accessControl.resolveSession(sessionToken(req));
    if (!session) { res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Entre no PlanVision para continuar" } }); return; }
    res.json({ authenticated: true, principal: session.principal, expiresAt: session.expiresAt });
  };
  const logoutHandler = async (req: Request, res: Response): Promise<void> => {
    if (dependencies.accessControl) {
      await dependencies.accessControl.logout(sessionToken(req));
      res.clearCookie(ACCESS_SESSION_COOKIE, accessCookieOptions(secureCookies));
    } else {
      res.clearCookie(ADMIN_SESSION_COOKIE, adminCookieOptions(secureCookies));
    }
    res.json({ authenticated: false });
  };

  app.get("/api/v1/auth/session", (req, res) => { void currentSessionHandler(req, res).catch((error) => sendError(res, error)); });
  // POST avoids replaying stale cached GET /auth/session responses at a CDN.
  // The API authentication middleware rejects requests without a valid cookie.
  app.post("/api/v1/auth/session/check", (req, res) => { void currentSessionHandler(req, res).catch((error) => sendError(res, error)); });
  app.delete("/api/v1/auth/session", (req, res) => { void logoutHandler(req, res).catch((error) => sendError(res, error)); });
  app.get("/api/v1/admin/session", (req, res) => { void currentSessionHandler(req, res).catch((error) => sendError(res, error)); });
  app.delete("/api/v1/admin/session", (req, res) => { void logoutHandler(req, res).catch((error) => sendError(res, error)); });

  app.get("/api/v1/auth/profile", (_req, res) => {
    if (!dependencies.accessControl) { sendUnavailable(res, "ACCESS_CONTROL_UNAVAILABLE", "O perfil de usuário exige autenticação por conta"); return; }
    const actor = principalFrom(res);
    if (!actor) { res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Entre no PlanVision para continuar" } }); return; }
    res.json({ profile: actor });
  });
  app.patch("/api/v1/auth/profile", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "O perfil de usuário exige autenticação por conta", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const input = ownProfileSchema.parse(req.body);
      res.json({ profile: await dependencies.accessControl.updateOwnProfile(actor, input.displayName) });
    } catch (error) { sendError(res, error); }
  });
  app.put("/api/v1/auth/password", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A troca de senha exige autenticação por conta", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const input = ownPasswordSchema.parse(req.body);
      await dependencies.accessControl.changeOwnPassword(actor, input.currentPassword, input.newPassword, sessionToken(req));
      res.json({ saved: true, otherSessionsRevoked: true });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/admin/access/permissions", (_req, res) => res.json({ permissions: ACCESS_PERMISSIONS }));
  const listAccessUsersHandler = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de usuários exige banco de dados configurado", 503);
      const actor = await authenticatedActor(req);
      res.json({ users: await dependencies.accessControl.listUsers(actor) });
    } catch (error) { sendError(res, error); }
  };
  app.get("/api/v1/admin/access/users", listAccessUsersHandler);
  app.post("/api/v1/admin/access/users/query", listAccessUsersHandler);
  app.post("/api/v1/admin/access/users", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de usuários exige banco de dados configurado", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const input = createAccessUserSchema.parse(req.body);
      const created = await dependencies.accessControl.createUser(actor, {
        ...input,
        permissions: input.permissions.map((grant) => ({ permission: grant.permission as AccessPermission, canDelegate: grant.canDelegate }))
      });
      res.status(201).json({ user: created });
    } catch (error) { sendError(res, error); }
  });
  app.put("/api/v1/admin/access/users/:userId/permissions/:permission", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de usuários exige banco de dados configurado", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const input = permissionGrantSchema.parse(req.body);
      await dependencies.accessControl.setPermission(actor, routeParam(req.params.userId), routeParam(req.params.permission) as AccessPermission, input.canDelegate);
      res.json({ saved: true });
    } catch (error) { sendError(res, error); }
  });
  app.delete("/api/v1/admin/access/users/:userId/permissions/:permission", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de usuários exige banco de dados configurado", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      await dependencies.accessControl.revokePermission(actor, routeParam(req.params.userId), routeParam(req.params.permission) as AccessPermission);
      res.json({ saved: true });
    } catch (error) { sendError(res, error); }
  });
  app.patch("/api/v1/admin/access/users/:userId/active", async (req, res) => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A gestão de usuários exige banco de dados configurado", 503);
      const actor = principalFrom(res);
      if (!actor) throw new PlanvisionError("AUTH_REQUIRED", "Entre no PlanVision para continuar", 401);
      const input = activeUserSchema.parse(req.body);
      res.json({ user: await dependencies.accessControl.setUserActive(actor, routeParam(req.params.userId), input.active) });
    } catch (error) { sendError(res, error); }
  });
  const listAccessAuditHandler = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!dependencies.accessControl) throw new PlanvisionError("ACCESS_CONTROL_UNAVAILABLE", "A auditoria de acessos exige banco de dados configurado", 503);
      const actor = await authenticatedActor(req);
      res.json({ events: await dependencies.accessControl.listAudit(actor) });
    } catch (error) { sendError(res, error); }
  };
  app.get("/api/v1/admin/access/audit", listAccessAuditHandler);
  app.post("/api/v1/admin/access/audit", listAccessAuditHandler);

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
        const normalizedSecret = validateRuntimeSettingSecret(key, value);
        const encryptedSecret = encryptSettingSecret(key, normalizedSecret, runtimeConfig.settingsEncryptionKey);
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

  app.get("/api/v1/catalog/items", (req, res, next) => {
    if (!dependencies.accessControl) { next(); return; }
    const actor = principalFrom(res);
    const canUseForAnalysis = Boolean(actor && ["analyses.create", "analyses.review_own", "analyses.review_team", "analyses.review_all", "analyses.read_all", "library.read"].some((permission) => hasPermission(actor, permission as AccessPermission)));
    if (!canUseForAnalysis) { res.status(403).json({ error: { code: "ACCESS_DENIED", message: "Sua conta não pode consultar o catálogo operacional" } }); return; }
    next();
  }, async (_req, res) => {
    try {
      const catalog = await dependencies.repo.getCurrentCatalog();
      res.json({ version: catalog.version, items: catalog.items.map(publicCatalogItem) });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses", async (req, res) => {
    try {
      const actor = principalFrom(res);
      const query = analysisListQuerySchema.parse(req.query);
      const { limit, offset } = query;
      if (dependencies.accessControl) {
        if (!actor || (!hasPermission(actor, "analyses.read_own") && !hasPermission(actor, "analyses.read_team") && !hasPermission(actor, "analyses.read_all"))) {
          throw new PlanvisionError("ACCESS_DENIED", "Sua conta não pode consultar o histórico de análises", 403);
        }
      }
      const filters: { ownerUserId?: string; ownerUserIds?: string[] } = {};
      if (actor && dependencies.accessControl && !actor.superadmin && !hasPermission(actor, "analyses.read_all")) {
        const canReadOwn = hasPermission(actor, "analyses.read_own");
        const canReadTeam = hasPermission(actor, "analyses.read_team");
        if (canReadTeam) {
          filters.ownerUserIds = [
            ...(canReadOwn ? [actor.id] : []),
            ...await dependencies.accessControl.managedUserIds(actor.id)
          ];
        } else {
          filters.ownerUserId = actor.id;
        }
      }
      const [page, total] = await Promise.all([
        dependencies.repo.listAnalysesPage({
          ...filters,
          search: query.search,
          status: query.status,
          limit,
          offset,
          ...(query.cursorId ? { cursor: { id: query.cursorId } } : {})
        }),
        dependencies.repo.countAnalyses({ ...filters, search: query.search, status: query.status })
      ]);
      const uploaderIds = [...new Set(page.analyses.flatMap((analysis) => analysis.ownerUserId ? [analysis.ownerUserId] : []))];
      const uploaderNames = dependencies.accessControl && typeof dependencies.accessControl.getUserDisplayNames === "function"
        ? await dependencies.accessControl.getUserDisplayNames(uploaderIds)
        : {};
      const analyses = page.analyses.map((analysis) => ({
        ...analysis,
        uploaderDisplayName: analysis.ownerUserId
          ? uploaderNames[analysis.ownerUserId] || (analysis.ownerUserId === actor?.id ? actor.displayName : undefined)
          : undefined
      }));
      res.json({ ...page, analyses, nextCursor: page.nextCursor || null, total, limit, offset });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses", requirePermission("analyses.create"), uploadPdf, async (req, res) => {
    const uploadState = uploadStateFrom(res);
    let analysisId: string | undefined;
    let analysisCreated = false;
    try {
      if (uploadState?.cancelled) return;
      const file = await validatePdf(req.file);
      if (uploadState?.cancelled) return;
      const name = typeof req.body.name === "string" && req.body.name.trim()
        ? req.body.name.trim().slice(0, 160)
        : path.basename(file.originalname, path.extname(file.originalname));
      const id = randomUUID();
      analysisId = id;
      const inputPath = await dependencies.storage.saveUpload(id, file.originalname, file.path);
      if (uploadState) uploadState.tempPath = undefined;
      recordUploadBytes(file.size);
      const inputSha256 = await dependencies.storage.hashFile(inputPath);
      if (uploadState?.cancelled) return;
      const currentCatalog = await dependencies.repo.getCurrentCatalog();
      if (uploadState?.cancelled) return;
      const analysis = await dependencies.repo.createAnalysis({ id, ownerUserId: principalFrom(res)?.id, name, originalFilename: file.originalname, inputSha256, catalogVersion: currentCatalog.version });
      analysisCreated = true;
      uploadState?.lease.releaseActiveAnalysis();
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
      if (!(error instanceof PlanvisionError && ["INVALID_PDF", "PDF_REQUIRED"].includes(error.code))) recordUploadRejection("processing");
      sendError(res, error);
    } finally {
      if (analysisId && !analysisCreated) await dependencies.storage.deleteJobDir(analysisId).catch(() => undefined);
      await releaseUpload(uploadState);
    }
  });

  app.patch("/api/v1/analyses/:id/metadata", async (req, res) => {
    try {
      const id = routeParam(req.params.id);
      const actor = principalFrom(res);
      const analysis = await dependencies.repo.getAnalysis(id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (dependencies.accessControl && (!actor || (!actor.superadmin && analysis.ownerUserId !== actor.id))) {
        throw new PlanvisionError("ANALYSIS_ACCESS_DENIED", "Somente quem criou a análise pode editar estas informações", 403);
      }
      const { name } = analysisNameSchema.parse(req.body);
      const updated = await dependencies.repo.updateAnalysisName(id, name, actor?.id);
      dependencies.logger.info("analysis_metadata_updated", { analysisId: id, actorUserId: actor?.id, field: "name" });
      res.json({ analysis: updated });
    } catch (error) { sendError(res, error); }
  });

  app.delete("/api/v1/analyses/:id", async (req, res) => {
    try {
      const id = routeParam(req.params.id);
      const actor = principalFrom(res);
      const analysis = await dependencies.repo.getAnalysis(id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (dependencies.accessControl && (!actor || (!actor.superadmin && analysis.ownerUserId !== actor.id))) {
        throw new PlanvisionError("ANALYSIS_ACCESS_DENIED", "Somente quem criou a análise pode excluí-la", 403);
      }
      await dependencies.repo.deleteAnalysis(id);
      const cleanupCompleted = await cleanupDeletedAnalysisStorage(id, {
        repo: dependencies.repo,
        storage: dependencies.storage,
        logger: dependencies.logger,
        actorUserId: actor?.id
      });
      dependencies.logger.info("analysis_deleted", { analysisId: id, actorUserId: actor?.id, cleanupCompleted });
      res.json({ deleted: true, cleanupCompleted });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/retry", async (req, res) => {
    const id = routeParam(req.params.id);
    try {
      const failedAnalysis = await dependencies.repo.getAnalysis(id);
      if (!failedAnalysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (failedAnalysis.status !== "failed") {
        throw new PlanvisionError("ANALYSIS_RETRY_NOT_ALLOWED", "Somente uma análise com falha pode ser reprocessada", 409);
      }

      const originalPdf = path.join(dependencies.storage.jobDir(id), "original.pdf");
      if (!await dependencies.storage.exists(originalPdf)) {
        throw new PlanvisionError("ANALYSIS_ORIGINAL_MISSING", "O PDF original desta análise não está disponível para reprocessamento", 409);
      }
      const originalHash = await dependencies.storage.hashFile(originalPdf);
      if (originalHash.toLowerCase() !== failedAnalysis.inputSha256.toLowerCase()) {
        throw new PlanvisionError("ANALYSIS_ORIGINAL_MISMATCH", "O PDF preservado não corresponde ao arquivo registrado nesta análise", 409);
      }

      const nextAttempt = (failedAnalysis.executionAttempt ?? 0) + 1;
      await dependencies.prepareRetry?.(id, nextAttempt);
      const analysis = await dependencies.repo.requestAnalysisRetry(id, principalFrom(res)?.id);
      const executionAttempt = analysis.executionAttempt ?? nextAttempt;
      try {
        await dependencies.enqueue(id, executionAttempt);
      } catch (error) {
        const message = "O PDF foi validado, mas não foi possível iniciar o reprocessamento. A análise permanece disponível para uma nova tentativa.";
        await dependencies.repo.failAnalysis(id, "QUEUE_ENQUEUE_FAILED", message, executionAttempt);
        await appendAnalysisTraceEvent(dependencies.storage, id, "error", "analysis_retry_enqueue_failed", {
          code: "QUEUE_ENQUEUE_FAILED",
          message,
          executionAttempt,
          source: "api",
          detail: safeOperationalMessage(error)
        }).catch((traceError) => dependencies.logger.warn("analysis_trace_persist_failed", {
          analysisId: id,
          sourceEvent: "analysis_retry_enqueue_failed",
          message: safeOperationalMessage(traceError)
        }));
        res.status(202).json({ analysis: await dependencies.repo.getAnalysis(id) });
        return;
      }
      res.status(202).json({ analysis });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/v1/analyses/:id", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const aiUsage = summarizeAiUsage(await dependencies.repo.listAnalysisAiUsage(analysis.id));
      res.json({ analysis, aiUsage });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/ai-usage", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const usage = summarizeAiUsage(await dependencies.repo.listAnalysisAiUsage(analysis.id));
      res.json({ analysisId: analysis.id, usage });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/dossier", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const [events, usageRecords] = await Promise.all([
        dependencies.repo.listAnalysisDossierEvents(req.params.id),
        dependencies.repo.listAnalysisAiUsage(analysis.id)
      ]);
      const aiUsage = summarizeAiUsage(usageRecords);
      res.json({ analysis, events, aiUsage, memorial: buildAnalysisMemorial(analysis, events, aiUsage) });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/v1/analyses/:id/dossier.md", async (req, res) => {
    try {
      const analysis = await dependencies.repo.getAnalysis(req.params.id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const [events, usageRecords] = await Promise.all([
        dependencies.repo.listAnalysisDossierEvents(req.params.id),
        dependencies.repo.listAnalysisAiUsage(analysis.id)
      ]);
      const aiUsage = summarizeAiUsage(usageRecords);
      const safeName = analysis.name.normalize("NFKD").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "analise";
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="memorial-${safeName}.md"`);
      res.send(buildAnalysisMemorial(analysis, events, aiUsage));
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/dossier/reflection", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const analysis = await dependencies.repo.getAnalysis(analysisId);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      assertAnalysisCanBeReflected(analysis);
      const runtimeConfig = await getCurrentRuntimeConfig();
      const muse = runtimeConfig?.muse || dependencies.muse || {
        enabled: false, baseUrl: "https://api.meta.ai/v1", model: "", apiKey: undefined
      };
      const result = await generateAndRecordAnalysisReflection(
        dependencies.repo,
        analysis,
        muse,
        principalFrom(res)?.id,
        generateDossierReflection
      );
      res.status(result.reused ? 200 : 201).json(result);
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

  app.get("/api/v1/learning/feedback", requirePermission("learning.read"), async (req, res) => {
    try {
      const query = learningFeedbackQuerySchema.parse(req.query);
      const actor = principalFrom(res);
      if (dependencies.accessControl && actor && query.analysisId) {
        const analysis = await dependencies.repo.getAnalysis(query.analysisId);
        if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
        const team = Boolean(analysis.ownerUserId && await dependencies.accessControl.userManages(actor.id, analysis.ownerUserId));
        if (!canReadAnalysis(actor, analysis.ownerUserId, team)) throw new PlanvisionError("ANALYSIS_ACCESS_DENIED", "Você não pode consultar o feedback desta análise", 403);
      }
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
        originalName: sheet.originalName ?? sheet.name,
        renamed: Boolean(sheet.renamed),
        text: sheet.text,
        ocrUsed: sheet.ocrUsed,
        countRegion: sheet.countRegion,
        excludedRegions: sheet.excludedRegions,
        previewUrl: `/api/v1/analyses/${req.params.id}/sheets/${sheet.id}/preview`
      })) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/sheets/:sheetId", async (req, res) => {
    try {
      const id = routeParam(req.params.id);
      const sheetId = routeParam(req.params.sheetId);
      const { name } = sheetNameSchema.parse(req.body);
      const analysis = await dependencies.repo.getAnalysis(id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const sheets = await dependencies.repo.listSheets(id);
      if (!sheets.some((candidate) => candidate.id === sheetId)) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
      const actor = principalFrom(res);
      const sheet = await dependencies.repo.renameSheet(id, sheetId, name, actor?.id);
      dependencies.logger.info("analysis_sheet_renamed", { analysisId: id, sheetId, actorUserId: actor?.id });
      res.json({ sheet: {
        id: sheet.id, pageNumber: sheet.pageNumber, sheetType: sheet.sheetType,
        name: sheet.name, originalName: sheet.originalName ?? sheet.name, renamed: Boolean(sheet.renamed)
      } });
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

  app.get("/api/v1/analyses/:id/candidates/:candidateId/crop", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const candidateId = routeParam(req.params.candidateId);
      const [candidate, sheets] = await Promise.all([
        dependencies.repo.listCandidates(analysisId).then((items) => items.find((item) => item.candidateId === candidateId)),
        dependencies.repo.listSheets(analysisId)
      ]);
      const sheet = candidate && sheets.find((item) => item.id === candidate.sheetId);
      if (!candidate || !sheet?.previewPath) throw new PlanvisionError("CANDIDATE_CROP_NOT_FOUND", "Recorte do candidato não encontrado", 404);
      const imagePath = dependencies.storage.safeDownloadPath(sheet.previewPath);
      const image = sharp(await dependencies.storage.readFile(imagePath));
      const metadata = await image.metadata();
      if (!metadata.width || !metadata.height) throw new PlanvisionError("CANDIDATE_CROP_NOT_FOUND", "Prévia da prancha inválida", 404);
      const paddingX = candidate.bbox.width * 0.2;
      const paddingY = candidate.bbox.height * 0.2;
      const left = Math.max(0, Math.floor((candidate.bbox.x - paddingX) * metadata.width));
      const top = Math.max(0, Math.floor((candidate.bbox.y - paddingY) * metadata.height));
      const right = Math.min(metadata.width, Math.ceil((candidate.bbox.x + candidate.bbox.width + paddingX) * metadata.width));
      const bottom = Math.min(metadata.height, Math.ceil((candidate.bbox.y + candidate.bbox.height + paddingY) * metadata.height));
      const crop = await image.extract({ left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }).png().toBuffer();
      res.type("image/png").send(crop);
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

  app.get("/api/v1/analyses/:id/review-groups", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const analysis = await dependencies.repo.getAnalysis(analysisId);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const [sheets, candidates, findings, catalog] = await Promise.all([
        dependencies.repo.listSheets(analysisId), dependencies.repo.listCandidates(analysisId),
        dependencies.repo.listFindings(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      res.json({ pages: buildReviewGroups({ analysisId, sheets, candidates, findings, catalog }) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/review-groups/:groupId/decision", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const groupId = routeParam(req.params.groupId);
      const input = reviewGroupDecisionSchema.parse(req.body);
      const analysis = await dependencies.repo.getAnalysis(analysisId);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const [sheets, candidates, findings, catalog] = await Promise.all([
        dependencies.repo.listSheets(analysisId), dependencies.repo.listCandidates(analysisId),
        dependencies.repo.listFindings(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      const { pages, duplicates } = buildReviewGroupsDetailed({ analysisId, sheets, candidates, findings, catalog });
      const group = pages.flatMap((page) => page.groups).find((entry) => entry.groupId === groupId && (entry.kind !== "removed" || entry.status === "pending"));
      if (!group) throw new PlanvisionError("REVIEW_GROUP_NOT_FOUND", "Grupo de revisão não encontrado", 404);
      const memberIds = new Set(group.members.map((member) => member.candidateId));
      if (input.excludedCandidateIds.some((id) => !memberIds.has(id))) throw new PlanvisionError("REVIEW_GROUP_MEMBER_INVALID", "Há itens selecionados que não pertencem a este grupo", 400);
      if (input.action === "confirm" && !catalog.items.some((item) => item.id === input.itemId)) throw new PlanvisionError("CATALOG_ITEM_NOT_FOUND", "Item não encontrado no catálogo", 404);
      const excluded = new Set(input.action === "not_item" ? [...memberIds] : input.excludedCandidateIds);
      const selected = [...memberIds].filter((id) => !excluded.has(id));
      const separatedIds = input.action === "confirm" ? [...excluded] : [];
      const rejectedIds = input.action === "not_item" ? [...memberIds] : [];
      const duplicateLinks = duplicates.filter((duplicate) => duplicate.groupId === groupId
        && (memberIds.has(duplicate.mergedIntoCandidateId) || separatedIds.includes(duplicate.mergedIntoCandidateId)));
      await dependencies.repo.withReviewTransaction(analysisId, async (transaction) => {
        const before = await transaction.getSnapshot();
        const transactionSheets = await transaction.listSheets();
        for (const candidateId of selected) await transaction.updateCandidate(candidateId, { action: "classify", itemId: input.itemId });
        for (const candidateId of separatedIds) await transaction.updateCandidate(candidateId, { action: "separate" });
        for (const candidateId of rejectedIds) await transaction.updateCandidate(candidateId, { action: "reject", discardReasonCode: "not_security_item", discardReasonNote: "Grupo marcado como não pertencente aos itens de incêndio" });
        for (const duplicate of duplicateLinks) await transaction.updateCandidate(duplicate.candidateId, {
          action: "reject", discardReasonCode: "duplicate", discardReasonNote: `duplicata de ${duplicate.mergedIntoCandidateId}`
        });
        const after = await transaction.getSnapshot();
        const feedback = [...selected.map((candidateId) => ({ candidateId, action: "classify_candidate" as const, reasonCode: undefined as DiscardReasonCode | undefined, reasonNote: undefined as string | undefined })),
          ...rejectedIds.map((candidateId) => ({ candidateId, action: "reject_candidate" as const, reasonCode: "not_security_item" as const, reasonNote: "Grupo marcado como não pertencente aos itens de incêndio" })),
          ...duplicateLinks.map(({ candidateId, mergedIntoCandidateId }) => ({ candidateId, action: "reject_candidate" as const, reasonCode: "duplicate" as const, reasonNote: `duplicata de ${mergedIntoCandidateId}` }))]
          .map(({ candidateId, action, reasonCode, reasonNote }) => buildReviewFeedbackDraft({
            action, targetType: "candidate", targetId: candidateId, before, after,
            pageNumbersBySheetId: new Map(transactionSheets.map((sheet) => [sheet.id, sheet.pageNumber])),
            discardReasonCode: reasonCode,
            discardReasonNote: reasonNote
          })).filter((draft): draft is NonNullable<typeof draft> => Boolean(draft));
        for (const draft of feedback) draft.actorUserId = principalFrom(res)?.id;
        await transaction.recordHistory(input.action === "confirm" ? `Confirmar grupo: ${group.title}` : `Marcar grupo como não é item: ${group.title}`, before, after, feedback, principalFrom(res)?.id);
      });
      await finalizeReports(analysisId, dependencies.repo, dependencies.storage, dependencies.catalog);
      const [nextCandidates, nextFindings, nextSheets, nextCatalog] = await Promise.all([
        dependencies.repo.listCandidates(analysisId), dependencies.repo.listFindings(analysisId),
        dependencies.repo.listSheets(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      res.json({ pages: buildReviewGroups({ analysisId, sheets: nextSheets, candidates: nextCandidates, findings: nextFindings, catalog: nextCatalog }), history: await dependencies.repo.getReviewHistory(analysisId) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/review-groups/:groupId/members/:candidateId/separate", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const groupId = routeParam(req.params.groupId);
      const candidateId = routeParam(req.params.candidateId);
      const [sheets, candidates, findings, catalog] = await Promise.all([
        dependencies.repo.listSheets(analysisId), dependencies.repo.listCandidates(analysisId),
        dependencies.repo.listFindings(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      const { pages, duplicates } = buildReviewGroupsDetailed({ analysisId, sheets, candidates, findings, catalog });
      const group = pages.flatMap((page) => page.groups).find((entry) => entry.groupId === groupId);
      if (!group || group.kind === "removed" || !group.members.some((member) => member.candidateId === candidateId)) {
        throw new PlanvisionError("REVIEW_GROUP_MEMBER_INVALID", "O candidato não pertence a este grupo", 404);
      }
      const duplicateLinks = duplicates.filter((duplicate) => duplicate.groupId === groupId && duplicate.mergedIntoCandidateId === candidateId);
      await dependencies.repo.withReviewTransaction(analysisId, async (transaction) => {
        const before = await transaction.getSnapshot();
        await transaction.updateCandidate(candidateId, { action: "separate" });
        for (const duplicate of duplicateLinks) await transaction.updateCandidate(duplicate.candidateId, {
          action: "reject", discardReasonCode: "duplicate", discardReasonNote: `duplicata de ${candidateId}`
        });
        await transaction.recordHistory(`Separar item do grupo: ${candidateId}`, before, await transaction.getSnapshot(), undefined, principalFrom(res)?.id);
      });
      const [nextSheets, nextCandidates, nextFindings, nextCatalog] = await Promise.all([
        dependencies.repo.listSheets(analysisId), dependencies.repo.listCandidates(analysisId),
        dependencies.repo.listFindings(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      res.json({ pages: buildReviewGroups({ analysisId, sheets: nextSheets, candidates: nextCandidates, findings: nextFindings, catalog: nextCatalog }), history: await dependencies.repo.getReviewHistory(analysisId) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/review-groups/undo", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const history = await dependencies.repo.undoReviewHistory(analysisId, principalFrom(res)?.id);
      await finalizeReports(analysisId, dependencies.repo, dependencies.storage, dependencies.catalog);
      const [sheets, candidates, findings, catalog] = await Promise.all([
        dependencies.repo.listSheets(analysisId), dependencies.repo.listCandidates(analysisId),
        dependencies.repo.listFindings(analysisId), dependencies.repo.getCatalogForAnalysis(analysisId)
      ]);
      res.json({ pages: buildReviewGroups({ analysisId, sheets, candidates, findings, catalog }), history });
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

  app.post("/api/v1/analyses/:id/candidates/:candidateId/create-symbol", requirePermission("library.write"), symbolUpload.array("referenceImages", 1), async (req, res) => {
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
        async (transaction) => {
          const item = await transaction.createSymbolLibraryItem(input, images);
          await transaction.addSymbolToAnalysisCatalog(item.id);
          const updatedCandidate = await transaction.updateCandidate(candidateId, {
            action: "classify", itemId: item.id, bbox
          });
          return { item, candidate: updatedCandidate };
        },
        { actorUserId: principalFrom(res)?.id }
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
        (transaction) => transaction.updateCandidate(req.params.candidateId, input),
        {
          actorUserId: principalFrom(res)?.id,
          discardReasonCode: input.action === "reject" ? input.discardReasonCode : undefined,
          discardReasonNote: input.action === "reject" ? input.discardReasonNote : undefined
        }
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

  app.patch("/api/v1/analyses/:id/candidates/:candidateId/bbox", async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const candidateId = routeParam(req.params.candidateId);
      const { bbox } = candidateBboxUpdateSchema.parse(req.body);
      const candidate = await withReviewHistory(
        dependencies.repo, analysisId, "Ajustar caixa do candidato",
        { action: "resize", targetType: "candidate", targetId: candidateId },
        (transaction) => transaction.updateCandidate(candidateId, { action: "resize", bbox }),
        { actorUserId: principalFrom(res)?.id }
      );
      await finalizeReports(analysisId, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ candidate, history: await dependencies.repo.getReviewHistory(analysisId) });
    } catch (error) { sendError(res, error); }
  });

  app.patch("/api/v1/analyses/:id/findings/:findingId", async (req, res) => {
    try {
      const input = updateFindingSchema.parse(req.body);
      const finding = await withReviewHistory<Finding>(
        dependencies.repo,
        req.params.id,
        findingHistoryLabels[input.action],
        { action: input.action, targetType: "finding", targetId: req.params.findingId },
        (transaction) => transaction.updateFinding(req.params.findingId, input),
        {
          actorUserId: principalFrom(res)?.id,
          discardReasonCode: input.action === "reject" ? input.discardReasonCode : undefined,
          discardReasonNote: input.action === "reject" ? input.discardReasonNote : undefined
        }
      );
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.json({ finding: { ...finding, item: publicCatalogItem(catalogItemById(catalog, finding.itemId)) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/findings", async (req, res) => {
    try {
      const input = addFindingSchema.parse(req.body) as { sheetId: string; itemId: string; bbox: BBox };
      const finding = await withReviewHistory<Finding>(
        dependencies.repo,
        req.params.id,
        "Adicionar ocorrência",
        { action: "add", targetType: "finding", targetId: (result) => result.id },
        (transaction) => transaction.addFinding(input),
        { actorUserId: principalFrom(res)?.id }
      );
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      const catalog = await dependencies.repo.getCatalogForAnalysis(req.params.id);
      res.status(201).json({ finding: { ...finding, item: publicCatalogItem(catalogItemById(catalog, finding.itemId)) }, history: await dependencies.repo.getReviewHistory(req.params.id) });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/manual-symbol-occurrences", requirePermission("library.write"), symbolUpload.array("referenceImages", 1), async (req, res) => {
    try {
      const analysisId = routeParam(req.params.id);
      const input = parseSymbolLibraryBody(req.body as Record<string, unknown>);
      const sheetId = typeof req.body.sheetId === "string" ? req.body.sheetId : "";
      let requestedBbox: unknown = req.body.bbox;
      if (typeof requestedBbox === "string") {
        try { requestedBbox = JSON.parse(requestedBbox); }
        catch { throw new PlanvisionError("BBOX_INVALID", "A área escolhida para a ocorrência não é válida"); }
      }
      const bbox = bboxSchema.parse(requestedBbox) as BBox;
      const sheet = (await dependencies.repo.listSheets(analysisId)).find((entry) => entry.id === sheetId);
      if (!sheet) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
      const uploadedImages = symbolImageUploads(req.files);
      if (uploadedImages.length !== 1) throw new PlanvisionError("SYMBOL_REFERENCE_REQUIRED", "O recorte da ocorrência é necessário como referência para cadastrar o item.");
      const images = uploadedImages.map((image) => ({
        ...image,
        caption: "Recorte de referência confirmado na página " + sheet.pageNumber + "."
      }));
      const result = await withReviewHistory<{ item: SymbolLibraryRecord; finding: Finding }>(
        dependencies.repo,
        analysisId,
        "Cadastrar item e adicionar ocorrência manualmente: " + input.name,
        { action: "add", targetType: "finding", targetId: (value) => value.finding.id },
        async (transaction) => {
          const item = await transaction.createSymbolLibraryItem(input, images);
          await transaction.addSymbolToAnalysisCatalog(item.id);
          const finding = await transaction.addFinding({ sheetId, itemId: item.id, bbox });
          return { item, finding };
        },
        { actorUserId: principalFrom(res)?.id }
      );
      const catalog = await dependencies.repo.getCatalogForAnalysis(analysisId);
      await finalizeReports(analysisId, dependencies.repo, dependencies.storage, catalog);
      res.status(201).json({
        item: publicCatalogItem(catalogItemById(catalog, result.item.id)),
        finding: { ...result.finding, item: publicCatalogItem(catalogItemById(catalog, result.item.id)) },
        history: await dependencies.repo.getReviewHistory(analysisId)
      });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/history/undo", async (req, res) => {
    try {
      const history = await dependencies.repo.undoReviewHistory(req.params.id, principalFrom(res)?.id);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ history });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/history/redo", async (req, res) => {
    try {
      const history = await dependencies.repo.redoReviewHistory(req.params.id, principalFrom(res)?.id);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ history });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/v1/analyses/:id/approve", async (req, res) => {
    try {
      const analysis = await dependencies.repo.approveAnalysis(req.params.id, principalFrom(res)?.id);
      recordAnalysisFinal(analysis.id, analysis.status);
      await finalizeReports(req.params.id, dependencies.repo, dependencies.storage, dependencies.catalog);
      res.json({ analysis });
    } catch (error) {
      if (error instanceof PlanvisionError && error.code === "CANDIDATE_REVIEW_REQUIRED") {
        try {
          const [sheets, candidates, findings, catalog] = await Promise.all([
            dependencies.repo.listSheets(req.params.id), dependencies.repo.listCandidates(req.params.id),
            dependencies.repo.listFindings(req.params.id), dependencies.repo.getCatalogForAnalysis(req.params.id)
          ]);
          const pendingCandidateIds = candidates.filter((candidate) => candidate.status === "unclassified" || candidate.status === "ambiguous").map((candidate) => candidate.candidateId);
          const pendingIds = new Set(pendingCandidateIds);
          const pendingGroupIds = buildReviewGroups({ analysisId: req.params.id, sheets, candidates, findings, catalog })
            .flatMap((page) => page.groups).filter((group) => group.members.some((member) => pendingIds.has(member.candidateId))).map((group) => group.groupId);
          throw new PlanvisionError(error.code, error.message, error.status, { pendingCandidateIds, pendingGroupIds });
        } catch (enrichedError) { sendError(res, enrichedError); }
      } else sendError(res, error);
    }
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

  app.get("/api/v1/analyses/:id/original.pdf", async (req, res) => {
    try {
      const id = routeParam(req.params.id);
      const analysis = await dependencies.repo.getAnalysis(id);
      if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const originalPath = dependencies.storage.safeDownloadPath(path.join(dependencies.storage.jobDir(id), "original.pdf"));
      if (!await dependencies.storage.exists(originalPath)) {
        throw new PlanvisionError("ANALYSIS_ORIGINAL_NOT_FOUND", "O PDF original não está mais disponível", 404);
      }
      const downloadName = path.basename(analysis.originalFilename.replace(/\\/g, "/"))
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim() || "planta.pdf";
      res.download(originalPath, downloadName);
    } catch (error) { sendError(res, error); }
  });

  // Only browser document navigations receive the branded 404. Unknown API
  // endpoints and missing static assets retain their existing response paths.
  app.use((req, res, next) => {
    const acceptsHtml = /(?:^|,)\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;[^,]*)?/i.test(req.get("accept") || "");
    if (req.method !== "GET" || req.path === "/api" || req.path.startsWith("/api/") || !acceptsHtml) {
      next();
      return;
    }
    preventCaching(res);
    res.status(404).sendFile(path.join(publicDir, "errors", "404.html"));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => sendError(res, error));
  return app;
}
