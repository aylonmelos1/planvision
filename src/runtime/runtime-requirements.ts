export type RuntimeIdentityRequirements = {
  nodeEnvironment?: string;
  databaseConfigured: boolean;
  bootstrapAdminConfigured: boolean;
  bootstrapAdminPasswordLength?: number;
  host?: string;
  singleUserPasswordConfigured?: boolean;
  emailChallengeSecretConfigured?: boolean;
  emailDeliveryConfigured?: boolean;
  bootstrapAdminEmailConfigured?: boolean;
  /** True only after environment and persisted settings have been merged. */
  effectiveEmailConfigurationResolved: boolean;
};

/** Prevent weak bootstrap credentials and externally exposed, unauthenticated memory mode. */
export function assertRuntimeIdentityRequirements(requirements: RuntimeIdentityRequirements): void {
  if (requirements.bootstrapAdminConfigured && (requirements.bootstrapAdminPasswordLength || 0) < 12) {
    throw new Error("ADMIN_PASSWORD precisa ter pelo menos 12 caracteres antes de criar o administrador inicial.");
  }
  const host = requirements.host || "127.0.0.1";
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback && !requirements.databaseConfigured && !requirements.singleUserPasswordConfigured) {
    throw new Error("Não exponha o modo em memória sem autenticação; configure DATABASE_URL e usuários ou SINGLE_USER_PASSWORD.");
  }
  if (requirements.nodeEnvironment !== "production") return;
  if (!requirements.databaseConfigured) {
    throw new Error("Em produção, configure DATABASE_URL para habilitar identidade, histórico e sessões persistentes.");
  }
  if (!requirements.bootstrapAdminConfigured) {
    throw new Error("Em produção, configure ADMIN_PASSWORD para criar o administrador inicial.");
  }
  if (!requirements.bootstrapAdminEmailConfigured) {
    throw new Error("Em produção, configure ADMIN_EMAIL para identificar o superadministrador inicial.");
  }
  if (requirements.effectiveEmailConfigurationResolved) {
    if (!requirements.emailChallengeSecretConfigured) {
      throw new Error("Em produção, configure AUTH_CHALLENGE_SECRET com pelo menos 32 bytes aleatórios.");
    }
    if (!requirements.emailDeliveryConfigured) {
      throw new Error("Em produção, configure o SMTP (SMTP_HOST, SMTP_PORT e SMTP_FROM_EMAIL) ou a API de e-mail para envio de códigos.");
    }
  }
}
