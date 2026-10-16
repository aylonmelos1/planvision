import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const configuredMuseKey = process.env.MUSE_API_KEY?.trim();
const museApiKey = configuredMuseKey && !configuredMuseKey.toLowerCase().startsWith("cole-sua-chave")
  ? configuredMuseKey
  : undefined;
const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || undefined;
const typeSafeApiKey = process.env.TYPESAFE_API_KEY?.trim() || undefined;

const visionProvider = (value: string | undefined): "muse" | "gemini" => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "muse") return "muse";
  if (normalized === "gemini") return "gemini";
  throw new Error("VISION_PROVIDER inválido. Valores aceitos: muse, gemini.");
};

const bool = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
};

const integer = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const nonNegativeInteger = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
};

const decimal = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const absolute = (value: string | undefined, fallback: string): string =>
  path.resolve(process.cwd(), value || fallback);

const logFormat = (value: string | undefined): "json" | "pretty" => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return "json";
  if (normalized === "json" || normalized === "pretty") return normalized;
  throw new Error("LOG_FORMAT inválido. Valores aceitos: json, pretty.");
};

const LOG_LEVELS = ["SILLY", "TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const;
type LogLevel = typeof LOG_LEVELS[number];

const logLevel = (value: string | undefined): LogLevel => {
  const normalized = value?.trim().toUpperCase();
  if (!normalized) return "INFO";
  if (LOG_LEVELS.includes(normalized as LogLevel)) return normalized as LogLevel;
  throw new Error(`LOG_LEVEL inválido. Valores aceitos: ${LOG_LEVELS.join(", ")}.`);
};

export type AppConfig = {
  port: number;
  host: string;
  databaseUrl?: string;
  postgresAdminDatabase: string;
  redisUrl?: string;
  storageRoot: string;
  catalogPath: string;
  it4PdfPath: string;
  maxUploadBytes: number;
  maxPages: number;
  analysisTimeoutMs: number;
  previewDpi: number;
  visionDpi: number;
  vectorLegendMatchEnabled?: boolean;
  pythonBinary: string;
  logging?: {
    format: "json" | "pretty";
    level: LogLevel;
  };
  singleUserPassword?: string;
  adminPassword?: string;
  adminUsername: string;
  adminEmail?: string;
  emailAuth?: {
    challengeSecret?: string;
    apiUrl: string;
    apiKey?: string;
    from?: string;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecure?: boolean;
    smtpUser?: string;
    smtpPass?: string;
    smtpFromEmail?: string;
    smtpFromName?: string;
  };
  settingsEncryptionKey?: string;
  visionProvider: "muse" | "gemini";
  muse: {
    enabled: boolean;
    baseUrl: string;
    apiKey?: string;
    model: string;
    layoutRetries: number;
    cacheDir?: string;
  };
  gemini: {
    apiKey?: string;
    model: string;
    layoutRetries: number;
    cacheDir?: string;
  };
  jev?: {
    enabled: boolean;
    imagesEnabled: boolean;
    apiKey?: string;
    endpoint: string;
    model: string;
    batchSize: number;
    useHumanReviewedExamples?: boolean;
    autoAcceptMinConfidence: number;
    autoAcceptMinProbability: number;
    timeoutMs: number;
  };
  runEmbeddedWorker: boolean;
};

export const config: AppConfig = {
  port: integer(process.env.PORT, 3000),
  host: process.env.HOST || "127.0.0.1",
  databaseUrl: process.env.DATABASE_URL || undefined,
  postgresAdminDatabase: process.env.POSTGRES_ADMIN_DATABASE || "postgres",
  redisUrl: process.env.REDIS_URL || undefined,
  storageRoot: absolute(process.env.STORAGE_ROOT, "./data"),
  catalogPath: absolute(process.env.CATALOG_PATH, "./data/catalog/it4-items.json"),
  it4PdfPath: absolute(process.env.IT4_PDF, "./docs/it_04-2016_-_simbolos_graficos.pdf"),
  maxUploadBytes: integer(process.env.MAX_UPLOAD_BYTES, 200 * 1024 * 1024),
  maxPages: integer(process.env.MAX_PAGES, 100),
  analysisTimeoutMs: integer(process.env.ANALYSIS_TIMEOUT_MS, 900_000),
  previewDpi: integer(process.env.PREVIEW_DPI, 108),
  visionDpi: integer(process.env.VISION_DPI, 180),
  vectorLegendMatchEnabled: bool(process.env.VECTOR_LEGEND_MATCH_ENABLED, false),
  pythonBinary: process.env.PYTHON_BINARY || path.resolve(process.cwd(), ".venv/bin/python"),
  logging: {
    format: logFormat(process.env.LOG_FORMAT),
    level: logLevel(process.env.LOG_LEVEL)
  },
  singleUserPassword: process.env.SINGLE_USER_PASSWORD && process.env.SINGLE_USER_PASSWORD !== "change-me"
    ? process.env.SINGLE_USER_PASSWORD
    : undefined,
  adminPassword: process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD !== "change-me"
    ? process.env.ADMIN_PASSWORD
    : undefined,
  adminUsername: process.env.PLANVISION_ADMIN_USERNAME?.trim() || "admin",
  adminEmail: process.env.ADMIN_EMAIL?.trim() || undefined,
  emailAuth: {
    challengeSecret: process.env.AUTH_CHALLENGE_SECRET?.trim() || undefined,
    apiUrl: process.env.AUTH_EMAIL_API_URL?.trim() || "https://api.resend.com/emails",
    apiKey: process.env.AUTH_EMAIL_API_KEY?.trim() || undefined,
    from: process.env.AUTH_EMAIL_FROM?.trim() || undefined,
    smtpHost: process.env.SMTP_HOST?.trim() || undefined,
    smtpPort: process.env.SMTP_PORT ? integer(process.env.SMTP_PORT, 587) : undefined,
    smtpSecure: bool(process.env.SMTP_SECURE, false),
    smtpUser: process.env.SMTP_USER?.trim() || undefined,
    smtpPass: process.env.SMTP_PASS || undefined,
    smtpFromEmail: process.env.SMTP_FROM_EMAIL?.trim() || undefined,
    smtpFromName: process.env.SMTP_FROM_NAME?.trim() || undefined
  },
  settingsEncryptionKey: process.env.SETTINGS_ENCRYPTION_KEY?.trim() || undefined,
  visionProvider: visionProvider(process.env.VISION_PROVIDER),
  muse: {
    enabled: bool(process.env.MUSE_ENABLED, false),
    baseUrl: process.env.MUSE_BASE_URL || "https://api.meta.ai/v1",
    apiKey: museApiKey,
    model: process.env.MUSE_MODEL || "muse-spark-1.3",
    layoutRetries: nonNegativeInteger(process.env.MUSE_LAYOUT_RETRIES, 1),
    cacheDir: absolute(process.env.MUSE_CACHE_DIR, "./data/cache/muse")
  },
  gemini: {
    apiKey: geminiApiKey,
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    layoutRetries: nonNegativeInteger(process.env.GEMINI_LAYOUT_RETRIES, 1),
    cacheDir: absolute(process.env.GEMINI_CACHE_DIR, "./data/cache/gemini")
  },
  jev: {
    enabled: bool(process.env.JEV_ENABLED, false),
    imagesEnabled: bool(process.env.JEV_IMAGES_ENABLED, false),
    apiKey: typeSafeApiKey,
    endpoint: process.env.JEV_ENDPOINT || "https://api.typesafe.ai/v1/systemone",
    model: process.env.JEV_MODEL || "jev-latest",
    batchSize: integer(process.env.JEV_BATCH_SIZE, 16),
    useHumanReviewedExamples: bool(process.env.JEV_USE_REVIEWED_EXAMPLES, true),
    autoAcceptMinConfidence: decimal(process.env.JEV_AUTO_ACCEPT_MIN_CONFIDENCE, 0.75),
    autoAcceptMinProbability: decimal(process.env.JEV_AUTO_ACCEPT_MIN_PROBABILITY, 0.75),
    timeoutMs: integer(process.env.JEV_TIMEOUT_MS, 120_000)
  },
  runEmbeddedWorker: bool(process.env.RUN_EMBEDDED_WORKER, true)
};
