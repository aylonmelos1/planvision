import { Registry, Counter, Gauge, Histogram } from "prom-client";

export const metricsRegistry = new Registry();
metricsRegistry.setDefaultLabels({ service: "planvision" });

const httpRequests = new Counter({
  name: "planvision_http_requests_total",
  help: "Requisições HTTP concluídas por rota, método e status.",
  labelNames: ["route", "method", "status_code"] as const,
  registers: [metricsRegistry]
});
const httpDuration = new Histogram({
  name: "planvision_http_request_duration_seconds",
  help: "Duração das requisições HTTP por rota e método.",
  labelNames: ["route", "method"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry]
});
const analysisFinal = new Counter({
  name: "planvision_analyses_final_total",
  help: "Análises que chegaram a um estado final.",
  labelNames: ["status"] as const,
  registers: [metricsRegistry]
});
const analysisDuration = new Histogram({
  name: "planvision_analysis_duration_seconds",
  help: "Duração das execuções de análise.",
  labelNames: ["status"] as const,
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 900, 1800],
  registers: [metricsRegistry]
});
const pythonInspectionDuration = new Histogram({
  name: "planvision_python_inspection_duration_seconds",
  help: "Duração da etapa de inspeção com o worker Python, conforme registrada pelo pipeline.",
  labelNames: ["mode"] as const,
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 900],
  registers: [metricsRegistry]
});
const queueDepth = new Gauge({
  name: "planvision_analysis_queue_jobs",
  help: "Quantidade de jobs de análise em cada estado da fila BullMQ.",
  labelNames: ["state"] as const,
  registers: [metricsRegistry]
});
const aiCalls = new Counter({
  name: "planvision_ai_calls_total",
  help: "Chamadas de IA, incluindo cache hits, por provedor, modelo e resultado.",
  labelNames: ["provider", "model", "success", "cache"] as const,
  registers: [metricsRegistry]
});
const aiDuration = new Histogram({
  name: "planvision_ai_call_duration_seconds",
  help: "Latência das chamadas de IA por provedor e modelo.",
  labelNames: ["provider", "model"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120],
  registers: [metricsRegistry]
});
const aiTokens = new Counter({
  name: "planvision_ai_tokens_total",
  help: "Tokens conhecidos informados pelos provedores de IA.",
  labelNames: ["provider", "model", "direction"] as const,
  registers: [metricsRegistry]
});
const aiUnknownTokens = new Counter({
  name: "planvision_ai_token_usage_unknown_total",
  help: "Chamadas em que o provedor não informou tokens de entrada ou saída.",
  labelNames: ["provider", "model", "direction"] as const,
  registers: [metricsRegistry]
});
const uploadBytes = new Counter({
  name: "planvision_upload_bytes_total",
  help: "Bytes de PDFs aceitos pela API de upload.",
  registers: [metricsRegistry]
});
const uploadRejections = new Counter({
  name: "planvision_upload_rejections_total",
  help: "Uploads rejeitados por motivo, sem dados de usuário ou arquivo.",
  labelNames: ["reason"] as const,
  registers: [metricsRegistry]
});
const uploadLimitRejections = new Counter({
  name: "planvision_upload_limit_rejections_total",
  help: "Uploads recusados por limite de concorrência ou análises abertas.",
  labelNames: ["limit"] as const,
  registers: [metricsRegistry]
});
const storageCleanup = new Counter({
  name: "planvision_storage_cleanup_total",
  help: "Arquivos e bytes removidos pela política de retenção.",
  labelNames: ["kind", "unit"] as const,
  registers: [metricsRegistry]
});
const recordedAnalysisFinals = new Set<string>();

export function recordHttpRequest(route: string, method: string, status: number, durationMs: number): void {
  const labels = { route: route.slice(0, 160), method: method.slice(0, 12) };
  httpRequests.inc({ ...labels, status_code: String(status) });
  httpDuration.observe(labels, Math.max(0, durationMs) / 1_000);
}

export function recordAnalysisFinal(analysisId: string, status: string, durationMs?: number): void {
  const label = status === "approved" ? "approved" : status === "ready_for_review" ? "ready_for_review" : "failed";
  const key = `${analysisId}:${label}`;
  if (recordedAnalysisFinals.has(key)) return;
  recordedAnalysisFinals.add(key);
  analysisFinal.inc({ status: label });
  if (durationMs !== undefined) analysisDuration.observe({ status: label }, Math.max(0, durationMs) / 1_000);
}

export function recordPythonInspection(mode: unknown, durationMs: unknown): void {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return;
  const label = mode === "page-layout" ? "page-layout" : "candidate-detection";
  pythonInspectionDuration.observe({ mode: label }, durationMs / 1_000);
}

export function setQueueDepth(state: string, count: number): void {
  queueDepth.set({ state: state.slice(0, 24) }, Math.max(0, count));
}

export function recordUploadBytes(bytes: number): void {
  if (Number.isFinite(bytes) && bytes > 0) uploadBytes.inc(bytes);
}

export function recordUploadRejection(reason: string): void {
  uploadRejections.inc({ reason: reason.slice(0, 32) });
}

export function recordUploadLimitRejection(limit: "concurrent_uploads" | "active_analyses"): void {
  uploadLimitRejections.inc({ limit });
}

export function recordStorageCleanup(kind: "upload_temp" | "cache", files: number, bytes: number): void {
  if (files > 0) storageCleanup.inc({ kind, unit: "files" }, files);
  if (bytes > 0) storageCleanup.inc({ kind, unit: "bytes" }, bytes);
}

export function recordAiCall(input: {
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  success: boolean;
  fromCache: boolean;
}): void {
  const labels = { provider: input.provider.slice(0, 40), model: input.model.slice(0, 100) };
  aiCalls.inc({ ...labels, success: String(input.success), cache: String(input.fromCache) });
  aiDuration.observe(labels, Math.max(0, input.latencyMs) / 1_000);
  for (const [direction, tokens] of [["input", input.inputTokens], ["output", input.outputTokens]] as const) {
    if (tokens === null) aiUnknownTokens.inc({ ...labels, direction });
    else aiTokens.inc({ ...labels, direction }, tokens);
  }
}

export function observeLoggedMetric(event: string, context: Record<string, unknown>): void {
  if (event === "pdf_inspection_completed") recordPythonInspection(context.mode, context.durationMs);
  if (event === "python_worker_completed") recordPythonInspection(context.mode, context.durationMs);
}
