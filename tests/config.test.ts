import { describe, expect, it } from "vitest";
import { assertProductionRequirements, config, parseEnvironmentConfiguration } from "../src/config";
import { validateRuntimeSettingValue } from "../src/application/settings/runtime-settings";

describe("configuração validada pelo esquema", () => {
  it("mantém padrões e a forma pública da configuração", () => {
    const environment = parseEnvironmentConfiguration({});

    expect(Object.keys(config)).toEqual([
      "port", "host", "publicOrigin", "trustProxy", "clientIpHeader", "databaseUrl", "postgresAdminDatabase", "redisUrl", "queueMaxAttempts", "queueBackoffMs", "storageRoot", "maxConcurrentUploadsPerUser", "maxActiveAnalysesPerUser", "cacheTtlDays", "analysisRetentionDays", "catalogPath", "it4PdfPath",
      "maxUploadBytes", "maxPages", "analysisTimeoutMs", "previewDpi", "visionDpi", "vectorLegendMatchEnabled",
      "pythonBinary", "logging", "observability", "aiUsagePricing", "singleUserPassword", "adminPassword", "adminUsername", "adminEmail", "emailAuth",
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
      TRUST_PROXY: "loopback",
      POSTGRES_ADMIN_DATABASE: "postgres",
      QUEUE_MAX_ATTEMPTS: 3,
      QUEUE_BACKOFF_MS: 5_000,
      MAX_CONCURRENT_UPLOADS_PER_USER: 2,
      MAX_ACTIVE_ANALYSES_PER_USER: 5,
      CACHE_TTL_DAYS: 30,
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
    expect(environment.PUBLIC_ORIGIN).toBeUndefined();
    expect(environment.CLIENT_IP_HEADER).toBeUndefined();
    expect(environment.SENTRY_TRACES_SAMPLE_RATE).toBe(0);
    expect(environment.METRICS_WEB_PORT).toBe(9464);
    expect(environment.METRICS_WORKER_PORT).toBe(9465);
    expect(environment.AI_USAGE_PRICING).toBeUndefined();
    expect(environment.ANALYSIS_RETENTION_DAYS).toBeUndefined();
  });

  it("normaliza a origem pública e o cabeçalho de IP e restringe PUBLIC_ORIGIN a uma origem HTTP(S)", () => {
    const environment = parseEnvironmentConfiguration({
      PUBLIC_ORIGIN: "https://app.example.test/",
      TRUST_PROXY: "loopback",
      CLIENT_IP_HEADER: " CF-Connecting-IP "
    });
    expect(environment.PUBLIC_ORIGIN).toBe("https://app.example.test");
    expect(environment.TRUST_PROXY).toBe("loopback");
    expect(environment.CLIENT_IP_HEADER).toBe("cf-connecting-ip");
    expect(() => parseEnvironmentConfiguration({ PUBLIC_ORIGIN: "https://app.example.test/admin" })).toThrow("origem HTTP ou HTTPS sem caminho");
    expect(parseEnvironmentConfiguration({ TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
  });

  it("valida limites de upload, cache e retenção explícita por idade", () => {
    const environment = parseEnvironmentConfiguration({
      MAX_CONCURRENT_UPLOADS_PER_USER: "1",
      MAX_ACTIVE_ANALYSES_PER_USER: "8",
      CACHE_TTL_DAYS: "14",
      ANALYSIS_RETENTION_DAYS: "90"
    });
    expect(environment).toMatchObject({
      MAX_CONCURRENT_UPLOADS_PER_USER: 1,
      MAX_ACTIVE_ANALYSES_PER_USER: 8,
      CACHE_TTL_DAYS: 14,
      ANALYSIS_RETENTION_DAYS: 90
    });
    expect(() => parseEnvironmentConfiguration({ ANALYSIS_RETENTION_DAYS: "0" })).toThrow("ANALYSIS_RETENTION_DAYS");
  });

  it("agrega erros de formato numa mensagem sem revelar valores e informa o formato esperado", () => {
    let message = "";
    try {
      parseEnvironmentConfiguration({
        NODE_ENV: "production",
        PORT: "segredo-de-teste",
        DATABASE_URL: "redis://banco-invalido",
        REDIS_URL: "http://redis-invalido",
        SMTP_SECURE: "talvez"
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("Configuração inválida:");
    for (const key of ["PORT", "DATABASE_URL", "REDIS_URL", "SMTP_SECURE"]) {
      expect(message).toContain(key);
    }
    expect(message).toContain("número inteiro");
    expect(message).toContain("postgres:");
    expect(message).toContain("redis:");
    expect(message).toContain("true, false, 1, 0, yes, no, on ou off");
    expect(message).not.toContain("segredo-de-teste");
    expect(message.split("\n").filter((line) => line.startsWith("- ")).length).toBe(4);
  });

  it("deixa requisitos de produção para o entry point e aceita provedores sem chave durante a leitura do ambiente", () => {
    expect(() => parseEnvironmentConfiguration({
      NODE_ENV: "production",
      JEV_ENABLED: "true",
      VISION_PROVIDER: "gemini"
    })).not.toThrow();
    expect(() => parseEnvironmentConfiguration({ NODE_ENV: "development" })).not.toThrow();
  });

  it("limita tentativas e atraso de fila a valores inteiros seguros", () => {
    expect(parseEnvironmentConfiguration({ QUEUE_MAX_ATTEMPTS: "3", QUEUE_BACKOFF_MS: "5000" })).toMatchObject({
      QUEUE_MAX_ATTEMPTS: 3,
      QUEUE_BACKOFF_MS: 5_000
    });
    expect(() => parseEnvironmentConfiguration({ QUEUE_MAX_ATTEMPTS: "0" })).toThrow("QUEUE_MAX_ATTEMPTS");
  });

  it("converte strings opcionais vazias em undefined e aceita HTTP para mocks locais", () => {
    const environment = parseEnvironmentConfiguration({
      SINGLE_USER_PASSWORD: "",
      ADMIN_PASSWORD: "   ",
      SMTP_PASS: " ",
      AUTH_EMAIL_API_URL: "http://localhost:4010/emails",
      JEV_ENDPOINT: "http://localhost:4020/v2/process"
    });

    expect(environment.SINGLE_USER_PASSWORD).toBeUndefined();
    expect(environment.ADMIN_PASSWORD).toBeUndefined();
    expect(environment.SMTP_PASS).toBeUndefined();
    expect(environment.AUTH_EMAIL_API_URL).toBe("http://localhost:4010/emails");
    expect(environment.JEV_ENDPOINT).toBe("http://localhost:4020/v2/process");
  });

  it("exige banco, Redis e credenciais administrativas só no escopo do servidor", () => {
    const missing = { ...config, databaseUrl: undefined, redisUrl: undefined, adminPassword: undefined, adminEmail: undefined };
    const missingServerConfig = {
      ...missing,
      emailAuth: {
        ...config.emailAuth!, challengeSecret: undefined, apiKey: undefined, from: undefined,
        smtpHost: undefined, smtpPort: undefined, smtpUser: undefined, smtpPass: undefined, smtpFromEmail: undefined
      },
      jev: { ...config.jev!, enabled: true, apiKey: undefined },
      muse: { ...config.muse, enabled: true, apiKey: undefined },
      gemini: { ...config.gemini, apiKey: undefined },
      visionProvider: "gemini" as const
    };
    let serverMessage = "";
    try { assertProductionRequirements("server", missingServerConfig, { nodeEnvironment: "production" }); }
    catch (error) { serverMessage = error instanceof Error ? error.message : String(error); }
    for (const key of ["DATABASE_URL", "REDIS_URL", "ADMIN_PASSWORD", "ADMIN_EMAIL", "AUTH_CHALLENGE_SECRET", "SMTP_HOST", "TYPESAFE_API_KEY", "MUSE_API_KEY", "GEMINI_API_KEY"]) {
      expect(serverMessage).toContain(key);
    }

    let migrateMessage = "";
    try { assertProductionRequirements("migrate", missing, { nodeEnvironment: "production" }); }
    catch (error) { migrateMessage = error instanceof Error ? error.message : String(error); }
    expect(migrateMessage).toContain("DATABASE_URL");
    expect(migrateMessage).not.toContain("REDIS_URL");
    expect(migrateMessage).not.toContain("ADMIN_PASSWORD");
    expect(migrateMessage).not.toContain("SMTP");

    const databaseConfigured = { ...missing, databaseUrl: "postgres://planvision:local@localhost:5432/planvision" };
    expect(() => assertProductionRequirements("recover-superadmin", databaseConfigured, { nodeEnvironment: "production" })).not.toThrow();
    expect(() => assertProductionRequirements("ensure-database", databaseConfigured, { nodeEnvironment: "production" })).not.toThrow();
    expect(() => assertProductionRequirements("worker", databaseConfigured, { nodeEnvironment: "production" })).toThrow("REDIS_URL");
  });

  it("exige HTTPS no servidor de produção após carregar as configurações persistidas", () => {
    const effectiveConfig = {
      ...config,
      jev: { ...config.jev!, enabled: false, endpoint: "http://localhost:4020/v2/process" },
      emailAuth: { ...config.emailAuth!, apiUrl: "http://localhost:4010/emails" }
    };
    const serverConfig = { ...config, publicOrigin: "https://planvision.example.test" };
    expect(() => assertProductionRequirements("server", serverConfig, { nodeEnvironment: "production", effectiveConfig })).toThrow("JEV_ENDPOINT");
    expect(() => assertProductionRequirements("server", serverConfig, { nodeEnvironment: "development", effectiveConfig })).not.toThrow();
  });

  it("exige PUBLIC_ORIGIN HTTPS para o servidor em produção", () => {
    const base = {
      ...config,
      databaseUrl: "postgres://planvision:local@localhost:5432/planvision",
      redisUrl: "redis://localhost:6379",
      adminPassword: "senha-forte-com-mais-de-12",
      adminEmail: "admin@example.test"
    };
    const effectiveConfig = {
      ...base,
      emailAuth: {
        ...base.emailAuth!, challengeSecret: "s".repeat(32),
        smtpHost: "smtp.example.test", smtpPort: 587, smtpFromEmail: "noreply@example.test"
      }
    };

    expect(() => assertProductionRequirements("server", { ...base, publicOrigin: undefined }, { nodeEnvironment: "production", effectiveConfig })).toThrow("PUBLIC_ORIGIN");
    expect(() => assertProductionRequirements("server", { ...base, publicOrigin: "http://planvision.example.test" }, { nodeEnvironment: "production", effectiveConfig })).toThrow("PUBLIC_ORIGIN");
    expect(() => assertProductionRequirements("server", { ...base, publicOrigin: "https://planvision.example.test" }, { nodeEnvironment: "production", effectiveConfig })).not.toThrow();
  });

  it("aceita URLs HTTP em configurações locais e exige HTTPS em produção", () => {
    expect(validateRuntimeSettingValue("JEV_ENDPOINT", "http://localhost:4020/v2/process", "development")).toBe("http://localhost:4020/v2/process");
    expect(validateRuntimeSettingValue("AUTH_EMAIL_API_URL", "http://localhost:4010/emails", "development")).toBe("http://localhost:4010/emails");
    expect(() => validateRuntimeSettingValue("JEV_ENDPOINT", "http://localhost:4020/v2/process", "production")).toThrow("HTTPS em produção");
    expect(() => validateRuntimeSettingValue("AUTH_EMAIL_API_URL", "http://localhost:4010/emails", "production")).toThrow("HTTPS em produção");
  });

  it("valida preços opcionais por provedor e modelo sem exigir preço durante o boot", () => {
    expect(parseEnvironmentConfiguration({}).AI_USAGE_PRICING).toBeUndefined();
    expect(validateRuntimeSettingValue("AI_USAGE_PRICING", JSON.stringify({
      "jev:jev-latest": { inputUsdPerMillion: 0.2, outputUsdPerMillion: 0.8 }
    }))).toContain("jev:jev-latest");
    expect(() => validateRuntimeSettingValue("AI_USAGE_PRICING", "{invalido")).toThrow("JSON válido");
    expect(() => validateRuntimeSettingValue("AI_USAGE_PRICING", JSON.stringify({
      "jev:jev-latest": { inputUsdPerMillion: -1, outputUsdPerMillion: 0.8 }
    }))).toThrow("preços numéricos não negativos");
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

  it("permite o boot de produção com Jev ligado no banco e sem chave", () => {
    const base = {
      ...config,
      databaseUrl: "postgres://planvision:local@localhost:5432/planvision",
      redisUrl: "redis://localhost:6379",
      publicOrigin: "https://planvision.example.test",
      adminPassword: "senha-forte-com-mais-de-12",
      adminEmail: "admin@example.test"
    };
    const activeConfig = {
      ...base,
      emailAuth: {
        ...base.emailAuth!,
        challengeSecret: "s".repeat(32),
        smtpHost: "smtp.example.test",
        smtpPort: 587,
        smtpFromEmail: "noreply@example.test"
      },
      jev: { ...base.jev!, enabled: true, apiKey: undefined },
    };
    expect(() => assertProductionRequirements("server", base, { nodeEnvironment: "production", effectiveConfig: activeConfig })).not.toThrow();
  });
});
