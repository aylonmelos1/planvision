import { describe, expect, it } from "vitest";
import { assertRuntimeIdentityRequirements } from "../src/runtime/runtime-requirements";

describe("requisitos de identidade do runtime", () => {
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
});
