import { PlanvisionError } from "../../domain/errors";
import { AnalysisRepository, RuntimeSettingRecord } from "../../domain/types";
import { AppConfig, environmentSettingConfigured, runtimeEnvironment } from "../../config/index";
import { decryptSettingSecret } from "../../infrastructure/settings-crypto";

export type RuntimeSettingKind = "boolean" | "text" | "secret" | "select" | "integer" | "range";
export type RuntimeSettingDefinition = {
  key: string; envName: string; group: "analysis" | "jev" | "muse" | "gemini" | "auth"; label: string; description: string;
  kind: RuntimeSettingKind; min?: number; max?: number; step?: number; options?: string[]; allowCustom?: boolean;
};

export const runtimeSettingDefinitions: RuntimeSettingDefinition[] = [
  { key: "AI_USAGE_PRICING", envName: "AI_USAGE_PRICING", group: "analysis", label: "Preços de IA (USD por milhão de tokens)", description: "JSON opcional por chave provedor:model, com inputUsdPerMillion e outputUsdPerMillion. Sem tabela válida, o custo fica como não configurado.", kind: "text" },
  { key: "ANALYSIS_TIMEOUT_MS", envName: "ANALYSIS_TIMEOUT_MS", group: "analysis", label: "Tempo limite da análise (ms)", description: "Tempo máximo de processamento de uma planta.", kind: "integer", min: 60_000, max: 1_800_000, step: 30_000 },
  { key: "MAX_PAGES", envName: "MAX_PAGES", group: "analysis", label: "Máximo de páginas do PDF", description: "Limite de páginas processadas por documento.", kind: "integer", min: 1, max: 300, step: 1 },
  { key: "MAX_UPLOAD_BYTES", envName: "MAX_UPLOAD_BYTES", group: "analysis", label: "Tamanho máximo do PDF (bytes)", description: "Limite do arquivo enviado para análise.", kind: "integer", min: 1_048_576, max: 1_073_741_824, step: 1_048_576 },
  { key: "PREVIEW_DPI", envName: "PREVIEW_DPI", group: "analysis", label: "DPI da prévia", description: "Resolução usada para exibir a planta na conferência.", kind: "integer", min: 72, max: 300, step: 12 },
  { key: "VISION_DPI", envName: "VISION_DPI", group: "analysis", label: "DPI da análise", description: "Resolução usada nas etapas locais de visão e OCR.", kind: "integer", min: 72, max: 600, step: 12 },
  { key: "VECTOR_LEGEND_MATCH_ENABLED", envName: "VECTOR_LEGEND_MATCH_ENABLED", group: "analysis", label: "Casar símbolos vetoriais com a legenda", description: "Recurso experimental e determinístico para PDFs de CAD: compara a geometria vetorial da planta com cada símbolo da legenda da própria prancha, e o Jev classifica cada linha da legenda uma única vez. Começa desativado.", kind: "boolean" },
  { key: "VISION_PROVIDER", envName: "VISION_PROVIDER", group: "analysis", label: "Provedor para análise visual", description: "Seleciona qual modelo multimodal descreve e classifica imagens. Jev continua sendo o decisor principal quando está ativo.", kind: "select", options: ["muse", "gemini"] },
  { key: "JEV_ENABLED", envName: "JEV_ENABLED", group: "jev", label: "Usar Jev nas análises", description: "Ativa o Jev como classificador principal.", kind: "boolean" },
  { key: "JEV_IMAGES_ENABLED", envName: "JEV_IMAGES_ENABLED", group: "jev", label: "Enviar imagens dos candidatos ao Jev", description: "Inclui recortes, detalhes ampliados e referências visuais da legenda da prancha. Recurso experimental; requer Jev 1.13 ou posterior e começa desativado.", kind: "boolean" },
  { key: "TYPESAFE_API_KEY", envName: "TYPESAFE_API_KEY", group: "jev", label: "Chave da API Jev", description: "Criptografada no banco; nunca volta visível pela API.", kind: "secret" },
  { key: "JEV_MODEL", envName: "JEV_MODEL", group: "jev", label: "Modelo Jev", description: "Identificador do modelo usado nas decisões. jev-latest é um alias móvel que acompanha a versão mais recente do Jev e pode mudar ao longo do tempo.", kind: "select", options: ["jev-latest"], allowCustom: true },
  { key: "JEV_ENDPOINT", envName: "JEV_ENDPOINT", group: "jev", label: "Endpoint Jev", description: "URL do serviço Jev; em produção precisa usar HTTPS.", kind: "text" },
  { key: "JEV_BATCH_SIZE", envName: "JEV_BATCH_SIZE", group: "jev", label: "Candidatos por lote", description: "Quantidade máxima enviada por lote.", kind: "integer", min: 1, max: 64, step: 1 },
  { key: "JEV_USE_REVIEWED_EXAMPLES", envName: "JEV_USE_REVIEWED_EXAMPLES", group: "jev", label: "Usar exemplos revisados por pessoas", description: "Inclui exemplos textuais confirmados em análises anteriores.", kind: "boolean" },
  { key: "JEV_AUTO_ACCEPT_MIN_CONFIDENCE", envName: "JEV_AUTO_ACCEPT_MIN_CONFIDENCE", group: "jev", label: "Confiança mínima para aprovação automática", description: "Limiar da confiança da decisão, de 0 a 1.", kind: "range", min: 0, max: 1, step: 0.01 },
  { key: "JEV_AUTO_ACCEPT_MIN_PROBABILITY", envName: "JEV_AUTO_ACCEPT_MIN_PROBABILITY", group: "jev", label: "Probabilidade mínima da classe", description: "Limiar da classe escolhida, de 0 a 1.", kind: "range", min: 0, max: 1, step: 0.01 },
  { key: "JEV_TIMEOUT_MS", envName: "JEV_TIMEOUT_MS", group: "jev", label: "Tempo limite Jev (ms)", description: "Tempo máximo de espera por chamada.", kind: "integer", min: 1_000, max: 600_000, step: 1_000 },
  { key: "MUSE_ENABLED", envName: "MUSE_ENABLED", group: "muse", label: "Usar Muse para leitura visual", description: "Ativa a leitura de imagens e recortes pelo Muse.", kind: "boolean" },
  { key: "MUSE_API_KEY", envName: "MUSE_API_KEY", group: "muse", label: "Chave da API Muse", description: "Criptografada no banco; nunca volta visível pela API.", kind: "secret" },
  { key: "MUSE_MODEL", envName: "MUSE_MODEL", group: "muse", label: "Modelo Muse", description: "Identificador do modelo de leitura visual.", kind: "select", options: ["muse-spark-1.3"], allowCustom: true },
  { key: "MUSE_BASE_URL", envName: "MUSE_BASE_URL", group: "muse", label: "URL base Muse", description: "URL HTTP ou HTTPS da API visual.", kind: "text" },
  { key: "MUSE_LAYOUT_RETRIES", envName: "MUSE_LAYOUT_RETRIES", group: "muse", label: "Novas tentativas para delimitar a prancha", description: "Reavalia a página quando a primeira leitura não encontra uma área de planta confiável. Cada tentativa acrescenta uma chamada ao Muse.", kind: "integer", min: 0, max: 3, step: 1 },
  { key: "GEMINI_API_KEY", envName: "GEMINI_API_KEY", group: "gemini", label: "Chave da API Gemini", description: "Criptografada no banco; nunca volta visível pela API.", kind: "secret" },
  { key: "GEMINI_MODEL", envName: "GEMINI_MODEL", group: "gemini", label: "Modelo Gemini", description: "Modelo Flash usado para análise visual multimodal.", kind: "select", options: ["gemini-3.8-flash"], allowCustom: true },
  { key: "GEMINI_LAYOUT_RETRIES", envName: "GEMINI_LAYOUT_RETRIES", group: "gemini", label: "Novas tentativas para delimitar a prancha", description: "Reavalia a página quando a primeira leitura não encontra uma área de planta confiável. Cada tentativa acrescenta uma chamada ao Gemini.", kind: "integer", min: 0, max: 3, step: 1 },
  { key: "AUTH_CHALLENGE_SECRET", envName: "AUTH_CHALLENGE_SECRET", group: "auth", label: "Segredo de autenticação", description: "Criptografado no banco; protege códigos de cadastro, recuperação de senha, alteração de e-mail e limites de tentativas.", kind: "secret" },
  { key: "AUTH_EMAIL_API_URL", envName: "AUTH_EMAIL_API_URL", group: "auth", label: "Endpoint de envio de e-mail", description: "API compatível com o formato de envio Resend. Novos códigos usam este endpoint.", kind: "text" },
  { key: "AUTH_EMAIL_API_KEY", envName: "AUTH_EMAIL_API_KEY", group: "auth", label: "Chave da API de e-mail", description: "Criptografada no banco; nunca volta visível pela API.", kind: "secret" },
  { key: "AUTH_EMAIL_FROM", envName: "AUTH_EMAIL_FROM", group: "auth", label: "Remetente da API de e-mail", description: "Endereço verificado pelo provedor HTTP de e-mail.", kind: "text" },
  { key: "SMTP_HOST", envName: "SMTP_HOST", group: "auth", label: "Servidor SMTP", description: "Host do servidor de envio de códigos por e-mail.", kind: "text" },
  { key: "SMTP_PORT", envName: "SMTP_PORT", group: "auth", label: "Porta SMTP", description: "Porta de conexão do servidor SMTP.", kind: "integer", min: 1, max: 65_535, step: 1 },
  { key: "SMTP_SECURE", envName: "SMTP_SECURE", group: "auth", label: "Conexão SMTP TLS direta", description: "Ative para TLS implícito, normalmente usado na porta 465. Em outras portas o transporte tenta STARTTLS.", kind: "boolean" },
  { key: "SMTP_USER", envName: "SMTP_USER", group: "auth", label: "Usuário SMTP", description: "Conta usada para autenticar no servidor SMTP.", kind: "text" },
  { key: "SMTP_PASS", envName: "SMTP_PASS", group: "auth", label: "Senha SMTP", description: "Criptografada no banco e nunca retornada pela API.", kind: "secret" },
  { key: "SMTP_FROM_EMAIL", envName: "SMTP_FROM_EMAIL", group: "auth", label: "E-mail remetente SMTP", description: "Endereço que aparece como remetente dos códigos.", kind: "text" },
  { key: "SMTP_FROM_NAME", envName: "SMTP_FROM_NAME", group: "auth", label: "Nome remetente SMTP", description: "Nome que aparece junto ao endereço remetente.", kind: "text" }
];

