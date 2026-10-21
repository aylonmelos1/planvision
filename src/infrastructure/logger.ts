import { Logger as TslogLogger } from "tslog";
import { config } from "../config/index";
import type { Storage } from "./storage";
import { currentObservabilityContext } from "./observability-context";
import { observeLoggedMetric } from "./observability-metrics";

export type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

type LogLevel = "info" | "warn" | "error";
type LogRecord = Record<string, unknown>;
type LogFormat = "json" | "pretty";
type MinimumLogLevel = "SILLY" | "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";
type PrettyLog = { message: string; context: LogRecord };

const SENSITIVE_KEY = /(authorization|api[_-]?key|password|secret|token|prompt|base64|image|pdf|content|message|reason|file[_-]?name|filename|e-?mail|phone|mobile|cpf|cnpj|(?:first|last|full)?[_-]?name|(?:owner|user)[_-]?id|address|ip(?:address)?)/i;
const MAX_STRING_LENGTH = 500;

function sanitizeString(value: string): string {
  return (value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value)
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/\b(?:API[_-]?KEY|PASSWORD|SECRET|TOKEN|DATABASE_URL|REDIS_URL|MUSE_API_KEY|GEMINI_API_KEY|TYPESAFE_API_KEY)\s*[=:]\s*[^\s"']+/gi, "<redacted>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<redacted>")
    .replace(/\b\d{3}[.\s]?\d{3}[.\s]?\d{3}[-.\s]?\d{2}\b/g, "<redacted>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<redacted>");
}

function sanitize(value: unknown, key = "", depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return "<redacted>";
  if (typeof value === "string") return sanitizeString(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "<truncated>";
  if (Array.isArray(value)) return value.slice(0, 40).map((entry) => sanitize(entry, key, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 80).map(([childKey, childValue]) => [childKey, sanitize(childValue, childKey, depth + 1)]));
  }
  return sanitizeString(String(value));
}

function normalizeArgs(args: unknown[]): { event: string; context: LogRecord } {
  const [first, ...rest] = args;
  const event = typeof first === "string" ? first : "log";
  const context: LogRecord = {};
  for (const value of typeof first === "string" ? rest : args) {
    if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(context, value);
    else if (value !== undefined) context.message = context.message ? `${context.message} ${String(value)}` : String(value);
  }
  return { event, context };
}

const prettyNarratives: Record<string, (context: LogRecord) => string> = {
  analysis_created: () => "PDF recebido e análise criada.",
  analysis_enqueue_confirmed: () => "PDF encaminhado para processamento.",
  analysis_enqueued: () => "Análise enfileirada para processamento.",
  analysis_dispatched_direct: () => "Análise encaminhada para execução local.",
  analysis_enqueue_failed: () => "PDF recebido, mas não foi possível iniciar o processamento.",
  analysis_runtime_settings_load_failed: () => "Não foi possível carregar as configurações da análise.",
  analysis_runtime_failure_persist_failed: () => "Não foi possível registrar a falha ao preparar a análise.",
  analysis_started: () => "Análise do PDF iniciada.",
  analysis_progress: (context) => safeProgressStage(context.stage),
  analysis_execution_provenance_recorded: () => "Configuração efetiva da análise registrada.",
  analysis_ready: (context) => `Análise concluída: ${quantity(numberValue(context.findings) ?? 0, "ocorrência", "ocorrências")} encontrada${numberValue(context.findings) === 1 ? "" : "s"}.`,
  analysis_failed: (context) => withSafeCode("Análise falhou", context.code),
  analysis_marked_failed: (context) => withSafeCode("Processamento da análise falhou", context.failureCode),
  pdf_inspection_started: (context) => context.mode === "page-layout" ? "Lendo o PDF para separar planta, legenda e áreas informativas." : "Lendo a estrutura do PDF e procurando candidatos.",
  pdf_inspection_completed: (context) => {
    const pages = quantity(context.pages, "prancha", "pranchas");
    const candidates = quantity(context.candidates, "candidato", "candidatos");
    const counts = [pages, candidates].filter(Boolean).join(" e ");
    const identifiedPages = identifiedPagesSummary(context);
    return `Leitura do PDF concluída${counts ? `: ${counts}` : ""}.${identifiedPages ? ` Páginas identificadas: ${identifiedPages}.` : ""}`;
  },
  muse_page_layout_stage_started: () => "Muse começou a separar planta, legenda, detalhes e informações.",
  muse_page_layout_started: (context) => `Muse está analisando a prancha${pageNumber(context)} para separar suas áreas.`,
  muse_page_layout_completed: (context) => layoutCompletedMessage(context),
  muse_page_layout_cache_hit: (context) => `Muse reutilizou a separação de áreas salva${pageSuffix(context)}.`,
  muse_page_layout_uncertain: (context) => `Muse não delimitou a planta com confiança${pageSuffix(context)}; ${preservedCandidates(context)} para conferência.`,
  muse_page_layout_failed: (context) => `Muse não conseguiu delimitar a prancha${pageNumber(context)}; ${preservedCandidates(context)} para conferência.`,
  page_layout_detection_targets_ready: (context) => {
    const pages = quantity(countValue(context.pagesSentToDetector), "prancha", "pranchas");
    const skipped = quantity(numberValue(context.pagesSkippedAsInformational) ?? 0, "página informativa ignorada", "páginas informativas ignoradas");
    return `Detecção local preparada${pages ? ` para ${pages}` : ""}${skipped ? `; ${skipped}` : ""}.`;
  },
  local_page_candidates_detected: (context) => {
    const detected = numberValue(context.detectionCount) ?? 0;
    const inside = numberValue(context.candidatesInsidePlanAreas);
    const outside = numberValue(context.candidatesOutsidePlanAreas);
    const scope = inside === undefined || outside === undefined ? "" : `, ${inside} dentro da planta e ${outside} fora da área delimitada`;
    return `Detecção local encontrou ${quantity(detected, "candidato", "candidatos")}${scope}${pageSuffix(context)}.`;
  },
  muse_visual_description_batch_started: (context) => `Muse iniciou a descrição de ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")} no lote ${batchNumber(context)}${pageSuffix(context)}.`,
  muse_visual_description_batch_completed: (context) => `Muse descreveu ${numberValue(context.described) ?? 0} de ${numberValue(context.candidates) ?? 0} candidatos${pageSuffix(context)}.`,
  muse_visual_description_cache_hit: (context) => `Muse reutilizou descrições salvas para ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  muse_visual_descriptions_completed: (context) => `Muse descreveu ${numberValue(context.described) ?? 0} de ${numberValue(context.requested) ?? 0} candidatos${pageSuffix(context)}.`,
  muse_visual_description_batch_failed: (context) => `Muse não concluiu a descrição do lote ${batchNumber(context)}${pageSuffix(context)}; as evidências locais foram mantidas.`,
  muse_batch_started: (context) => `Muse iniciou a classificação do lote ${batchNumber(context)}${pageSuffix(context)}.`,
  muse_batch_completed: (context) => `Muse concluiu a classificação do lote ${batchNumber(context)}${pageSuffix(context)}.`,
  muse_batch_failed: (context) => `Muse não concluiu a classificação do lote ${batchNumber(context)}${pageSuffix(context)}.`,
  muse_cache_hit: (context) => `Muse reutilizou uma resposta salva para ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  muse_local_candidates_skipped: (context) => `Muse aproveitou decisões locais para ${quantity(numberValue(context.skippedCandidates) ?? 0, "candidato", "candidatos")} e enviou ${quantity(numberValue(context.unresolvedCandidates) ?? 0, "candidato", "candidatos")} para classificar${pageSuffix(context)}.`,
  jev_payload_batches_planned: (context) => `Jev organizou ${quantity(numberValue(context.batchCount) ?? 0, "lote", "lotes")} para classificação${pageSuffix(context)}.`,
  jev_decision_context_prepared: (context) => `Jev preparou as evidências de ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  jev_retry_context_prepared: (context) => `Jev preparou uma nova avaliação para ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  jev_batch_started: (context) => `Jev iniciou o lote ${batchNumber(context)} para classificar ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  jev_batch_completed: (context) => `Jev classificou ${candidateRatio(context.classified, context.decisions)}${pageSuffix(context)}.`,
  jev_batch_failed: (context) => `Jev não concluiu o lote ${batchNumber(context)}${pageSuffix(context)}; o fluxo seguirá com a alternativa configurada.`,
  jev_skipped_no_eligible_candidates: (context) => `Jev não encontrou candidatos compatíveis para classificar${pageSuffix(context)}.`,
  jev_retry_batch_started: (context) => `Jev iniciou uma nova avaliação do lote ${batchNumber(context)}${pageSuffix(context)}.`,
  jev_retry_batch_completed: (context) => `Jev concluiu a nova avaliação de ${quantity(numberValue(context.decisions) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  jev_retry_batch_failed: (context) => `Jev não concluiu a nova avaliação do lote ${batchNumber(context)}${pageSuffix(context)}; foi mantida a melhor saída disponível.`,
  jev_retry_round_completed: (context) => `Jev concluiu a reavaliação de ${quantity(numberValue(context.retryCandidates) ?? 0, "candidato", "candidatos")}; ${quantity(numberValue(context.classified) ?? 0, "candidato", "candidatos")} classificados${pageSuffix(context)}.`,
  it4_references_started: (context) => `Preparando referências do catálogo IT4 para ${quantity(numberValue(context.activeItems) ?? 0, "item", "itens")}.`,
  it4_references_completed: (context) => `Referências do catálogo IT4 prontas: ${quantity(numberValue(context.pages) ?? 0, "página", "páginas")} e ${quantity(numberValue(context.items) ?? 0, "item", "itens")} vinculados.`,
  it4_reference_failed: (context) => `Não foi possível preparar a referência IT4 da página${pageNumber(context)}; o processamento continuará sem essa imagem.`,
  symbol_reference_image_limit: (context) => `Usando referências visuais de ${numberValue(context.selectedItems) ?? 0} dos ${numberValue(context.availableItems) ?? 0} itens disponíveis; limite de ${numberValue(context.limit) ?? 12} itens por solicitação.`,
  symbol_reference_images_ready: (context) => `Referências visuais carregadas: ${quantity(numberValue(context.images) ?? 0, "imagem", "imagens")} para ${quantity(numberValue(context.items) ?? 0, "item", "itens")}.`,
  project_legend_not_required_for_scope: (context) => `A busca usará a biblioteca completa; a legenda do projeto não é necessária para ${quantity(numberValue(context.pages) ?? 0, "prancha", "pranchas")}.`,
  ai_skipped_empty_catalog: (context) => `Classificação por IA não iniciada: a biblioteca de símbolos está vazia em ${quantity(numberValue(context.pages) ?? 0, "prancha de planta", "pranchas de planta")}.`,
  human_review_examples_loaded: (context) => `Contexto de revisões humanas carregado: ${quantity(numberValue(context.examples) ?? 0, "exemplo", "exemplos")} para ${quantity(numberValue(context.representedItems) ?? 0, "item", "itens")}.`,
  human_review_examples_unavailable: () => "Não foi possível carregar exemplos de revisões humanas; a classificação seguirá sem esse contexto.",
  human_review_rejection_examples_loaded: (context) => `Contexto de rejeições humanas carregado: ${quantity(numberValue(context.examples) ?? 0, "exemplo", "exemplos")}.`,
  human_review_rejection_examples_unavailable: () => "Não foi possível carregar rejeições humanas anteriores; a classificação seguirá sem esse contexto.",
  human_review_examples_disabled: () => "Uso de exemplos de revisões humanas desativado.",
  jev_configuration_invalid: () => "Jev não iniciou; confira as variáveis de configuração.",
  muse_configuration_invalid: () => "Muse não iniciou; confira as variáveis de configuração.",
  muse_visual_description_unavailable: () => "Muse não está disponível para descrever candidatos; as evidências locais serão usadas.",
  jev_selected_with_muse_visual_description: () => "Jev classificará os candidatos com descrições visuais do Muse.",
  candidate_validation_completed: (context) => `Validação concluída: ${numberValue(context.classified) ?? 0} classificados, ${numberValue(context.ambiguous) ?? 0} ambíguos e ${numberValue(context.unclassified) ?? 0} sem classificação entre ${quantity(numberValue(context.candidates) ?? 0, "candidato", "candidatos")}.`,
  pipeline_output_saving_started: () => "Salvando os resultados da análise.",
  pipeline_output_saved: () => "Resultados da análise salvos.",
  reports_generation_started: () => "Gerando os relatórios.",
  reports_generated: () => "Relatórios gerados.",
  muse_legacy_fallback_started: (context) => `Muse iniciou a alternativa visual para ${quantity(numberValue(context.requested) ?? 0, "candidato", "candidatos")}${pageSuffix(context)} sem decisão utilizável do Jev.`,
  muse_legacy_fallback_completed: (context) => `Muse gerou ${quantity(numberValue(context.suggestionsForReview) ?? 0, "sugestão", "sugestões")} para revisão${pageSuffix(context)}; nenhuma foi aprovada automaticamente.`,
  muse_legacy_fallback_failed: (context) => `Muse não concluiu a alternativa visual${pageSuffix(context)}; os candidatos continuam disponíveis para revisão.`,
  jev_page_started: (context) => `Jev começou a avaliar ${quantity(numberValue(context.tiles) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  jev_page_completed: (context) => `Jev terminou a prancha: ${numberValue(context.classified) ?? 0} classificados de ${numberValue(context.decisions) ?? 0} avaliados${pageSuffix(context)}.`,
  jev_page_failed: (context) => `Jev não concluiu a avaliação${pageSuffix(context)}; o resultado seguirá para revisão.`,
  muse_page_started: (context) => `Muse começou a classificar ${quantity(numberValue(context.tiles) ?? 0, "candidato", "candidatos")}${pageSuffix(context)}.`,
  muse_page_completed: (context) => `Muse terminou a classificação: ${numberValue(context.classified) ?? 0} classificados de ${numberValue(context.decisions) ?? 0} avaliados${pageSuffix(context)}.`,
  muse_page_failed: (context) => `Muse não concluiu a classificação${pageSuffix(context)}; o resultado seguirá para revisão.`,
  queue_disabled: () => "Fila distribuída desativada; execução direta habilitada.",
  redis_without_database: () => "Redis foi ignorado porque não há banco de dados configurado.",
  queue_dispatcher_ready: () => "Despachante de análises pronto.",
  queue_processor_started: () => "Worker iniciou o processamento da análise.",
  queue_job_active: () => "Worker assumiu a análise para processamento.",
  queue_job_completed: () => "Worker concluiu o processamento da análise.",
  queue_stale_attempt_skipped: () => "Worker ignorou uma tentativa antiga para proteger a execução atual.",
  queue_failure_ignored_stale_attempt: () => "Falha de uma tentativa antiga ignorada; a execução atual foi preservada.",
  queue_job_failed: (context) => withSafeCode("Worker não concluiu o processamento da análise", context.failureCode),
  queue_job_stalled: (context) => withSafeCode("Worker deixou de responder durante o processamento", context.failureCode),
  queue_failure_ignored: () => "Falha da fila ignorada porque a análise não está em processamento.",
  analysis_worker_heartbeat_failed: () => "Worker não conseguiu atualizar o estado do processamento.",
  queue_worker_error: () => "Worker encontrou uma falha de execução.",
  queue_failure_handler_failed: () => "Não foi possível registrar a falha do worker.",
  queue_stalled_handler_failed: () => "Não foi possível tratar um job sem resposta do worker.",
  queue_failed_reconciliation_started: () => "Verificando análises que falharam anteriormente.",
  queue_failed_reconciliation_completed: (context) => `Verificação da fila concluída: ${quantity(numberValue(context.inspected) ?? 0, "job verificado", "jobs verificados")} e ${quantity(numberValue(context.repaired) ?? 0, "análise recuperada", "análises recuperadas")}.`,
  queue_failed_reconciliation_failed: () => "Não foi possível verificar as análises que falharam anteriormente.",
  queue_orphan_reconciliation_started: () => "Procurando análises em andamento sem job ativo na fila.",
  queue_orphan_reconciliation_completed: (context) => `Verificação de análises sem job concluída: ${quantity(numberValue(context.inspected) ?? 0, "análise verificada", "análises verificadas")} e ${quantity(numberValue(context.recovered) ?? 0, "análise recolocada na fila", "análises recolocadas na fila")}.`,
  queue_orphan_reconciliation_failed: () => "Não foi possível verificar análises sem job ativo.",
  analysis_orphan_recovered: () => "Análise sem job ativo recuperada e recolocada na fila.",
  analysis_queue_recovered: () => "Análise recuperada após perder o job ativo na fila.",
  analysis_enqueue_already_present: () => "A análise já tem um job ativo; nenhum processamento duplicado foi criado.",
  analysis_enqueue_race_resolved: () => "Outro processo já colocou esta análise na fila; o job existente será usado.",
  analysis_retry_job_cleared: () => "Tentativa anterior encerrada; a fila foi preparada para a nova tentativa.",
  analysis_trace_persist_failed: () => "Não foi possível atualizar a trilha de auditoria da análise.",
  analysis_trace_failed: () => "Não foi possível salvar a trilha de auditoria; a análise continuará.",
  queue_trace_persist_failed: () => "Não foi possível atualizar a trilha de auditoria do worker.",
  queue_stalled_job_lookup_failed: () => "Não foi possível consultar o estado de um job sem resposta.",
  queue_dispatcher_closing: () => "Fila encerrando; o worker está finalizando.",
  database_ready: () => "Banco de dados conectado.",
  database_disabled: () => "Banco de dados desativado; usando memória local.",
  access_control_ready: () => "Controle de acesso pronto.",
  access_control_bootstrap_missing: () => "A conta inicial de administrador ainda não foi configurada.",
  server_ready: () => "Servidor iniciado.",
  worker_ready: () => "Worker pronto para processar análises."
};

const PRETTY_NUMERIC_FIELDS = [
  "bytes", "page", "pageNumber", "pages", "batch", "batchIndex", "batchCount", "attempt", "candidates",
  "classified", "decisions", "described", "requested", "detectionCount", "regions", "regionCount", "candidatesBefore",
  "candidatesInPlanAreas", "candidatesOutsidePlanAreas", "candidatesPreserved", "pagesInspected", "pagesSentToDetector",
  "pagesSkippedAsInformational", "durationMs", "elapsedMs", "percent", "findings", "activeItems", "items", "images",
  "examples", "representedItems", "attemptsMade", "repaired", "inspected", "confidence", "progressPercent", "totalCandidates",
  "skippedCandidates", "unresolvedCandidates", "firstPassCandidates", "retryCandidates"
] as const;

const SAFE_PRETTY_ENUMS: Record<string, readonly string[]> = {
  status: ["queued", "inspecting", "detecting", "validating", "completed", "failed"],
  mode: ["page-layout", "candidate-detection"],
  pageType: ["plan", "mixed", "informational", "legend", "detail", "schedule", "unknown"],
  source: ["api", "queue", "worker", "startup_reconciliation", "direct"],
  execution: ["direct", "queue"]
};

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function countValue(value: unknown): number | undefined {
  const count = numberValue(value);
  if (count !== undefined) return count;
  if (Array.isArray(value)) return value.filter((entry) => numberValue(entry) !== undefined).length;
  return undefined;
}

function quantity(value: unknown, singular: string, plural: string): string {
  const count = numberValue(value);
  return count === undefined ? "" : `${count} ${count === 1 ? singular : plural}`;
}

function candidateRatio(completed: unknown, total: unknown): string {
  const done = numberValue(completed) ?? 0;
  const all = numberValue(total) ?? 0;
  return `${done} de ${all} ${all === 1 ? "candidato" : "candidatos"}`;
}

function pageNumber(context: LogRecord): string {
  const page = numberValue(context.page ?? context.pageNumber);
  return page === undefined ? "" : ` ${page}`;
}

function pageSuffix(context: LogRecord): string {
  const page = numberValue(context.page ?? context.pageNumber);
  return page === undefined ? "" : ` na prancha ${page}`;
}

function batchNumber(context: LogRecord): string {
  const batch = numberValue(context.batchIndex ?? context.batch);
  const batchCount = numberValue(context.batchCount);
  if (batch === undefined) return "sem número";
  return batchCount === undefined ? String(batch) : `${batch}/${batchCount}`;
}

function withSafeCode(message: string, value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_-]{1,79}$/.test(value)) return `${message}.`;
  return `${message}. Código seguro: ${value}.`;
}

function safeProgressStage(value: unknown): string {
  if (typeof value !== "string") return "Análise em andamento.";
  const stage = (sanitize(value, "stage") as string)
    .replace(/(?:[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*|\/(?:[^/\s]+\/)+[^/\s]*)/g, "<caminho>")
    .replace(/\b[\w.-]+\.(?:pdf|png|jpe?g|webp|dwg)\b/gi, "<arquivo>")
    .replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
  const knownPrefix = /^(Muse |Gemini |Jev |Detector local |Prancha |Preparando |Comparando |Lendo |Localizando |Validando |Salvando |Gerando |Relatórios |Análise |Lote |Segunda tentativa )/i;
  if (!stage || !knownPrefix.test(stage)) return "Análise em andamento.";
  return /[.!?]$/.test(stage) ? stage : `${stage}.`;
}

function layoutCompletedMessage(context: LogRecord): string {
  const rawKinds = context.regionKinds;
  const kindLabels: Record<string, string> = {
    building_plan: "planta",
    legend: "legenda",
    technical_detail: "detalhes técnicos",
    schedule: "quadros"
  };
  const kinds = rawKinds && typeof rawKinds === "object" && !Array.isArray(rawKinds)
    ? Object.keys(rawKinds as LogRecord).filter((kind) => Object.prototype.hasOwnProperty.call(kindLabels, kind)).map((kind) => kindLabels[kind])
    : [];
  const description = kinds.length ? kinds.join(" e ") : "áreas da prancha";
  const before = numberValue(context.candidatesBefore);
  const inside = numberValue(context.candidatesInPlanAreas);
  const candidateSummary = before !== undefined && inside !== undefined
    ? `, mantendo ${inside} de ${before} candidatos na área da planta`
    : "";
  return `Muse delimitou ${description}${pageSuffix(context)}${candidateSummary}.`;
}

function preservedCandidates(context: LogRecord): string {
  const count = numberValue(context.candidatesPreserved) ?? 0;
  return `${quantity(count, "candidato", "candidatos")} ${count === 1 ? "foi preservado" : "foram preservados"}`;
}

function identifiedPagesSummary(context: LogRecord): string {
  if (!Array.isArray(context.identifiedPages)) return "";
  const labels: Record<string, string> = {
    plan: "planta", mixed: "mista", informational: "informativa", legend: "legenda", detail: "detalhe", schedule: "quadro", unknown: "não classificada"
  };
  const entries = context.identifiedPages.slice(0, 6).flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const page = entry as LogRecord;
    const number = numberValue(page.pageNumber);
    const type = typeof page.sheetType === "string" ? labels[page.sheetType] : undefined;
    if (number === undefined || !type) return [];
    const candidates = numberValue(page.candidates);
    return [`prancha ${number} (${type}${candidates === undefined ? "" : `, ${quantity(candidates, "candidato", "candidatos")}`})`];
  });
  const total = numberValue(context.identifiedPageCount) ?? entries.length;
  const remaining = Math.max(0, total - entries.length);
  return entries.length ? `${entries.join(", ")}${remaining ? ` e mais ${remaining}` : ""}` : "";
}

function safePrettyContext(source: LogRecord): LogRecord {
  const result: LogRecord = {};
  const analysisId = source.analysisId;
  if (typeof analysisId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(analysisId)) {
    result.analysisId = analysisId;
  }

  for (const field of PRETTY_NUMERIC_FIELDS) {
    const value = field === "pagesSentToDetector" ? countValue(source[field]) : numberValue(source[field]);
    if (value !== undefined) result[field] = value;
  }
  for (const [field, values] of Object.entries(SAFE_PRETTY_ENUMS)) {
    const value = source[field];
    if (typeof value === "string" && values.includes(value)) result[field] = value;
  }
  if (typeof source.sheetType === "string" && ["plan", "mixed", "informational", "legend", "detail", "schedule", "unknown"].includes(source.sheetType)) {
    result.sheetType = source.sheetType;
  }
  for (const field of ["scopeApplied", "forcedByMuse", "forcedByVisionModel", "embeddedWorker"] as const) {
    if (typeof source[field] === "boolean") result[field] = source[field];
  }
  for (const field of ["code", "failureCode"] as const) {
    const value = source[field];
    if (typeof value === "string" && /^[A-Z][A-Z0-9_-]{1,79}$/.test(value)) result[field] = value;
  }
  return result;
}

export function formatPrettyLog(event: string, source: LogRecord, level: LogLevel = "info"): PrettyLog {
  let mapped = Object.prototype.hasOwnProperty.call(prettyNarratives, event) ? prettyNarratives[event] : undefined;
  if (!mapped && /^(jev|muse|gemini)_page_(started|completed|failed)$/.test(event)) {
    const compatibleEvent = event.startsWith("gemini_") ? event.replace(/^gemini_/, "muse_") : event;
    mapped = prettyNarratives[compatibleEvent];
    if (mapped && event.startsWith("gemini_")) {
      const original = mapped;
      mapped = (context) => original(context).replace(/Muse/g, "Gemini");
    }
  }
  if (!mapped && event.startsWith("gemini_")) {
    mapped = prettyNarratives[event.replace(/^gemini_/, "muse_")];
    if (mapped) {
      const original = mapped;
      mapped = (context) => original(context).replace(/Muse/g, "Gemini");
    }
  }
  let message = mapped?.(source);
  if (!message && (event.endsWith("_failed") || level === "error")) {
    const failure = event.startsWith("gemini_") ? "Gemini não concluiu uma etapa da análise"
      : event.startsWith("muse_") ? "Muse não concluiu uma etapa da análise"
      : event.startsWith("jev_") ? "Jev não concluiu uma etapa da classificação"
        : event.startsWith("queue_") ? "Fila de processamento encontrou uma falha"
          : "Uma etapa da análise falhou";
    message = withSafeCode(failure, source.failureCode ?? source.code);
  }
  if (!message) {
    if (event.startsWith("gemini_")) message = "Gemini registrou uma etapa de leitura visual.";
    else if (event.startsWith("muse_")) message = "Muse registrou uma etapa de leitura visual.";
    else if (event.startsWith("jev_")) message = "Jev registrou uma etapa de classificação.";
    else if (event.startsWith("queue_") || event.startsWith("analysis_worker_")) message = "Worker registrou uma etapa da fila.";
    else if (event.startsWith("pdf_")) message = "Leitura do PDF registrou uma etapa.";
    else if (level === "warn") message = "Uma etapa do processamento precisa de atenção.";
    else message = "A aplicação registrou uma etapa do processamento.";
  }
  const safeContext = safePrettyContext(source);
  return { message: appendPrettyContext(message, event, safeContext), context: safeContext };
}

function appendPrettyContext(message: string, event: string, context: LogRecord): string {
  const details: string[] = [];
  const analysisId = typeof context.analysisId === "string" ? context.analysisId.slice(0, 8) : undefined;
  if (analysisId) details.push(`análise ${analysisId}`);
  const page = numberValue(context.page ?? context.pageNumber);
  if (page !== undefined && !message.includes(`prancha ${page}`)) details.push(`prancha ${page}`);
  const batch = numberValue(context.batchIndex ?? context.batch);
  if (batch !== undefined) {
    const batchCount = numberValue(context.batchCount);
    const batchLabel = batchCount === undefined ? String(batch) : `${batch}/${batchCount}`;
    if (!message.includes(`lote ${batchLabel}`)) details.push(`lote ${batchLabel}`);
  }
  const duration = numberValue(context.durationMs ?? context.elapsedMs);
  if (duration !== undefined) {
    details.push(duration >= 1000
      ? `${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(duration / 1000)} s`
      : `${Math.round(duration)} ms`);
  }
  const percent = event === "analysis_progress" ? numberValue(context.percent) : undefined;
  if (percent !== undefined && !message.includes(`${percent}%`)) details.push(`${percent}%`);
  return details.length ? `${message} · ${details.join(" · ")}` : message;
}

export function shouldSuppressPrettyLog(event: string, context: LogRecord): boolean {
  if (event === "analysis_trace_flushed" || event.endsWith("_heartbeat")) return true;
  if (event !== "analysis_progress") return false;
  const stage = typeof context.stage === "string" ? context.stage : "";
  return /\b(aguardando|ainda reavaliando|heartbeat)\b/i.test(stage);
}

export class TslogAdapter implements LoggerLike {
  private readonly logger: TslogLogger<LogRecord>;
  private readonly format: LogFormat;
  private readonly progressByAnalysis = new Map<string, { percent?: number; status?: string }>();

  public constructor(
    private readonly service: string,
    private readonly baseContext: LogRecord = {},
    options: { format?: LogFormat; level?: MinimumLogLevel } = {}
  ) {
    this.format = options.format ?? config.logging?.format ?? "json";
    this.logger = new TslogLogger<LogRecord>({
      type: this.format,
      minLevel: options.level ?? config.logging?.level ?? "INFO",
      name: service,
      hideLogPositionForProduction: true,
      maskValuesOfKeys: ["authorization", "apiKey", "password", "secret", "token", "prompt", "base64", "image", "pdf", "content"],
      maskValuesOfKeysCaseInsensitive: true
    });
  }

  info(...args: unknown[]): void { this.write("info", args); }
  warn(...args: unknown[]): void { this.write("warn", args); }
  error(...args: unknown[]): void { this.write("error", args); }

  private write(level: LogLevel, args: unknown[]): void {
    const { event, context } = normalizeArgs(args);
    const asyncContext = currentObservabilityContext();
    const record = sanitize({
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      event,
      ...this.baseContext,
      ...(asyncContext?.requestId ? { requestId: asyncContext.requestId } : {}),
      ...(asyncContext?.analysisId ? { analysisId: asyncContext.analysisId } : {}),
      ...(asyncContext?.executionAttempt !== undefined ? { executionAttempt: asyncContext.executionAttempt } : {}),
      ...context
    }) as LogRecord;
    observeLoggedMetric(event, record);
    const pretty = formatPrettyLog(event, record, level);
    if (this.format === "pretty") {
      if (shouldSuppressPrettyLog(event, record) || this.shouldSuppressRepeatedProgress(event, record)) return;
      this.logger[level](pretty.message);
      return;
    }
    // O JSON continua completo para processamento e busca; o campo narrative
    // acrescenta uma frase curta para facilitar a leitura humana no terminal.
    this.logger[level]({ ...record, narrative: pretty.message });
  }

  private shouldSuppressRepeatedProgress(event: string, context: LogRecord): boolean {
    if (event !== "analysis_progress") return false;
    const analysisId = typeof context.analysisId === "string" ? context.analysisId : this.service;
    const percent = numberValue(context.percent);
    const status = typeof context.status === "string" ? context.status : undefined;
    const previous = this.progressByAnalysis.get(analysisId);
    if (previous && previous.status === status && percent !== undefined && previous.percent !== undefined && percent < previous.percent + 5) {
      return true;
    }
    this.progressByAnalysis.set(analysisId, { percent, status });
    if (this.progressByAnalysis.size > 128) {
      const oldestAnalysisId = this.progressByAnalysis.keys().next().value;
      if (oldestAnalysisId) this.progressByAnalysis.delete(oldestAnalysisId);
    }
    return false;
  }
}

export type TraceEvent = {
  timestamp: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
};

export type TraceContext = Record<string, unknown>;

export function createTraceEvent(level: LogLevel, event: string, analysisId: string, context: TraceContext = {}): TraceEvent {
  return sanitize({ timestamp: new Date().toISOString(), level, event, analysisId, ...context }) as TraceEvent;
}

/**
 * Mantém o log operacional no stdout/stderr e, ao mesmo tempo, guarda uma
 * trilha curta por análise para diagnóstico posterior. O conteúdo visual,
 * prompts, PDFs e credenciais nunca entram nessa trilha.
 */
export class AnalysisTraceLogger implements LoggerLike {
  public readonly events: TraceEvent[] = [];
  private persistedEventCount = 0;
  private persistQueue: Promise<void> = Promise.resolve();

  public constructor(private readonly delegate: LoggerLike, private readonly analysisId: string) {}

  info(...args: unknown[]): void { this.capture("info", args); }
  warn(...args: unknown[]): void { this.capture("warn", args); }
  error(...args: unknown[]): void { this.capture("error", args); }

  toJsonl(): string {
    return this.events.map((event) => JSON.stringify(sanitize(event))).join("\n") + (this.events.length ? "\n" : "");
  }

  /**
   * Persiste somente o trecho novo da trilha. A análise pode levar vários
   * minutos em uma única prancha; regravar o arquivo apenas no fim fazia o
   * navegador parecer parado e ainda permitia que uma falha da fila ficasse
   * sem evidência local.
   */
  async flush(analysisId: string, storage: Storage, logger: LoggerLike): Promise<void> {
    const operation = this.persistQueue.then(async () => {
      const pending = this.events.slice(this.persistedEventCount);
      if (!pending.length) return;
      const content = pending.map((event) => JSON.stringify(sanitize(event))).join("\n") + "\n";
      const tracePath = await storage.appendText(analysisId, "artifacts/analysis-trace.jsonl", content);
      this.persistedEventCount += pending.length;
      logger.info("analysis_trace_flushed", {
        analysisId,
        eventCount: this.events.length,
        appendedEvents: pending.length,
        tracePath: tracePath.replace(storage.jobDir(analysisId), "<job>")
      });
    });
    this.persistQueue = operation.catch(() => undefined);
    await operation;
  }

  private capture(level: LogLevel, args: unknown[]): void {
    const { event, context } = normalizeArgs(args);
    const asyncContext = currentObservabilityContext();
    const traceContext = {
      ...(asyncContext?.requestId ? { requestId: asyncContext.requestId } : {}),
      ...(asyncContext?.analysisId ? { analysisId: asyncContext.analysisId } : {}),
      ...(asyncContext?.executionAttempt !== undefined ? { executionAttempt: asyncContext.executionAttempt } : {}),
      ...context
    };
    const record = createTraceEvent(level, event, this.analysisId, traceContext);
    this.events.push(record);
    this.delegate[level](event, { ...traceContext, analysisId: this.analysisId });
  }
}

export async function appendAnalysisTraceEvent(
  storage: Storage,
  analysisId: string,
  level: LogLevel,
  event: string,
  context: TraceContext = {}
): Promise<void> {
  const record = createTraceEvent(level, event, analysisId, context);
  await storage.appendText(analysisId, "artifacts/analysis-trace.jsonl", `${JSON.stringify(record)}\n`);
}

export async function persistAnalysisTrace(
  trace: AnalysisTraceLogger,
  analysisId: string,
  storage: Storage,
  logger: LoggerLike
): Promise<void> {
  try {
    await trace.flush(analysisId, storage, logger);
  } catch (error) {
    // A failed diagnostic artifact must never turn a completed analysis into a
    // failed analysis.
    logger.warn("analysis_trace_failed", { analysisId, message: error instanceof Error ? error.message : "erro desconhecido" });
  }
}

export function createLogger(service: string): LoggerLike {
  return new TslogAdapter(service);
}
