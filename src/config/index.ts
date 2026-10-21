import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

// Para acrescentar uma chave, inclua-a no bloco da área correspondente e mapeie-a em `config`.
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalText = z.preprocess(
  (value) => typeof value === "string" ? value.trim() || undefined : value,
  z.string().min(1, { error: "precisa ser informado" }).optional()
);

const optionalSecret = z.preprocess(
  (value) => typeof value === "string" ? value.trim() || undefined : value,
  z.string().optional()
);

const password = z.preprocess(
  (value) => value === "change-me" || (typeof value === "string" && value.trim() === "") ? undefined : value,
  z.string().optional()
);

const settingsEncryptionKey = optionalSecret.refine((value) => {
  if (value === undefined) return true;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 32 && decoded.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "");
}, { error: "precisa ser uma chave Base64 válida de 32 bytes" });

function text(defaultValue: string): z.ZodType<string> {
  return z.preprocess(emptyToUndefined, z.string().trim().min(1, { error: "precisa ser informado" }).default(defaultValue));
}

function integer(defaultValue: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): z.ZodType<number> {
  return z.preprocess(
    (value) => value === undefined || (typeof value === "string" && value.trim() === "") ? defaultValue : value,
    z.coerce.number({ error: "formato esperado: número inteiro" })
      .refine((value) => Number.isSafeInteger(value) && value >= minimum && value <= maximum, {
        error: `formato esperado: número inteiro entre ${minimum} e ${maximum}`
      })
  );
}

function optionalInteger(minimum = 1, maximum = Number.MAX_SAFE_INTEGER): z.ZodType<number | undefined> {
  return z.preprocess(
    emptyToUndefined,
    z.coerce.number({ error: "formato esperado: número inteiro" })
      .refine((value) => Number.isSafeInteger(value) && value >= minimum && value <= maximum, {
        error: `formato esperado: número inteiro entre ${minimum} e ${maximum}`
      })
      .optional()
  );
}

function decimal(defaultValue: number, minimum: number, maximum: number): z.ZodType<number> {
  return z.preprocess(
    (value) => value === undefined || value === "" ? defaultValue : value,
    z.coerce.number({ error: "formato esperado: número decimal" })
      .refine((value) => Number.isFinite(value) && value >= minimum && value <= maximum, {
        error: `formato esperado: número entre ${minimum} e ${maximum}`
      })
  );
}

function boolean(defaultValue: boolean): z.ZodType<boolean> {
  return z.preprocess((value) => {
    if (value === undefined) return defaultValue;
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off", ""].includes(normalized)) return false;
    return value;
  }, z.boolean({ error: "formato esperado: true, false, 1, 0, yes, no, on ou off" }));
}

function url(defaultValue?: string, protocols: string[] = ["http:", "https:"]): z.ZodType<string | undefined> {
  return z.preprocess(
    (value) => typeof value === "string" ? value.trim() || defaultValue : value === undefined ? defaultValue : value,
    z.string().optional().refine((value) => {
      if (value === undefined) return true;
      try { return protocols.includes(new URL(value).protocol); }
      catch { return false; }
    }, { error: `formato esperado: URL com protocolo ${protocols.join(" ou ")}` })
  );
}

const serverEnvironment = {
  PORT: integer(3000, 1, 65_535),
  HOST: text("127.0.0.1"),
  PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, z.string().trim().url().optional()
    .refine((value) => {
      if (value === undefined) return true;
      try {
        const parsed = new URL(value);
        return ["http:", "https:"].includes(parsed.protocol)
          && !parsed.username && !parsed.password
          && parsed.pathname === "/" && !parsed.search && !parsed.hash;
      } catch { return false; }
    }, { error: "precisa ser uma origem HTTP ou HTTPS sem caminho" })
    .transform((value) => value ? new URL(value).origin : undefined)),
  TRUST_PROXY: z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (!normalized) return "loopback";
    if (normalized === "true") return true;
    if (normalized === "false") return false;
    if (/^\d+$/.test(normalized)) return Number(normalized);
    return value.trim();
  }, z.union([z.boolean(), z.number().int().min(0), z.string().min(1)]).default("loopback")),
  CLIENT_IP_HEADER: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.string().optional()
  ),
  NODE_ENV: optionalText,
  PLANVISION_VERSION: optionalText,
  PLANVISION_BUILD_ID: optionalText,
  LOG_FORMAT: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["json", "pretty"], { error: "valores aceitos: json, pretty" }).default("json")
  ),
  LOG_LEVEL: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toUpperCase() || undefined : value,
    z.enum(["SILLY", "TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"], { error: "nível de log inválido" }).default("INFO")
  )
};

