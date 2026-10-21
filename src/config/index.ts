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
  (value) => value === "change-me" ? undefined : value,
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
    (value) => value === undefined || value === "" ? defaultValue : value,
    z.coerce.number({ error: "precisa ser um número" })
      .refine(Number.isFinite, { error: "precisa ser um número finito" })
      .refine((value) => value >= minimum, { error: `precisa ser no mínimo ${minimum}` })
      .transform(Math.floor)
      .refine((value) => value >= minimum, { error: `precisa ser no mínimo ${minimum}` })
      .refine((value) => value <= maximum, { error: `precisa ser no máximo ${maximum}` })
  );
}

function optionalInteger(minimum = 1, maximum = Number.MAX_SAFE_INTEGER): z.ZodType<number | undefined> {
  return z.preprocess(
    emptyToUndefined,
    z.coerce.number({ error: "precisa ser um número" })
      .refine(Number.isFinite, { error: "precisa ser um número finito" })
      .refine((value) => value >= minimum, { error: `precisa ser no mínimo ${minimum}` })
      .transform(Math.floor)
      .refine((value) => value >= minimum, { error: `precisa ser no mínimo ${minimum}` })
      .refine((value) => value <= maximum, { error: `precisa ser no máximo ${maximum}` })
      .optional()
  );
}

function decimal(defaultValue: number, minimum: number, maximum: number): z.ZodType<number> {
  return z.preprocess(
    (value) => value === undefined || value === "" ? defaultValue : value,
    z.coerce.number({ error: "precisa ser um número" })
      .refine(Number.isFinite, { error: "precisa ser um número finito" })
      .refine((value) => value >= minimum, { error: `precisa ser no mínimo ${minimum}` })
      .refine((value) => value <= maximum, { error: `precisa ser no máximo ${maximum}` })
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
  }, z.boolean({ error: "precisa ser booleano (true/false)" }));
}

function url(defaultValue?: string, protocols: string[] = ["http:", "https:"]): z.ZodType<string | undefined> {
  return z.preprocess(
    (value) => typeof value === "string" ? value.trim() || defaultValue : value === undefined ? defaultValue : value,
    z.string().optional().refine((value) => {
      if (value === undefined) return true;
      try { return protocols.includes(new URL(value).protocol); }
      catch { return false; }
    }, { error: `precisa ser uma URL válida (${protocols.join(" ou ")})` })
  );
}

const serverEnvironment = {
  PORT: integer(3000, 1, 65_535),
  HOST: text("127.0.0.1"),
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

const databaseEnvironment = {
  DATABASE_URL: url(undefined, ["postgres:", "postgresql:"]),
  POSTGRES_ADMIN_DATABASE: text("postgres")
};

const redisEnvironment = {
  REDIS_URL: url(undefined, ["redis:", "rediss:"])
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
  AUTH_EMAIL_API_URL: url("https://api.resend.com/emails", ["https:"]),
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
  JEV_ENDPOINT: url("https://api.typesafe.ai/v1/systemone", ["https:"]),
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
  ...databaseEnvironment,
  ...redisEnvironment,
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

function productionEnvironmentProblems(environment: NodeJS.ProcessEnv): ConfigurationProblem[] {
  if (environment.NODE_ENV?.trim() !== "production") return [];

  const problems: ConfigurationProblem[] = [];
  const value = (key: string): string => environment[key]?.trim() || "";
  const databaseConfigured = Boolean(value("DATABASE_URL"));
  const enabled = (key: string, fallback: boolean): boolean => {
    const raw = environment[key];
    if (raw === undefined) return fallback;
    return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
  };
  const museKey = value("MUSE_API_KEY");
  const configuredMuseKey = Boolean(museKey && !museKey.toLowerCase().startsWith("cole-sua-chave"));

  if (!databaseConfigured) problems.push({ key: "DATABASE_URL", reason: "é obrigatório em produção" });
  if (!value("REDIS_URL")) problems.push({ key: "REDIS_URL", reason: "é obrigatório em produção para a fila de análises" });
  if (!value("ADMIN_PASSWORD") || value("ADMIN_PASSWORD") === "change-me") {
    problems.push({ key: "ADMIN_PASSWORD", reason: "é obrigatório em produção" });
  } else if (value("ADMIN_PASSWORD").length < 12) {
    problems.push({ key: "ADMIN_PASSWORD", reason: "precisa ter pelo menos 12 caracteres" });
  }
  if (!value("ADMIN_EMAIL")) problems.push({ key: "ADMIN_EMAIL", reason: "é obrigatório em produção" });

  // Configurações persistidas podem fornecer os segredos após a conexão ao banco.
  if (!databaseConfigured) {
    if (Buffer.byteLength(value("AUTH_CHALLENGE_SECRET"), "utf8") < 32) {
      problems.push({ key: "AUTH_CHALLENGE_SECRET", reason: "configure um segredo aleatório com pelo menos 32 bytes" });
    }
    const smtp = Boolean(value("SMTP_HOST") && value("SMTP_PORT") && value("SMTP_FROM_EMAIL") && (Boolean(value("SMTP_USER")) === Boolean(value("SMTP_PASS"))));
    const emailApi = Boolean(value("AUTH_EMAIL_API_KEY") && value("AUTH_EMAIL_FROM"));
    if (!smtp && !emailApi) {
      problems.push({ key: "SMTP_HOST/SMTP_PORT/SMTP_FROM_EMAIL ou AUTH_EMAIL_API_KEY/AUTH_EMAIL_FROM", reason: "configure um transporte completo para os códigos de acesso" });
    }
    if (enabled("JEV_ENABLED", false) && !value("TYPESAFE_API_KEY")) {
      problems.push({ key: "TYPESAFE_API_KEY", reason: "é necessária quando Jev está ativado" });
    }
    const provider = (value("VISION_PROVIDER") || "muse").toLowerCase();
    if (enabled("MUSE_ENABLED", false) && !configuredMuseKey) {
      problems.push({ key: "MUSE_API_KEY", reason: "é necessária quando Muse está ativado" });
    }
    if (provider === "gemini" && !value("GEMINI_API_KEY")) {
      problems.push({ key: "GEMINI_API_KEY", reason: "é necessária quando Gemini é o provedor visual selecionado" });
    }
  }
  return problems;
}

function parseConfigurationEnvironment(environment: NodeJS.ProcessEnv): { values: ConfigurationEnvironment; configuredKeys: Set<string> } {
  const parsed = configurationEnvironmentSchema.safeParse(environment);
  const problems: ConfigurationProblem[] = parsed.success
    ? []
    : parsed.error.issues.map((issue) => ({ key: issue.path.map(String).join(".") || "configuração", reason: issue.message }));
  problems.push(...productionEnvironmentProblems(environment));
  if (problems.length > 0) throw configurationError(problems);
  if (!parsed.success) throw configurationError([{ key: "configuração", reason: "não pôde ser validada" }]);
  return {
    values: parsed.data,
    configuredKeys: new Set(Object.keys(configurationEnvironmentSchema.shape).filter((key) => environment[key] !== undefined))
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
    level: "SILLY" | "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";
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
  port: environment.PORT,
  host: environment.HOST,
  databaseUrl: environment.DATABASE_URL,
  postgresAdminDatabase: environment.POSTGRES_ADMIN_DATABASE,
  redisUrl: environment.REDIS_URL,
  storageRoot: environment.STORAGE_ROOT,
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
