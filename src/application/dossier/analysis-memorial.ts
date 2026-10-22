import { AnalysisAiUsageSummary, AnalysisDossierEvent, AnalysisRecord } from "../../domain/types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, fallback = "não informado"): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function eventTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium" }).format(date);
}

function findingCount(payload: Record<string, unknown> | undefined, key: string): number {
  return Array.isArray(payload?.[key]) ? (payload[key] as unknown[]).length : 0;
}

type ReviewEntityState = {
  kind: "finding" | "candidate";
  id: string;
  itemId?: string;
  bbox?: Record<string, unknown>;
  status?: string;
  discardReasonCode?: string;
};

function reviewEntityStates(snapshotValue: unknown): Map<string, ReviewEntityState> {
  const snapshot = record(snapshotValue);
  const entities = new Map<string, ReviewEntityState>();
  const findings = Array.isArray(snapshot?.findings) ? snapshot.findings : [];
  const candidates = Array.isArray(snapshot?.candidates) ? snapshot.candidates : [];
  for (const [kind, rows] of [["finding", findings], ["candidate", candidates]] as const) {
    for (const value of rows) {
      const entity = record(value);
      if (!entity || typeof entity.id !== "string") continue;
      const id = entity.id;
      entities.set(`${kind}:${id}`, {
        kind,
        id,
        itemId: typeof entity.itemId === "string" ? entity.itemId : typeof entity.selectedItemId === "string" ? entity.selectedItemId : undefined,
        bbox: record(entity.bbox),
        status: typeof entity.reviewStatus === "string" ? entity.reviewStatus : typeof entity.status === "string" ? entity.status : undefined,
        discardReasonCode: typeof entity.discardReasonCode === "string" ? entity.discardReasonCode : undefined
      });
    }
  }
  return entities;
}

function bboxLabel(value: Record<string, unknown> | undefined): string {
  if (!value || !["x", "y", "width", "height"].every((key) => typeof value[key] === "number" && Number.isFinite(value[key]))) return "área não informada";
  const percent = (key: string) => `${(Number(value[key]) * 100).toFixed(2)}%`;
  return `x=${percent("x")}, y=${percent("y")}, ${percent("width")} × ${percent("height")}`;
}

function reviewDeltaLines(event: AnalysisDossierEvent): string[] {
  const before = reviewEntityStates(event.payload.before);
  const after = reviewEntityStates(event.payload.after);
  const keys = new Set([...before.keys(), ...after.keys()]);
  const lines: string[] = [];
  for (const key of keys) {
    const previous = before.get(key);
    const next = after.get(key);
    const entity = next || previous;
    if (!entity) continue;
    const identifier = `${entity.kind} ${entity.id.slice(-8)}`;
    if (!previous) {
      lines.push(`- Incluído ${identifier}: item ${text(next?.itemId, "não classificado")}; ${bboxLabel(next?.bbox)}; situação ${text(next?.status)}.`);
      continue;
    }
    if (!next) {
      lines.push(`- Removido ${identifier}: item ${text(previous.itemId, "não classificado")}; ${bboxLabel(previous.bbox)}; situação anterior ${text(previous.status)}.`);
      continue;
    }
    const changes: string[] = [];
    if (previous.itemId !== next.itemId) changes.push(`item ${text(previous.itemId, "não classificado")} → ${text(next.itemId, "não classificado")}`);
    if (JSON.stringify(previous.bbox) !== JSON.stringify(next.bbox)) changes.push(`área ${bboxLabel(previous.bbox)} → ${bboxLabel(next.bbox)}`);
    if (previous.status !== next.status) changes.push(`situação ${text(previous.status)} → ${text(next.status)}`);
    if (previous.discardReasonCode !== next.discardReasonCode) {
      changes.push(`motivo ${discardReasonLabel(previous.discardReasonCode)} → ${discardReasonLabel(next.discardReasonCode)}`);
    }
    if (changes.length) lines.push(`- Alterado ${identifier}: ${changes.join("; ")}.`);
  }
  return lines;
}

