import { describe, expect, it } from "vitest";
import { assertRuntimeIdentityRequirements } from "../src/runtime/runtime-requirements";

describe("requisitos de identidade do runtime", () => {
  it("preserva o modo local fora de produção", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false
    })).not.toThrow();
  });

  it("exige banco persistente e administrador inicial em produção", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: false,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 16
    })).toThrow("DATABASE_URL");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: true,
      bootstrapAdminConfigured: false
    })).toThrow("ADMIN_PASSWORD");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "production",
      databaseConfigured: true,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 16,
      bootstrapAdminEmailConfigured: true,
      emailChallengeSecretConfigured: true,
      emailDeliveryConfigured: true
    })).not.toThrow();
  });

  it("rejeita uma senha de bootstrap fraca e memória exposta sem autenticação", () => {
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: true,
      bootstrapAdminConfigured: true,
      bootstrapAdminPasswordLength: 8
    })).toThrow("pelo menos 12 caracteres");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false,
      host: "0.0.0.0"
    })).toThrow("modo em memória sem autenticação");
    expect(() => assertRuntimeIdentityRequirements({
      nodeEnvironment: "development",
      databaseConfigured: false,
      bootstrapAdminConfigured: false,
      host: "127.0.0.1"
    })).not.toThrow();
  });
});