const observabilityEnvironment = {
  SENTRY_DSN: url(),
  SENTRY_ENVIRONMENT: optionalText,
  SENTRY_TRACES_SAMPLE_RATE: decimal(0, 0, 1),
  METRICS_TOKEN: optionalSecret,
  METRICS_WEB_PORT: integer(9464, 1, 65_535),
  METRICS_WORKER_PORT: integer(9465, 1, 65_535)
};

const databaseEnvironment = {
  DATABASE_URL: url(undefined, ["postgres:", "postgresql:"]),
  POSTGRES_ADMIN_DATABASE: text("postgres")
};

const redisEnvironment = {
  REDIS_URL: url(undefined, ["redis:", "rediss:"])
};

const queueEnvironment = {
  QUEUE_MAX_ATTEMPTS: integer(3, 1, 10),
  QUEUE_BACKOFF_MS: integer(5_000, 100, 300_000)
};

const authEnvironment = {
  SINGLE_USER_PASSWORD: password,
  ADMIN_PASSWORD: password,
  PLANVISION_ADMIN_USERNAME: text("admin"),
  ADMIN_EMAIL: optionalText,
  AUTH_CHALLENGE_SECRET: optionalSecret,
  SETTINGS_ENCRYPTION_KEY: settingsEncryptionKey
};

const emailEnvironment = {
  AUTH_EMAIL_API_URL: url("https://api.resend.com/emails"),
  AUTH_EMAIL_API_KEY: optionalSecret,
  AUTH_EMAIL_FROM: optionalText,
  SMTP_HOST: optionalText,
  SMTP_PORT: optionalInteger(1, 65_535),
  SMTP_SECURE: boolean(false),
  SMTP_USER: optionalText,
  SMTP_PASS: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_FROM_EMAIL: optionalText,
  SMTP_FROM_NAME: text("PlanVision")
};

const storageEnvironment = {
  STORAGE_ROOT: z.preprocess((value) => value || "./data", z.string().transform((value) => path.resolve(process.cwd(), value))),
  MAX_CONCURRENT_UPLOADS_PER_USER: integer(2),
  MAX_ACTIVE_ANALYSES_PER_USER: integer(5),
  CACHE_TTL_DAYS: integer(30),
  ANALYSIS_RETENTION_DAYS: optionalInteger(1),
  CATALOG_PATH: z.preprocess((value) => value || "./data/catalog/it4-items.json", z.string().transform((value) => path.resolve(process.cwd(), value))),
  IT4_PDF: z.preprocess((value) => value || "./docs/it_04-2016_-_simbolos_graficos.pdf", z.string().transform((value) => path.resolve(process.cwd(), value)))
};

const analysisEnvironment = {
  MAX_UPLOAD_BYTES: integer(200 * 1024 * 1024),
  MAX_PAGES: integer(100),
  ANALYSIS_TIMEOUT_MS: integer(900_000),
  PREVIEW_DPI: integer(108),
  VISION_DPI: integer(180),
  VECTOR_LEGEND_MATCH_ENABLED: boolean(false),
  AI_USAGE_PRICING: z.preprocess(emptyToUndefined, z.string().trim().max(2_000).optional()),
  VISION_PROVIDER: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["muse", "gemini"], { error: "valores aceitos: muse, gemini" }).default("muse")
  ),
  PYTHON_BINARY: text(path.resolve(process.cwd(), ".venv/bin/python"))
};

const museEnvironment = {
  MUSE_ENABLED: boolean(false),
  MUSE_BASE_URL: url("https://api.meta.ai/v1"),
  MUSE_API_KEY: z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim();
    return !normalized || normalized.toLowerCase().startsWith("cole-sua-chave") ? undefined : normalized;
  }, z.string().optional()),
  MUSE_MODEL: text("muse-spark-1.3"),
  MUSE_CACHE_DIR: z.preprocess((value) => value || "./data/cache/muse", z.string().transform((entry) => path.resolve(process.cwd(), entry))),
  MUSE_LAYOUT_RETRIES: integer(1, 0)
};

const geminiEnvironment = {
  GEMINI_API_KEY: optionalSecret,
  GEMINI_MODEL: text("gemini-3.8-flash"),
  GEMINI_LAYOUT_RETRIES: integer(1, 0),
  GEMINI_CACHE_DIR: z.preprocess((value) => value || "./data/cache/gemini", z.string().transform((entry) => path.resolve(process.cwd(), entry)))
};