function discardReasonLabel(code: unknown): string {
  const labels: Record<string, string> = {
    not_security_item: "Não é um item de segurança",
    outside_plan_area: "Fora da área útil da planta",
    duplicate: "Item duplicado",
    detection_artifact: "Artefato ou detecção incorreta",
    wrong_class: "Classe sugerida incorreta",
    uncertain: "Não foi possível confirmar",
    other: "Outro motivo"
  };
  return typeof code === "string" ? labels[code] || "Sem motivo informado" : "Sem motivo informado";
}

/**
 * Gera um memorial factual a partir da trilha persistida. Não tenta inferir
 * causas nem atribui uma reflexão a um modelo que não foi chamado.
 */
export function buildAnalysisMemorial(analysis: AnalysisRecord, events: AnalysisDossierEvent[], aiUsage?: AnalysisAiUsageSummary): string {
  const latestPipelineEvent = [...events].reverse().find((event) => event.eventType === "pipeline_result_recorded");
  const latestExecutionEvent = [...events].reverse().find((event) => event.eventType === "analysis_execution_started");
  const pipelineResult = record(latestPipelineEvent?.payload);
  const latestExecutionPayload = record(latestExecutionEvent?.payload);
  const latestExecutionHasNoResult = Boolean(latestExecutionEvent && (!latestPipelineEvent || latestExecutionEvent.sequenceNumber > latestPipelineEvent.sequenceNumber));
  const provenance = latestExecutionHasNoResult
    ? record(latestExecutionPayload?.provenance) || record(pipelineResult?.provenance)
    : record(pipelineResult?.provenance) || record(latestExecutionPayload?.provenance);
  const pipelineConfig = record(provenance?.pipeline);
  const models = record(provenance?.models);
  const jev = record(models?.jev);
  const muse = record(models?.muse);
  const gemini = record(models?.gemini);
  const catalog = record(provenance?.catalog);
  const execution = record(provenance?.execution);
  const stageDurations = record(execution?.stageDurationsMs);
  const stageFailures = record(execution?.stageFailures);
  const catalogItems = Array.isArray(catalog?.items) ? catalog.items.map(record).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
  const durationLine = stageDurations
    ? `- Duração por etapa (ms): ${Object.entries(stageDurations).filter(([, duration]) => typeof duration === "number" && Number.isFinite(duration)).map(([stage, duration]) => `${stage}=${Math.round(Number(duration))}`).join(", ") || "não registrada"}`
    : "- Duração por etapa: não registrada nesta execução.";
  const stageFailureLine = stageFailures
    ? `- Falhas internas recuperadas por etapa: ${Object.entries(stageFailures).filter(([, count]) => typeof count === "number" && count > 0).map(([stage, count]) => `${stage}=${count}`).join(", ") || "nenhuma registrada"}`
    : "- Falhas internas por etapa: não registradas nesta execução.";
  const configLines = provenance ? [
    `- Versão PlanVision: ${text(record(provenance.application)?.version)}`,
    `- Build: ${text(record(provenance.application)?.buildId, "não informado")}`,
    `- Catálogo: ${text(catalog?.version, analysis.catalogVersion)} · ${catalogItems.length} item(ns) versionado(s)`,
    `- Decisor principal: ${text(models?.decisionProvider)}`,
    `- Jev: ${jev?.enabled === true ? `${text(jev.model)} · ${jev.configured === true ? "configurado" : "sem credencial/configuração"} · lote ${text(jev.batchSize, "n/d")}` : "desativado"}`,
    `- Entrada de imagens configurada no Jev: ${jev?.imagesEnabled === true ? "ativada · recurso experimental" : "desativada"}`,
    `- Muse: ${muse?.enabled === true ? `${text(muse.model)} · ${muse.configured === true ? "configurado" : "sem credencial/configuração"}` : "desativado"}`,
    `- Muse em delimitação de página: ${muse?.usedForPageSegmentation === true ? "sim" : "não"}; descrição dos candidatos disponível: ${muse?.availableForCandidateDescription === true ? "sim" : "não"}`,
    `- Gemini: ${gemini?.enabled === true ? `${text(gemini.model)} · ${gemini.configured === true ? "configurado" : "sem credencial/configuração"}` : "desativado"}`,
    `- Gemini em delimitação de página: ${gemini?.usedForPageSegmentation === true ? "sim" : "não"}; descrição dos candidatos disponível: ${gemini?.availableForCandidateDescription === true ? "sim" : "não"}`,
    `- Resolução configurada: prévia ${text(pipelineConfig?.previewDpi, "n/d")} DPI · análise visual ${text(pipelineConfig?.visionDpi, "n/d")} DPI · limite ${text(pipelineConfig?.maxPages, "n/d")} páginas`,
    `- Política de área incerta: ${text(pipelineConfig?.uncertainScopePolicy)}`,
    `- Itens/versionamento: ${catalogItems.map((item) => `${text(item.id)}@v${text(item.version, "1")}`).join(", ") || "nenhum registrado"}`,
    execution ? `- Etapas: ${text(execution.pagesInspected, "0")} página(s); ${text(execution.layoutPagesSucceeded, "0")}/${text(execution.layoutPagesSubmitted, "0")} leituras de layout concluídas; ${text(execution.layoutScopesApplied, "0")} áreas aplicadas; ${text(execution.layoutCandidatesPreservedOnUncertainty, "0")} candidatos preservados por incerteza; ${text(execution.candidatesDetected, "0")} candidatos; Muse descreveu ${text(execution.candidatesDescribedByMuse, "0")}/${text(execution.candidatesSentToMuseDescription, "0")}; Gemini descreveu ${text(execution.candidatesDescribedByGemini, "0")}/${text(execution.candidatesSentToGeminiDescription, "0")}; Jev retornou ${text(execution.jevDecisionsReturned, "0")} decisões.` : "- A execução não chegou ao registro final de métricas.",
    ...(execution ? [durationLine, stageFailureLine] : []),
    "- Proteção de dados: o dossiê salva metadados e evidências estruturadas; chaves, prompts/respostas brutas e bytes de imagem não são registrados neste evento."
  ] : ["Configuração efetiva da execução não registrada nesta sessão."];
  const layouts = Array.isArray(pipelineResult?.sheets) ? pipelineResult.sheets.map(record).filter((page): page is Record<string, unknown> => Boolean(page)) : [];
  const layoutLines = layouts.map((page) => {
    const regions = Array.isArray(page.scopeRegions) ? page.scopeRegions.map(record).filter((region): region is Record<string, unknown> => Boolean(region)) : [];
    const kinds = regions.map((region) => text(region.kind)).join(", ") || "sem regiões Muse registradas";
    const confidence = typeof page.layoutConfidence === "number" ? ` · confiança ${Math.round(page.layoutConfidence * 100)}%` : "";
    return `- Página ${text(page.pageNumber)} · ${text(page.sheetType)}${page.layoutPageType ? ` · Muse: ${text(page.layoutPageType)}${confidence}` : ""} · escopo aplicado: ${page.scopeApplied === true ? "sim" : "não"} · regiões: ${kinds}`;
  }).join("\n") || "- Nenhuma página registrada.";
  const reviewEvents = events.filter((event) => event.eventType === "human_review_action");
  const reflectionEvent = [...events].reverse().find((event) => event.eventType === "ai_reflection_generated");
  const reflectionRecord = record(reflectionEvent?.payload.reflection);
  const reflection = reflectionRecord ? [
    `- Modelo: ${text(reflectionEvent?.payload.model)} (${text(reflectionEvent?.payload.provider)})`,
    `- Gerada em: ${reflectionEvent ? eventTime(reflectionEvent.createdAt) : "não informado"}`,
    `- Baseada nos eventos até: ${text(reflectionEvent?.payload.basedOnSequenceNumber, "0")}`,
    `- Eventos citados pela IA: ${Array.isArray(reflectionRecord.sourceEventSequenceNumbers) ? reflectionRecord.sourceEventSequenceNumbers.map((sequence) => `#${sequence}`).join(", ") : "nenhum"}`,
    "",
    text(reflectionRecord.summary),
    "",
    "### Observações",
    ...(Array.isArray(reflectionRecord.observations) ? reflectionRecord.observations.map((item) => `- ${text(item)}`) : ["- Nenhuma observação retornada."]),
    "",
    "### Oportunidades de melhoria",
    ...(Array.isArray(reflectionRecord.improvementOpportunities) ? reflectionRecord.improvementOpportunities.map((item) => `- ${text(item)}`) : ["- Nenhuma oportunidade retornada."]),
    "",
    "### Limitações",
    ...(Array.isArray(reflectionRecord.limitations) ? reflectionRecord.limitations.map((item) => `- ${text(item)}`) : ["- Nenhuma limitação retornada."])
  ] : ["Ainda não foi gerada. A reflexão é uma ação explícita, vinculada aos contadores e eventos resumidos desta análise; abrir ou baixar o memorial não chama a IA."];
  const reviewActions = reviewEvents.map((event) => ({ event, feedback: record(event.payload.feedback) }));
  const rejected = reviewActions.filter(({ feedback }) => feedback?.label === "false_positive");
  const reasonCounts = new Map<string, number>();
  for (const { feedback } of rejected) {
    const reason = discardReasonLabel(feedback?.discardReasonCode);
    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
  }
  const formattedReasons = [...reasonCounts.entries()].map(([reason, count]) => `- ${reason}: ${count}`).join("\n") || "- Nenhum motivo de descarte registrado.";
  const actionLines = reviewActions.map(({ event, feedback }) => {
    const action = text(feedback?.action, text(event.payload.label));
    const target = [event.targetType, event.targetId].filter(Boolean).join(":") || "ação geral";
    const reason = feedback?.discardReasonCode
      ? ` · motivo: ${discardReasonLabel(feedback.discardReasonCode)}${feedback.discardReasonNote ? ` — ${text(feedback.discardReasonNote)}` : ""}`
      : "";
    const items = [feedback?.proposedItemId, feedback?.confirmedItemId].filter((value) => typeof value === "string").join(" → ");
    const deltaLines = reviewDeltaLines(event);
    const delta = deltaLines.length ? `\n  ${deltaLines.slice(0, 5).join("\n  ")}${deltaLines.length > 5 ? `\n  - mais ${deltaLines.length - 5} alteração(ões) no snapshot` : ""}` : "";
    return `- ${eventTime(event.createdAt)} · ${action} (${target})${items ? ` · item: ${items}` : ""}${reason}${event.actorUserId ? ` · usuário ${event.actorUserId}` : ""}${delta}`;
  }).join("\n") || "- Nenhuma alteração humana registrada.";
  const warnings = Array.isArray(pipelineResult?.warnings)
    ? (pipelineResult.warnings as unknown[]).map((warning) => `- ${text(warning)}`).join("\n")
    : "- Nenhum aviso salvo no evento inicial.";
  const reportEvents = events.filter((event) => event.eventType === "reports_generated");
  const reportLines = reportEvents.map((event) => {
    const artifacts = Array.isArray(event.payload.artifacts)
      ? event.payload.artifacts.map(record).filter((artifact): artifact is Record<string, unknown> => Boolean(artifact))
      : [];
    const hashes = artifacts.map((artifact) => `${text(artifact.kind)} SHA-256 ${text(artifact.sha256)}`).join("; ") || "sem metadados de arquivos";
    const duration = typeof event.payload.durationMs === "number" && Number.isFinite(event.payload.durationMs)
      ? ` · geração: ${Math.round(event.payload.durationMs)} ms`
      : " · duração não registrada";
    return `- ${eventTime(event.createdAt)} · situação na geração: ${text(event.payload.statusAtGeneration)}${duration} · ${hashes}`;
  }).join("\n") || "- Nenhum relatório registrado.";
  const failureLines = events.filter((event) => event.eventType === "analysis_failed").map((event) => {
    const stage = text(event.payload.failedAtStage, "etapa anterior não registrada");
    return `- ${eventTime(event.createdAt)} · código ${text(event.payload.code)} · última etapa: ${stage} · progresso ${text(event.payload.lastProgressPercent, "n/d")}%`;
  }).join("\n") || "- Nenhuma falha registrada.";
  const retryLines = events.filter((event) => event.eventType === "analysis_retry_requested").map((event) => {
    const retryNumber = text(event.payload.retryNumber, "n/d");
    const previousCode = text(event.payload.previousErrorCode, "não informado");
    const stage = text(event.payload.previousProgressStage, "etapa anterior não registrada");
    const progress = text(event.payload.previousProgressPercent, "n/d");
    return `- ${eventTime(event.createdAt)} · tentativa ${retryNumber} · falha anterior ${previousCode} · última etapa ${stage} (${progress}%)${event.actorUserId ? ` · solicitada por ${event.actorUserId}` : ""}`;
  }).join("\n") || "- Nenhum reprocessamento registrado.";
  const metadataChangeLines = events.filter((event) => event.eventType === "analysis_metadata_updated").map((event) =>
    `- ${eventTime(event.createdAt)} · ${event.payload.field === "sheet_name" ? `nome da prancha ${text(event.payload.pageNumber)}` : "nome"}: “${text(event.payload.previousValue)}” → “${text(event.payload.value)}”${event.actorUserId ? ` · usuário ${event.actorUserId}` : ""}`
  ).join("\n") || "- Nenhuma edição de informações registrada.";
  const costLabel = aiUsage?.costStatus === "estimated" ? `${(aiUsage.estimatedCostUsd || 0).toFixed(6)} USD estimados`
    : aiUsage?.costStatus === "cache_zero" ? "0 USD (somente cache)"
      : aiUsage?.costStatus === "tokens_unknown" ? "não estimado: tokens desconhecidos"
        : "não configurado";
  const aiUsageLines = aiUsage ? [
    `- Chamadas: ${aiUsage.calls} (${aiUsage.successes} concluídas, ${aiUsage.failures} com erro); cache hits: ${aiUsage.cacheHits}`,
    `- Tokens: entrada ${aiUsage.inputTokens === null ? "desconhecida" : aiUsage.inputTokens}; saída ${aiUsage.outputTokens === null ? "desconhecida" : aiUsage.outputTokens}; chamadas sem tokens: ${aiUsage.unknownTokenCalls}`,
    `- Latência média: ${aiUsage.calls ? Math.round(aiUsage.latencyMs / aiUsage.calls) : 0} ms; custo: ${costLabel}`
  ] : ["- Uso de IA não registrado nesta análise."];

  return [
    `# Memorial da análise ${analysis.name}`,
    "",
    `- ID: ${analysis.id}`,
    `- Arquivo: ${analysis.originalFilename}`,
    `- SHA-256 da entrada: ${analysis.inputSha256}`,
    `- Criada em: ${eventTime(analysis.createdAt)}`,
    `- Situação atual: ${analysis.status}`,
    `- Catálogo: ${analysis.catalogVersion}`,
    `- Provedor do resultado salvo: ${text(pipelineResult?.provider, analysis.provider || "não registrado")}`,
    `- Eventos preservados: ${events.length}`,
    "",
    "## Resultado entregue à conferência",
    `- Pranchas registradas: ${findingCount(pipelineResult, "sheets")}`,
    `- Ocorrências classificadas: ${findingCount(pipelineResult, "findings")}`,
    `- Candidatos visuais: ${findingCount(pipelineResult, "candidates")}`,
    "",
    "## Configuração e proveniência da execução",
    ...configLines,
    "",
    "### Uso e custo de IA",
    ...aiUsageLines,
    "",
    "### Delimitação das páginas",
    layoutLines,
    "",
    "### Avisos do processamento",
    warnings,
    "",
    "### Falhas do processamento",
    failureLines,
    "",
    "### Reprocessamentos solicitados",
    retryLines,
    "### Edições de informações",
    metadataChangeLines,
    "",
    "### Arquivos de relatório gerados",
    reportLines,
    "",
    "## Mudanças humanas",
    `- Ações de revisão registradas (incluem ações posteriormente desfeitas): ${reviewActions.length}`,
    `- Descartes registrados no histórico: ${rejected.length}`,
    "",
    actionLines,
    "",
    "### Motivos de descarte",
    formattedReasons,
    "",
    "## Eventos da sessão",
    ...events.map((event) => `- ${event.sequenceNumber}. ${eventTime(event.createdAt)} · ${event.eventType}${event.actorUserId ? ` · usuário ${event.actorUserId}` : ""}`),
    "",
    "## Reflexão por IA",
    ...reflection,
    ""
  ].join("\n");
}
