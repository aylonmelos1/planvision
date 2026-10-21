import { describe, expect, it } from "vitest";
import { config, parseEnvironmentConfiguration } from "../src/config";

describe("configuração validada pelo esquema", () => {
  it("mantém padrões e a forma pública da configuração", () => {
    const environment = parseEnvironmentConfiguration({});

    expect(Object.keys(config)).toEqual([
      "port", "host", "databaseUrl", "postgresAdminDatabase", "redisUrl", "storageRoot", "catalogPath", "it4PdfPath",
      "maxUploadBytes", "maxPages", "analysisTimeoutMs", "previewDpi", "visionDpi", "vectorLegendMatchEnabled",
      "pythonBinary", "logging", "singleUserPassword", "adminPassword", "adminUsername", "adminEmail", "emailAuth",
      "settingsEncryptionKey", "visionProvider", "muse", "gemini", "jev", "runEmbeddedWorker"
    ]);
    expect(Object.keys(config.logging || {})).toEqual(["format", "level"]);
    expect(Object.keys(config.emailAuth || {})).toEqual([
      "challengeSecret", "apiUrl", "apiKey", "from", "smtpHost", "smtpPort", "smtpSecure", "smtpUser", "smtpPass", "smtpFromEmail", "smtpFromName"
    ]);
    expect(Object.keys(config.muse)).toEqual(["enabled", "baseUrl", "apiKey", "model", "layoutRetries", "cacheDir"]);
    expect(Object.keys(config.gemini)).toEqual(["apiKey", "model", "layoutRetries", "cacheDir"]);
    expect(Object.keys(config.jev || {})).toEqual([
      "enabled", "imagesEnabled", "apiKey", "endpoint", "model", "batchSize", "useHumanReviewedExamples",
      "autoAcceptMinConfidence", "autoAcceptMinProbability", "timeoutMs"
    ]);

    expect(environment).toMatchObject({
      PORT: 3000,
      HOST: "127.0.0.1",
      POSTGRES_ADMIN_DATABASE: "postgres",
      MAX_UPLOAD_BYTES: 200 * 1024 * 1024,
      MAX_PAGES: 100,
      ANALYSIS_TIMEOUT_MS: 900_000,
      PREVIEW_DPI: 108,
      VISION_DPI: 180,
      LOG_FORMAT: "json",
      LOG_LEVEL: "INFO",
      VISION_PROVIDER: "muse",
      MUSE_ENABLED: false,
      MUSE_MODEL: "muse-spark-1.3",
      GEMINI_MODEL: "gemini-3.8-flash",
      JEV_ENABLED: false,
      JEV_MODEL: "jev-latest",
      JEV_BATCH_SIZE: 16,
      RUN_EMBEDDED_WORKER: true
    });
    expect(environment.DATABASE_URL).toBeUndefined();
    expect(environment.REDIS_URL).toBeUndefined();
  });

  it("agrega problemas de produção numa mensagem sem revelar valores", () => {
    let message = "";
    try {
      parseEnvironmentConfiguration({
        NODE_ENV: "production",
        PORT: "segredo-de-teste",
        VISION_PROVIDER: "gemini",
        JEV_ENABLED: "true"
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("Configuração inválida:");
    for (const key of ["PORT", "DATABASE_URL", "REDIS_URL", "ADMIN_PASSWORD", "ADMIN_EMAIL", "AUTH_CHALLENGE_SECRET", "SMTP_HOST", "TYPESAFE_API_KEY", "GEMINI_API_KEY"]) {
      expect(message).toContain(key);
    }
    expect(message).not.toContain("segredo-de-teste");
    expect(message.split("\n").filter((line) => line.startsWith("- ")).length).toBeGreaterThan(5);
  });

  it("exige Redis em produção e preserva configuração local sem banco", () => {
    const production = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://planvision:local@localhost:5432/planvision",
      ADMIN_PASSWORD: "senha-forte-com-mais-de-12",
      ADMIN_EMAIL: "admin@example.test",
      AUTH_CHALLENGE_SECRET: "a".repeat(32),
      SMTP_HOST: "smtp.example.test",
      SMTP_PORT: "587",
      SMTP_FROM_EMAIL: "planvision@example.test"
    };

    expect(() => parseEnvironmentConfiguration(production)).toThrow("REDIS_URL");
    expect(() => parseEnvironmentConfiguration({ ...production, REDIS_URL: "redis://localhost:6379" })).not.toThrow();
    expect(() => parseEnvironmentConfiguration({ NODE_ENV: "development" })).not.toThrow();
  });

  it("valida a chave mestra sem repetir seu valor no erro", () => {
    let message = "";
    try {
      parseEnvironmentConfiguration({ SETTINGS_ENCRYPTION_KEY: "valor-secreto-invalido" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("SETTINGS_ENCRYPTION_KEY");
    expect(message).not.toContain("valor-secreto-invalido");
  });

  it("adianta a ausência de chave do provedor quando não há banco para fornecer configuração", () => {
    const common = {
      NODE_ENV: "production",
      REDIS_URL: "redis://localhost:6379",
      ADMIN_PASSWORD: "senha-forte-com-mais-de-12",
      ADMIN_EMAIL: "admin@example.test",
      AUTH_CHALLENGE_SECRET: "a".repeat(32),
      SMTP_HOST: "smtp.example.test",
      SMTP_PORT: "587",
      SMTP_FROM_EMAIL: "planvision@example.test"
    };

    expect(() => parseEnvironmentConfiguration({ ...common, JEV_ENABLED: "true" })).toThrow("TYPESAFE_API_KEY");
    expect(() => parseEnvironmentConfiguration({ ...common, MUSE_ENABLED: "true" })).toThrow("MUSE_API_KEY");
    expect(() => parseEnvironmentConfiguration({ ...common, VISION_PROVIDER: "gemini" })).toThrow("GEMINI_API_KEY");
    expect(() => parseEnvironmentConfiguration({ ...common, MUSE_ENABLED: "true", VISION_PROVIDER: "gemini" })).toThrow("MUSE_API_KEY");
  });
});