const jevEnvironment = {
  JEV_ENABLED: boolean(false),
  JEV_IMAGES_ENABLED: boolean(false),
  TYPESAFE_API_KEY: optionalSecret,
  JEV_ENDPOINT: url("https://api.typesafe.ai/v1/systemone"),
  JEV_MODEL: text("jev-latest"),
  JEV_BATCH_SIZE: integer(16),
  JEV_USE_REVIEWED_EXAMPLES: boolean(true),
  JEV_AUTO_ACCEPT_MIN_CONFIDENCE: decimal(0.75, 0, 1),
  JEV_AUTO_ACCEPT_MIN_PROBABILITY: decimal(0.75, 0, 1),
  JEV_TIMEOUT_MS: integer(120_000)
};

const workerEnvironment = { RUN_EMBEDDED_WORKER: boolean(true) };

const configurationEnvironmentSchema = z.object({
  ...serverEnvironment,
  ...observabilityEnvironment,
  ...databaseEnvironment,
  ...redisEnvironment,
  ...queueEnvironment,
  ...authEnvironment,
  ...emailEnvironment,
  ...storageEnvironment,
  ...analysisEnvironment,
  ...museEnvironment,
  ...geminiEnvironment,
  ...jevEnvironment,
  ...workerEnvironment
});

type ConfigurationEnvironment = z.output<typeof configurationEnvironmentSchema>;
type ConfigurationProblem = { key: string; reason: string };

export function formatConfigurationProblems(problems: ConfigurationProblem[]): string {
  const uniqueProblems = [...new Map(problems.map((problem) => [`${problem.key}:${problem.reason}`, problem])).values()];
  return `Configuração inválida:\n${uniqueProblems.map(({ key, reason }) => `- ${key}: ${reason}`).join("\n")}`;
}

function configurationError(problems: ConfigurationProblem[]): Error {
  const error = new Error(formatConfigurationProblems(problems));
  error.stack = error.message;
  return error;
}

function parseConfigurationEnvironment(environment: NodeJS.ProcessEnv): { values: ConfigurationEnvironment; configuredKeys: Set<string> } {
  const parsed = configurationEnvironmentSchema.safeParse(environment);
  const problems: ConfigurationProblem[] = parsed.success
    ? []
    : parsed.error.issues.map((issue) => ({ key: issue.path.map(String).join(".") || "configuração", reason: issue.message }));
  if (problems.length > 0) throw configurationError(problems);
  if (!parsed.success) throw configurationError([{ key: "configuração", reason: "não pôde ser validada" }]);
  return {
    values: parsed.data,
    configuredKeys: new Set(Object.keys(configurationEnvironmentSchema.shape).filter((key) => {
      const value = environment[key];
      return value !== undefined && !(typeof value === "string" && value.trim() === "");
    }))
  };
}

export function parseEnvironmentConfiguration(environment: NodeJS.ProcessEnv): ConfigurationEnvironment {
  return parseConfigurationEnvironment(environment).values;
}

const { values: environment, configuredKeys } = parseConfigurationEnvironment(process.env);

export const runtimeEnvironment = {
  nodeEnvironment: environment.NODE_ENV,
  applicationVersion: environment.PLANVISION_VERSION || "0.1.0",
  buildId: environment.PLANVISION_BUILD_ID
};

export function environmentSettingConfigured(key: string): boolean {
  return configuredKeys.has(key);
}

export type AppConfig = {
  port: number;
  host: string;
  publicOrigin?: string;
  trustProxy?: boolean | number | string;
  clientIpHeader?: string;
  databaseUrl?: string;
  postgresAdminDatabase: string;
  redisUrl?: string;
  queueMaxAttempts: number;
  queueBackoffMs: number;
  storageRoot: string;
  maxConcurrentUploadsPerUser: number;
  maxActiveAnalysesPerUser: number;
  cacheTtlDays: number;
  analysisRetentionDays?: number;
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
    level: "SILLY" | "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";
  };
  observability?: {
    sentryDsn?: string;
    sentryEnvironment: string;
    sentryTracesSampleRate: number;
    metricsToken?: string;
    metricsWebPort: number;
    metricsWorkerPort: number;
  };
  aiUsagePricing?: string;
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

export type ProductionRequirementScope =
  | "server"
  | "worker"
  | "migrate"
  | "ensure-database"
  | "recover-superadmin"
  | "mcp"
  | "muse-check"
  | "analyze";

export type ProductionRequirementOptions = {
  /** Effective environment/database settings, supplied after the server connects to PostgreSQL. */
  effectiveConfig?: AppConfig;
  nodeEnvironment?: string;
};