export type RuntimeSettingView = RuntimeSettingDefinition & {
  value?: string | number | boolean | string[];
  source: "database" | "environment" | "default" | "database-cleared";
  secretConfigured?: boolean;
};

function defFor(key: string): RuntimeSettingDefinition {
  const definition = runtimeSettingDefinitions.find((item) => item.key === key);
  if (!definition) throw new PlanvisionError("UNKNOWN_RUNTIME_SETTING", "Essa configuração não pode ser alterada por esta tela", 400);
  return definition;
}

export function validateRuntimeSettingValue(key: string, value: unknown, nodeEnvironment = runtimeEnvironment.nodeEnvironment): string | number | boolean {
  const definition = defFor(key);
  if (definition.kind === "boolean") {
    if (typeof value !== "boolean") throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: escolha ativado ou desativado`, 400);
    return value;
  }
  if (definition.kind === "integer" || definition.kind === "range") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < (definition.min ?? -Infinity) || value > (definition.max ?? Infinity)) {
      throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: valor fora do limite`, 400);
    }
    if (definition.kind === "integer" && !Number.isInteger(value)) throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: informe um inteiro`, 400);
    return value;
  }
  if (typeof value !== "string" || value.length > (definition.kind === "secret" ? 5_000 : 2_000)) {
    throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: texto inválido`, 400);
  }
  const text = value.trim();
  if (definition.kind === "secret" && !text) throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: informe uma chave`, 400);
  if (definition.kind === "select" && !definition.allowCustom && !definition.options?.includes(text)) throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: opção inválida`, 400);
  if (key === "AI_USAGE_PRICING" && text) {
    let table: unknown;
    try { table = JSON.parse(text); } catch { throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: informe um JSON válido`, 400); }
    if (!table || typeof table !== "object" || Array.isArray(table)) throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: esperado um objeto JSON`, 400);
    for (const [priceKey, value] of Object.entries(table as Record<string, unknown>)) {
      if (!/^(jev|muse|gemini):.{1,100}$/.test(priceKey) || !value || typeof value !== "object" || Array.isArray(value)) {
        throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: chave ou preço inválido`, 400);
      }
      const price = value as Record<string, unknown>;
      if ([price.inputUsdPerMillion, price.outputUsdPerMillion].some((amount) => typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)) {
        throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: informe preços numéricos não negativos para entrada e saída`, 400);
      }
    }
  }
  if (key === "JEV_ENDPOINT" || key === "MUSE_BASE_URL" || key === "AUTH_EMAIL_API_URL") {
    let url: URL;
    try { url = new URL(text); } catch { throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: URL inválida`, 400); }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new PlanvisionError("INVALID_RUNTIME_SETTING", `${definition.label}: use uma URL HTTP ou HTTPS`, 400);
    if (nodeEnvironment === "production" && key === "JEV_ENDPOINT" && url.protocol !== "https:") {
      throw new PlanvisionError("INVALID_RUNTIME_SETTING", "O endpoint Jev precisa usar HTTPS em produção", 400);
    }
    if (nodeEnvironment === "production" && key === "AUTH_EMAIL_API_URL" && url.protocol !== "https:") {
      throw new PlanvisionError("INVALID_RUNTIME_SETTING", "O endpoint de envio de e-mail precisa usar HTTPS em produção", 400);
    }
  }
  return text;
}

function configValue(config: AppConfig, key: string): string | number | boolean | undefined {
  switch (key) {
    case "AI_USAGE_PRICING": return config.aiUsagePricing;
    case "ANALYSIS_TIMEOUT_MS": return config.analysisTimeoutMs;
    case "MAX_PAGES": return config.maxPages;
    case "MAX_UPLOAD_BYTES": return config.maxUploadBytes;
    case "PREVIEW_DPI": return config.previewDpi;
    case "VISION_DPI": return config.visionDpi;
    case "VECTOR_LEGEND_MATCH_ENABLED": return config.vectorLegendMatchEnabled;
    case "VISION_PROVIDER": return config.visionProvider;
    case "JEV_ENABLED": return config.jev?.enabled;
    case "JEV_IMAGES_ENABLED": return config.jev?.imagesEnabled;
    case "TYPESAFE_API_KEY": return config.jev?.apiKey;
    case "JEV_MODEL": return config.jev?.model;
    case "JEV_ENDPOINT": return config.jev?.endpoint;
    case "JEV_BATCH_SIZE": return config.jev?.batchSize;
    case "JEV_USE_REVIEWED_EXAMPLES": return config.jev?.useHumanReviewedExamples;
    case "JEV_AUTO_ACCEPT_MIN_CONFIDENCE": return config.jev?.autoAcceptMinConfidence;
    case "JEV_AUTO_ACCEPT_MIN_PROBABILITY": return config.jev?.autoAcceptMinProbability;
    case "JEV_TIMEOUT_MS": return config.jev?.timeoutMs;
    case "MUSE_ENABLED": return config.muse.enabled;
    case "MUSE_API_KEY": return config.muse.apiKey;
    case "MUSE_MODEL": return config.muse.model;
    case "MUSE_BASE_URL": return config.muse.baseUrl;
    case "MUSE_LAYOUT_RETRIES": return config.muse.layoutRetries;
    case "GEMINI_API_KEY": return config.gemini.apiKey;
    case "GEMINI_MODEL": return config.gemini.model;
    case "GEMINI_LAYOUT_RETRIES": return config.gemini.layoutRetries;
    case "AUTH_CHALLENGE_SECRET": return config.emailAuth?.challengeSecret;
    case "AUTH_EMAIL_API_URL": return config.emailAuth?.apiUrl;
    case "AUTH_EMAIL_API_KEY": return config.emailAuth?.apiKey;
    case "AUTH_EMAIL_FROM": return config.emailAuth?.from;
    case "SMTP_HOST": return config.emailAuth?.smtpHost;
    case "SMTP_PORT": return config.emailAuth?.smtpPort;
    case "SMTP_SECURE": return config.emailAuth?.smtpSecure;
    case "SMTP_USER": return config.emailAuth?.smtpUser;
    case "SMTP_PASS": return config.emailAuth?.smtpPass;
    case "SMTP_FROM_EMAIL": return config.emailAuth?.smtpFromEmail;
    case "SMTP_FROM_NAME": return config.emailAuth?.smtpFromName;
    default: return undefined;
  }
}

function withValue(config: AppConfig, key: string, value: string | number | boolean | undefined): AppConfig {
  const next: AppConfig = {
    ...config,
    jev: config.jev ? { ...config.jev } : undefined,
    muse: { ...config.muse },
    gemini: { ...config.gemini },
    emailAuth: config.emailAuth ? { ...config.emailAuth } : { apiUrl: "https://api.resend.com/emails" }
  };
  const emailAuth = next.emailAuth!;
  switch (key) {
    case "AI_USAGE_PRICING": next.aiUsagePricing = value as string; return next;
    case "ANALYSIS_TIMEOUT_MS": next.analysisTimeoutMs = value as number; return next;
    case "MAX_PAGES": next.maxPages = value as number; return next;
    case "MAX_UPLOAD_BYTES": next.maxUploadBytes = value as number; return next;
    case "PREVIEW_DPI": next.previewDpi = value as number; return next;
    case "VISION_DPI": next.visionDpi = value as number; return next;
    case "VECTOR_LEGEND_MATCH_ENABLED": next.vectorLegendMatchEnabled = value as boolean; return next;
    case "VISION_PROVIDER": next.visionProvider = value as "muse" | "gemini"; return next;
  }
  if (!next.jev && key.startsWith("JEV_")) return next;
  switch (key) {
    case "JEV_ENABLED": if (next.jev) next.jev.enabled = value as boolean; break;
    case "JEV_IMAGES_ENABLED": if (next.jev) next.jev.imagesEnabled = value as boolean; break;
    case "TYPESAFE_API_KEY": if (next.jev) next.jev.apiKey = value as string | undefined; break;
    case "JEV_MODEL": if (next.jev) next.jev.model = value as string; break;
    case "JEV_ENDPOINT": if (next.jev) next.jev.endpoint = value as string; break;
    case "JEV_BATCH_SIZE": if (next.jev) next.jev.batchSize = value as number; break;
    case "JEV_USE_REVIEWED_EXAMPLES": if (next.jev) next.jev.useHumanReviewedExamples = value as boolean; break;
    case "JEV_AUTO_ACCEPT_MIN_CONFIDENCE": if (next.jev) next.jev.autoAcceptMinConfidence = value as number; break;
    case "JEV_AUTO_ACCEPT_MIN_PROBABILITY": if (next.jev) next.jev.autoAcceptMinProbability = value as number; break;
    case "JEV_TIMEOUT_MS": if (next.jev) next.jev.timeoutMs = value as number; break;
    case "MUSE_ENABLED": next.muse.enabled = value as boolean; break;
    case "MUSE_API_KEY": next.muse.apiKey = value as string | undefined; break;
    case "MUSE_MODEL": next.muse.model = value as string; break;
    case "MUSE_BASE_URL": next.muse.baseUrl = value as string; break;
    case "MUSE_LAYOUT_RETRIES": next.muse.layoutRetries = value as number; break;
    case "GEMINI_API_KEY": next.gemini.apiKey = value as string | undefined; break;
    case "GEMINI_MODEL": next.gemini.model = value as string; break;
    case "GEMINI_LAYOUT_RETRIES": next.gemini.layoutRetries = value as number; break;
    case "AUTH_CHALLENGE_SECRET": emailAuth.challengeSecret = value as string | undefined; break;
    case "AUTH_EMAIL_API_URL": emailAuth.apiUrl = value as string; break;
    case "AUTH_EMAIL_API_KEY": emailAuth.apiKey = value as string | undefined; break;
    case "AUTH_EMAIL_FROM": emailAuth.from = value as string; break;
    case "SMTP_HOST": emailAuth.smtpHost = value as string; break;
    case "SMTP_PORT": emailAuth.smtpPort = value as number; break;
    case "SMTP_SECURE": emailAuth.smtpSecure = value as boolean; break;
    case "SMTP_USER": emailAuth.smtpUser = value as string; break;
    case "SMTP_PASS": emailAuth.smtpPass = value as string | undefined; break;
    case "SMTP_FROM_EMAIL": emailAuth.smtpFromEmail = value as string; break;
    case "SMTP_FROM_NAME": emailAuth.smtpFromName = value as string; break;
  }
  return next;
}

export async function loadRuntimeConfig(base: AppConfig, repo: AnalysisRepository, key: string | undefined): Promise<AppConfig> {
  let effective = base;
  for (const setting of await repo.listRuntimeSettings()) {
    if (!runtimeSettingDefinitions.some((item) => item.key === setting.key)) continue;
    if (defFor(setting.key).kind === "secret") {
      if (setting.secretCleared) effective = withValue(effective, setting.key, undefined);
      else if (setting.encryptedSecret) effective = withValue(effective, setting.key, decryptSettingSecret(setting.key, setting.encryptedSecret, key));
      continue;
    }
    try { effective = withValue(effective, setting.key, validateRuntimeSettingValue(setting.key, setting.value)); }
    catch {
      throw new PlanvisionError("RUNTIME_SETTING_INVALID_IN_DATABASE", `A configuração salva ${setting.key} é inválida. Corrija-a pela sessão administrativa.`, 500);
    }
  }
  return effective;
}

export function runtimeSettingsMatch(left: AppConfig, right: AppConfig): boolean {
  return runtimeSettingDefinitions.every((item) => configValue(left, item.key) === configValue(right, item.key));
}

export function runtimeSettingsView(config: AppConfig, records: RuntimeSettingRecord[]): RuntimeSettingView[] {
  const stored = new Map(records.map((item) => [item.key, item]));
  return runtimeSettingDefinitions.map((definition) => {
    const record = stored.get(definition.key);
    const source = record ? record.secretCleared ? "database-cleared" : "database" : environmentSettingConfigured(definition.envName) ? "environment" : "default";
    if (definition.kind === "secret") return { ...definition, source, secretConfigured: record ? Boolean(record.encryptedSecret) : Boolean(configValue(config, definition.key)) };
    return { ...definition, source, value: record ? record.value as RuntimeSettingView["value"] : configValue(config, definition.key) as RuntimeSettingView["value"] };
  });
}

export function makeRuntimeSettingRecord(key: string, value: unknown): RuntimeSettingRecord {
  if (defFor(key).kind === "secret") throw new PlanvisionError("SECRET_MUST_BE_ENCRYPTED", "Campos secretos precisam ser criptografados antes de salvar", 400);
  return { key, value: validateRuntimeSettingValue(key, value), secretCleared: false, updatedAt: new Date().toISOString() };
}

export function validateRuntimeSettingSecret(key: string, value: string): string {
  if (defFor(key).kind !== "secret") throw new PlanvisionError("NOT_A_SECRET_SETTING", "Essa configuração não aceita segredo", 400);
  const normalized = value.trim();
  if (!normalized || normalized.length > 5_000) throw new PlanvisionError("INVALID_RUNTIME_SETTING", "O segredo informado é inválido", 400);
  if (key === "AUTH_CHALLENGE_SECRET" && Buffer.byteLength(normalized, "utf8") < 32) {
    throw new PlanvisionError("INVALID_RUNTIME_SETTING", "O segredo dos códigos precisa ter pelo menos 32 bytes", 400);
  }
  return normalized;
}

export function clearedSecretSetting(key: string): RuntimeSettingRecord {
  if (defFor(key).kind !== "secret") throw new PlanvisionError("INVALID_SECRET_SETTING", "Essa configuração não é secreta", 400);
  return { key, secretCleared: true, updatedAt: new Date().toISOString() };
}

export function isSecretRuntimeSetting(key: string): boolean { return defFor(key).kind === "secret"; }
