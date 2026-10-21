import { describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import { assertRuntimeIdentityRequirements, assertRuntimeProviderRequirements, warnOnBroadClientIpProxyTrust } from "../src/runtime/runtime-requirements";
import { loadRuntimeConfig } from "../src/application/settings/runtime-settings";
import { AnalysisRepository, RuntimeSettingRecord } from "../src/domain/types";
import { encryptSettingSecret } from "../src/infrastructure/settings-crypto";

describe("requisitos de identidade do runtime", () => {
  it("avisa quando CLIENT_IP_HEADER é confiado por um proxy que não está restrito a loopback", () => {
    const logger = { warn: vi.fn() };
    warnOnBroadClientIpProxyTrust({ clientIpHeader: "cf-connecting-ip", trustProxy: true }, logger);
    expect(logger.warn).toHaveBeenCalledWith("client_ip_header_proxy_trust_broad", expect.objectContaining({
      trustProxySetting: true,
      warning: expect.stringContaining("falsificar")
    }));

    const restrictedLogger = { warn: vi.fn() };
    for (const trustProxy of ["loopback", "127.0.0.0/8", "::1/128", false, 0] as const) {
      warnOnBroadClientIpProxyTrust({ clientIpHeader: "cf-connecting-ip", trustProxy }, restrictedLogger);
    }
    warnOnBroadClientIpProxyTrust({ trustProxy: true }, restrictedLogger);
    expect(restrictedLogger.warn).not.toHaveBeenCalled();
  });

  it("preserva o modo local fora de produção", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false,
      effectiveEmailConfigurationResolved: true
    })).not.toThrow();
  });

  it("exige banco persistente e administrador inicial em produção", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: false,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 16,
      effectiveEmailConfigurationResolved: true
    })).toThrow("DATABASE_URL");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: true,
      bootstrapAdminConfigured: false,
      effectiveEmailConfigurationResolved: false
    })).toThrow("ADMIN_PASSWORD");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: true,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 16,
      bootstrapAdminEmailConfigured: true,
      emailChallengeSecretConfigured: true,
      emailDeliveryConfigured: true,
      effectiveEmailConfigurationResolved: true
    })).not.toThrow();
  });

  it("defers email checks while database-backed settings are not loaded, then validates the merged configuration", () => {
    const persistedIdentity = {
      nodeEnvironment: "production",
      databaseConfigured: true,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 16,
      bootstrapAdminEmailConfigured: true
    } as const;

    expect(() => assertRuntimeIdentityRequirements({
      ...persistedIdentity,
      effectiveEmailConfigurationResolved: false
    })).not.toThrow();

    expect(() => assertRuntimeIdentityRequirements({
      ...persistedIdentity,
      effectiveEmailConfigurationResolved: true,
      emailChallengeSecretConfigured: false,
      emailDeliveryConfigured: false
    })).toThrow("AUTH_CHALLENGE_SECRET");

    expect(() => assertRuntimeIdentityRequirements({
      ...persistedIdentity,
      effectiveEmailConfigurationResolved: true,
      emailChallengeSecretConfigured: true,
      emailDeliveryConfigured: false
    })).toThrow("SMTP");
  });

  it("rejeita uma senha de bootstrap fraca e memória exposta sem autenticação", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: true,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 8,
      effectiveEmailConfigurationResolved: true
    })).toThrow("pelo menos 12 caracteres");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false,
      host: "0.0.0.0",
      effectiveEmailConfigurationResolved: true
    })).toThrow("modo em memória sem autenticação");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false,
      host: "127.0.0.1",
      effectiveEmailConfigurationResolved: true
    })).not.toThrow();
  });

  it("lista requisitos de identidade ausentes em uma única mensagem", () => {
    let message = "";
    try {
      assertRuntimeIdentityRequirements({
        nodeEnvironment: "production",
        databaseConfigured: false,
        bootstrapAdminConfigured: false,
        effectiveEmailConfigurationResolved: true,
        emailChallengeSecretConfigured: false,
        emailDeliveryConfigured: false
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("ADMIN_PASSWORD");
    expect(message).toContain("ADMIN_EMAIL");
    expect(message).toContain("AUTH_CHALLENGE_SECRET");
    expect(message).toContain("SMTP_HOST");
    expect(message.split("\n").filter((line) => line.startsWith("- ")).length).toBe(5);
  });

  it("valida as chaves dos provedores depois de mesclar configurações persistidas", async () => {
    const missingKeys = {
      ...config,
      jev: { ...config.jev!, enabled: true, apiKey: undefined },
      gemini: { ...config.gemini, apiKey: undefined },
      visionProvider: "gemini" as const
    };

    expect(() => assertRuntimeProviderRequirements(missingKeys)).toThrow("TYPESAFE_API_KEY");
    expect(() => assertRuntimeProviderRequirements(missingKeys)).toThrow("GEMINI_API_KEY");
    const missingMuse = {
      ...missingKeys,
      muse: { ...config.muse, enabled: true, apiKey: undefined },
      visionProvider: "muse" as const
    };
    expect(() => assertRuntimeProviderRequirements(missingMuse)).toThrow("MUSE_API_KEY");

    const encryptionKey = Buffer.alloc(32, 7).toString("base64");
    const persistedSettings: RuntimeSettingRecord[] = ["TYPESAFE_API_KEY", "MUSE_API_KEY"].map((key) => ({
      key,
      encryptedSecret: encryptSettingSecret(key, `${key}-database`, encryptionKey),
      secretCleared: false,
      updatedAt: new Date().toISOString()
    }));
    const repository = { listRuntimeSettings: async () => persistedSettings } as unknown as AnalysisRepository;
    const effective = await loadRuntimeConfig({
      ...config,
      settingsEncryptionKey: encryptionKey,
      jev: { ...config.jev!, enabled: true, apiKey: undefined },
      muse: { ...config.muse, enabled: true, apiKey: undefined },
      visionProvider: "muse"
    }, repository, encryptionKey);
    expect(() => assertRuntimeProviderRequirements(effective)).not.toThrow();
  });
});
