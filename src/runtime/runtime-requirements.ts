import { AppConfig, formatConfigurationProblems } from "../config";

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

type ClientIpProxyTrust = Pick<AppConfig, "clientIpHeader" | "trustProxy">;
type RuntimeWarningLogger = { warn: (...args: unknown[]) => void };

/** Warn when a client-supplied IP header is trusted through a proxy range wider than loopback. */
export function warnOnBroadClientIpProxyTrust(proxyConfig: ClientIpProxyTrust, logger: RuntimeWarningLogger): void {
  const { clientIpHeader, trustProxy } = proxyConfig;
  if (!clientIpHeader || isLoopbackRestrictedTrustProxy(trustProxy)) return;
  logger.warn("client_ip_header_proxy_trust_broad", {
    trustProxySetting: trustProxy,
    warning: "CLIENT_IP_HEADER confia no cabeçalho de IP dos proxies permitidos por TRUST_PROXY. Se conexões externas alcançarem o servidor, clientes poderão falsificar esse valor e contornar limites por IP."
  });
}

function isLoopbackRestrictedTrustProxy(value: AppConfig["trustProxy"]): boolean {
  if (value === false || value === 0) return true;
  if (typeof value !== "string") return false;
  const loopbackEntries = new Set(["loopback", "127.0.0.1", "127.0.0.1/32", "127.0.0.0/8", "::1", "::1/128"]);
  return value.split(",").every((entry) => loopbackEntries.has(entry.trim().toLowerCase()));
}

/** Prevent weak bootstrap credentials and externally exposed, unauthenticated memory mode. */
export function assertRuntimeIdentityRequirements(requirements: RuntimeIdentityRequirements): void {
  const problems: { key: string; reason: string }[] = [];
  if (requirements.bootstrapAdminConfigured && (requirements.bootstrapAdminPasswordLength || 0) < 12) {
    problems.push({ key: "ADMIN_PASSWORD", reason: "precisa ter pelo menos 12 caracteres antes de criar o administrador inicial" });
  }
  const host = requirements.host || "127.0.0.1";
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback && !requirements.databaseConfigured && !requirements.singleUserPasswordConfigured) {
    problems.push({ key: "DATABASE_URL/SINGLE_USER_PASSWORD", reason: "não exponha o modo em memória sem autenticação; configure banco e usuários ou senha única" });
  }
  if (requirements.nodeEnvironment === "production") {
    if (!requirements.databaseConfigured) {
      problems.push({ key: "DATABASE_URL", reason: "é obrigatório em produção para identidade, histórico e sessões persistentes" });
    }
    if (!requirements.bootstrapAdminConfigured) {
      problems.push({ key: "ADMIN_PASSWORD", reason: "é obrigatório em produção para criar o administrador inicial" });
    }
    if (!requirements.bootstrapAdminEmailConfigured) {
      problems.push({ key: "ADMIN_EMAIL", reason: "é obrigatório em produção para identificar o superadministrador inicial" });
    }
  }
  if (requirements.nodeEnvironment === "production" && requirements.effectiveEmailConfigurationResolved) {
    if (!requirements.emailChallengeSecretConfigured) {
      problems.push({ key: "AUTH_CHALLENGE_SECRET", reason: "configure um segredo aleatório com pelo menos 32 bytes" });
    }
    if (!requirements.emailDeliveryConfigured) {
      problems.push({ key: "SMTP_HOST/SMTP_PORT/SMTP_FROM_EMAIL ou AUTH_EMAIL_API_KEY/AUTH_EMAIL_FROM", reason: "configure um transporte completo para os códigos de acesso" });
    }
  }
  if (problems.length > 0) throw new Error(formatConfigurationProblems(problems));
}

/** Validate credentials after environment and database-backed settings are merged. */
export function assertRuntimeProviderRequirements(runtimeConfig: AppConfig): void {
  const problems: { key: string; reason: string }[] = [];
  if (runtimeConfig.jev?.enabled && !runtimeConfig.jev.apiKey) {
    problems.push({ key: "TYPESAFE_API_KEY", reason: "é necessária quando Jev está ativado; configure-a no ambiente ou nas configurações salvas" });
  }
  if (runtimeConfig.muse.enabled && !runtimeConfig.muse.apiKey) {
    problems.push({ key: "MUSE_API_KEY", reason: "é necessária quando Muse está ativado; configure-a no ambiente ou nas configurações salvas" });
  }
  if (runtimeConfig.visionProvider === "gemini" && !runtimeConfig.gemini.apiKey) {
    problems.push({ key: "GEMINI_API_KEY", reason: "é necessária quando Gemini é o provedor visual selecionado; configure-a no ambiente ou nas configurações salvas" });
  }
  if (problems.length > 0) throw new Error(formatConfigurationProblems(problems));
}