export const config: AppConfig = {
  port: environment.PORT,
  host: environment.HOST,
  publicOrigin: environment.PUBLIC_ORIGIN,
  trustProxy: environment.TRUST_PROXY ?? "loopback",
  clientIpHeader: environment.CLIENT_IP_HEADER,
  databaseUrl: environment.DATABASE_URL,
  postgresAdminDatabase: environment.POSTGRES_ADMIN_DATABASE,
  redisUrl: environment.REDIS_URL,
  queueMaxAttempts: environment.QUEUE_MAX_ATTEMPTS,
  queueBackoffMs: environment.QUEUE_BACKOFF_MS,
  storageRoot: environment.STORAGE_ROOT,
  maxConcurrentUploadsPerUser: environment.MAX_CONCURRENT_UPLOADS_PER_USER,
  maxActiveAnalysesPerUser: environment.MAX_ACTIVE_ANALYSES_PER_USER,
  cacheTtlDays: environment.CACHE_TTL_DAYS,
  analysisRetentionDays: environment.ANALYSIS_RETENTION_DAYS,
  catalogPath: environment.CATALOG_PATH,
  it4PdfPath: environment.IT4_PDF,
  maxUploadBytes: environment.MAX_UPLOAD_BYTES,
  maxPages: environment.MAX_PAGES,
  analysisTimeoutMs: environment.ANALYSIS_TIMEOUT_MS,
  previewDpi: environment.PREVIEW_DPI,
  visionDpi: environment.VISION_DPI,
  vectorLegendMatchEnabled: environment.VECTOR_LEGEND_MATCH_ENABLED,
  pythonBinary: environment.PYTHON_BINARY,
  logging: { format: environment.LOG_FORMAT, level: environment.LOG_LEVEL },
  observability: {
    sentryDsn: environment.SENTRY_DSN,
    sentryEnvironment: environment.SENTRY_ENVIRONMENT || environment.NODE_ENV || "development",
    sentryTracesSampleRate: environment.SENTRY_TRACES_SAMPLE_RATE,
    metricsToken: environment.METRICS_TOKEN,
    metricsWebPort: environment.METRICS_WEB_PORT,
    metricsWorkerPort: environment.METRICS_WORKER_PORT
  },
  aiUsagePricing: environment.AI_USAGE_PRICING,
  singleUserPassword: environment.SINGLE_USER_PASSWORD,
  adminPassword: environment.ADMIN_PASSWORD,
  adminUsername: environment.PLANVISION_ADMIN_USERNAME,
  adminEmail: environment.ADMIN_EMAIL,
  emailAuth: {
    challengeSecret: environment.AUTH_CHALLENGE_SECRET,
    apiUrl: environment.AUTH_EMAIL_API_URL!,
    apiKey: environment.AUTH_EMAIL_API_KEY,
    from: environment.AUTH_EMAIL_FROM,
    smtpHost: environment.SMTP_HOST,
    smtpPort: environment.SMTP_PORT,
    smtpSecure: environment.SMTP_SECURE,
    smtpUser: environment.SMTP_USER,
    smtpPass: environment.SMTP_PASS,
    smtpFromEmail: environment.SMTP_FROM_EMAIL,
    smtpFromName: environment.SMTP_FROM_NAME
  },
  settingsEncryptionKey: environment.SETTINGS_ENCRYPTION_KEY,
  visionProvider: environment.VISION_PROVIDER,
  muse: {
    enabled: environment.MUSE_ENABLED,
    baseUrl: environment.MUSE_BASE_URL!,
    apiKey: environment.MUSE_API_KEY,
    model: environment.MUSE_MODEL,
    layoutRetries: environment.MUSE_LAYOUT_RETRIES,
    cacheDir: environment.MUSE_CACHE_DIR
  },
  gemini: {
    apiKey: environment.GEMINI_API_KEY,
    model: environment.GEMINI_MODEL,
    layoutRetries: environment.GEMINI_LAYOUT_RETRIES,
    cacheDir: environment.GEMINI_CACHE_DIR
  },
  jev: {
    enabled: environment.JEV_ENABLED,
    imagesEnabled: environment.JEV_IMAGES_ENABLED,
    apiKey: environment.TYPESAFE_API_KEY,
    endpoint: environment.JEV_ENDPOINT!,
    model: environment.JEV_MODEL,
    batchSize: environment.JEV_BATCH_SIZE,
    useHumanReviewedExamples: environment.JEV_USE_REVIEWED_EXAMPLES,
    autoAcceptMinConfidence: environment.JEV_AUTO_ACCEPT_MIN_CONFIDENCE,
    autoAcceptMinProbability: environment.JEV_AUTO_ACCEPT_MIN_PROBABILITY,
    timeoutMs: environment.JEV_TIMEOUT_MS
  },
  runEmbeddedWorker: environment.RUN_EMBEDDED_WORKER
};

