import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const bool = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
};

const integer = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const absolute = (value: string | undefined, fallback: string): string =>
  path.resolve(process.cwd(), value || fallback);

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
  pythonBinary: string;
  singleUserPassword?: string;
  muse: {
    enabled: boolean;
    baseUrl: string;
    apiKey?: string;
    model: string;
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
  pythonBinary: process.env.PYTHON_BINARY || path.resolve(process.cwd(), ".venv/bin/python"),
  singleUserPassword: process.env.SINGLE_USER_PASSWORD && process.env.SINGLE_USER_PASSWORD !== "change-me"
    ? process.env.SINGLE_USER_PASSWORD
    : undefined,
  muse: {
    enabled: bool(process.env.MUSE_ENABLED, false),
    baseUrl: process.env.MUSE_BASE_URL || "https://api.meta.ai/v1",
    apiKey: process.env.MUSE_API_KEY || undefined,
    model: process.env.MUSE_MODEL || "muse-spark-1.3"
  },
  runEmbeddedWorker: bool(process.env.RUN_EMBEDDED_WORKER, true)
};