/** Validate only the production requirements needed by the selected process entry point. */
export function assertProductionRequirements(
  scope: ProductionRequirementScope,
  appConfig: AppConfig,
  options: ProductionRequirementOptions = {}
): void {
  if ((options.nodeEnvironment ?? runtimeEnvironment.nodeEnvironment) !== "production") return;

  const problems: ConfigurationProblem[] = [];
  const add = (key: string, reason: string): void => { problems.push({ key, reason }); };
  const requiresDatabase = ["server", "worker", "migrate", "ensure-database", "recover-superadmin"].includes(scope);
  const requiresRedis = scope === "server" || scope === "worker";

  if (requiresDatabase && !appConfig.databaseUrl) add("DATABASE_URL", "é obrigatório para este processo em produção");
  if (requiresRedis && !appConfig.redisUrl) add("REDIS_URL", "é obrigatório para a fila de análises em produção");
  if (scope === "worker" && (!appConfig.storageRoot || !path.isAbsolute(appConfig.storageRoot))) {
    add("STORAGE_ROOT", "precisa ser um caminho absoluto acessível ao worker");
  }
  if (scope === "server") {
    if (!appConfig.publicOrigin || !isHttpsUrl(appConfig.publicOrigin)) {
      add("PUBLIC_ORIGIN", "precisa usar HTTPS em produção");
    }
    if (!appConfig.adminPassword) add("ADMIN_PASSWORD", "é obrigatório em produção");
    else if (appConfig.adminPassword.length < 12) add("ADMIN_PASSWORD", "precisa ter pelo menos 12 caracteres");
    if (!appConfig.adminEmail) add("ADMIN_EMAIL", "é obrigatório em produção");

    // Without PostgreSQL, no database-backed setting can supply credentials, so
    // report all server requirements together from the environment config.
    const effectiveConfig = options.effectiveConfig ?? (!appConfig.databaseUrl ? appConfig : undefined);
    if (effectiveConfig) {
      const emailAuth = effectiveConfig.emailAuth;
      if (!emailAuth?.challengeSecret || Buffer.byteLength(emailAuth.challengeSecret, "utf8") < 32) {
        add("AUTH_CHALLENGE_SECRET", "configure um segredo aleatório com pelo menos 32 bytes");
      }
      const smtpConfigured = Boolean(emailAuth?.smtpHost && emailAuth.smtpPort && emailAuth.smtpFromEmail
        && (Boolean(emailAuth.smtpUser) === Boolean(emailAuth.smtpPass)));
      const emailApiConfigured = Boolean(emailAuth?.apiKey && emailAuth.from);
      if (!smtpConfigured && !emailApiConfigured) {
        add("SMTP_HOST/SMTP_PORT/SMTP_FROM_EMAIL ou AUTH_EMAIL_API_KEY/AUTH_EMAIL_FROM", "configure um transporte completo para os códigos de acesso");
      }
      if (!appConfig.databaseUrl) {
        if (effectiveConfig.jev?.enabled && !effectiveConfig.jev.apiKey) {
          add("TYPESAFE_API_KEY", "é necessária quando Jev está ativado; configure-a no ambiente ou nas configurações salvas");
        }
        if (effectiveConfig.muse.enabled && !effectiveConfig.muse.apiKey) {
          add("MUSE_API_KEY", "é necessária quando Muse está ativado; configure-a no ambiente ou nas configurações salvas");
        }
        if (effectiveConfig.visionProvider === "gemini" && !effectiveConfig.gemini.apiKey) {
          add("GEMINI_API_KEY", "é necessária quando Gemini é o provedor visual selecionado; configure-a no ambiente ou nas configurações salvas");
        }
      }
      if (effectiveConfig.emailAuth?.apiUrl && !isHttpsUrl(effectiveConfig.emailAuth.apiUrl)) {
        add("AUTH_EMAIL_API_URL", "precisa usar HTTPS em produção");
      }
      if (effectiveConfig.jev?.endpoint && !isHttpsUrl(effectiveConfig.jev.endpoint)) {
        add("JEV_ENDPOINT", "precisa usar HTTPS em produção");
      }
    }
  }
  if (["worker", "mcp"].includes(scope) && options.effectiveConfig?.jev?.endpoint && !isHttpsUrl(options.effectiveConfig.jev.endpoint)) {
    add("JEV_ENDPOINT", "precisa usar HTTPS em produção");
  }
  if (problems.length > 0) throw configurationError(problems);
}

function isHttpsUrl(value: string): boolean {
  try { return new URL(value).protocol === "https:"; }
  catch { return false; }
}
