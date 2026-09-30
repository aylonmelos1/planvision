import { BBox, CandidateAlternative, CatalogItem, Confidence, PipelinePage, VisionTile } from "./types";
import { buildJevCandidateState, eligibleItemsForCandidate, JevCandidateState, JevRetryContext } from "./jev-context";
import type { LoggerLike } from "./logger";
import type { VisionCandidate } from "./muse";

export type JevConfig = {
  enabled: boolean;
  apiKey?: string;
  endpoint: string;
  model: string;
  batchSize: number;
  autoAcceptMinConfidence: number;
  autoAcceptMinProbability: number;
  timeoutMs: number;
};

export type JevBatchProgress = {
  phase: "skipped_no_visual_vectors" | "batch_started" | "batch_heartbeat" | "batch_completed" | "batch_failed" | "retry_batch_started" | "retry_batch_heartbeat" | "retry_batch_completed" | "retry_batch_failed";
  pageNumber: number;
  batchIndex: number;
  batchCount: number;
  processedCandidates: number;
  totalCandidates: number;
  attempt?: 1 | 2;
  elapsedMs?: number;
};

type JevResponse = {
  model?: unknown;
  answers?: Record<string, unknown>;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
};

const MANUAL_REVIEW_OPTION = "manual_review";
const MAX_TRANSPORT_RETRIES = 2;

export function jevConfigurationError(settings: JevConfig): string | undefined {
  if (!settings.apiKey) return "TYPESAFE_API_KEY não configurada";
  if (!settings.model.trim()) return "JEV_MODEL não configurado";
  if (!Number.isFinite(settings.autoAcceptMinConfidence) || settings.autoAcceptMinConfidence < 0 || settings.autoAcceptMinConfidence > 1) {
    return "JEV_AUTO_ACCEPT_MIN_CONFIDENCE deve ficar entre 0 e 1";
  }
  if (!Number.isFinite(settings.autoAcceptMinProbability) || settings.autoAcceptMinProbability < 0 || settings.autoAcceptMinProbability > 1) {
    return "JEV_AUTO_ACCEPT_MIN_PROBABILITY deve ficar entre 0 e 1";
  }
  try {
    const endpoint = new URL(settings.endpoint);
    if (endpoint.protocol !== "https:") return "JEV_ENDPOINT precisa usar HTTPS";
  } catch {
    return "JEV_ENDPOINT não é uma URL válida";
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(8_000, Math.max(250, seconds * 1_000));
  return Math.min(8_000, 750 * (2 ** attempt));
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}

function questionId(tile: VisionTile): string {
  return `candidate_${tile.id.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

function confidenceLabel(value: number): Confidence {
  if (value >= 0.8) return "alta";
  if (value >= 0.5) return "media";
  return "baixa";
}

function numericRecord(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, score]) => typeof score === "number" && Number.isFinite(score))
    .map(([key, score]) => [key, score as number]));
}

function stateForBatch(page: PipelinePage, tiles: VisionTile[], activeItems: CatalogItem[], retryByCandidate?: Map<string, JevRetryContext>): {
  state: Record<string, unknown>;
  contexts: JevCandidateState[];
} {
  const contexts = tiles.map((tile) => buildJevCandidateState(page, tile, activeItems, retryByCandidate?.get(tile.id)));
  const catalogById = new Map(contexts.flatMap((context) => context.options).map((option) => [option.itemId, option] as const));
  const catalog = [...catalogById.values()].map((option) => ({
      itemId: option.itemId,
      name: option.name,
      category: option.category,
      aliases: option.aliases,
      measurementType: option.measurementType,
      projectLegendLabel: option.projectLegendLabel,
      visualDescription: option.visualDescription,
      referencePage: option.referencePage
    }));
  return {
    contexts,
    state: {
      schemaVersion: "planvision.jev-state.v5",
      standard: "IT4",
      pageNumber: page.pageNumber,
      imagePayloadIncluded: false,
      visualScoreMeaning: "Cosine similarity ranks each candidate crop against symbol rows detected in this project's plan legend. It is only a visual ranking signal, never a probability or calibrated confidence.",
      catalog,
      candidates: contexts.map((context) => ({
        ...context.candidate,
        visualEvidence: context.visualEvidence,
        retry: context.retry
      }))
    }
  };
}

function questionCriteria(context: JevCandidateState): Record<string, unknown> {
  const criteria: Record<string, unknown> = {};
  for (const option of context.options) {
    // Full IT4 descriptions live once in the shared state.catalog. Repeating
    // them in every candidate question needlessly expands the remote request.
    const projectCodeMatch = context.candidate.projectCodeMatch;
    criteria[option.itemId] = projectCodeMatch?.association === "direct" && projectCodeMatch.itemId === option.itemId
      ? `${option.name}; correspondência direta com o código vetorial ${projectCodeMatch.code} deste candidato`
      : option.name;
  }
  criteria[MANUAL_REVIEW_OPTION] = "Nenhum item ativo corresponde com segurança; requer revisão humana.";
  return criteria;
}

function makeQuestions(tiles: VisionTile[], contexts: JevCandidateState[]): Record<string, unknown> {
  return Object.fromEntries(tiles.map((tile, index) => {
    const context = contexts[index];
    const projectCodeMatch = context.candidate.projectCodeMatch;
    const mappedCodeInstruction = projectCodeMatch?.association === "direct"
      ? `Correspondência direta de código: o texto vetorial ${projectCodeMatch.code} está associado a este símbolo e o catálogo mapeia esse código a ${projectCodeMatch.itemName} (${projectCodeMatch.itemId}). A forma circular vermelha, o traço central e a dimensão vetorial próxima corroboram que o rótulo pertence ao marcador. Escolha esse item, a menos que exista outro código explícito dentro do mesmo marcador.`
      : projectCodeMatch
        ? `O texto vetorial ${projectCodeMatch.code} tem um item correspondente no catálogo (${projectCodeMatch.itemName}), mas a associação espacial ou geométrica está incompleta. Não troque esse código por outro código de sinalização; use manual_review se a ligação não ficar clara.`
        : "Códigos E/S sem correspondência exata e explícita no catálogo não devem ser convertidos em outro código de sinalização; avalie os itens IT4 restantes ou use manual_review.";
    return [questionId(tile), {
      type: "choice",
      instructions: {
        candidate_id: tile.id,
        question: projectCodeMatch?.association === "direct"
          ? `Qual item corresponde ao código vetorial ${projectCodeMatch.code} e ao formato observado neste candidato?`
          : context.retry
          ? "A primeira avaliação não liberou uma classificação segura. Reavalie este candidato uma única vez usando a leitura geométrica ampliada e os textos alinhados; selecione a melhor correspondência sustentada ou manual_review."
          : "Qual item ativo do catálogo IT4 melhor corresponde ao símbolo desta ocorrência?",
        safeguards: [
          `Formato observado: ${context.candidate.observedFormat || context.candidate.shapeDescription || "geometria não confirmada"}. Compare a forma e as relações espaciais com os itens permitidos.`,
          "A imagem não é enviada ao Jev: o candidato é traduzido em descrição geométrica local e relações espaciais entre os textos vetoriais/OCR próximos.",
          mappedCodeInstruction,
          ...(context.retry ? [
            "Esta é a segunda e última avaliação semântica do candidato. Use a evidência adicional do recorte ampliado e reconsidere a escolha anterior; não haverá uma terceira chamada.",
            "O resultado anterior é apenas uma hipótese. Não repita a classe anterior sem apoio adicional; se a geometria ampliada não acrescentar evidência confiável, escolha manual_review."
          ] : []),
          "Considere os textos posicionais como rótulos observados; não invente texto nem detalhe visual ausente. Se a forma não estiver confirmada, não presuma que ela existe.",
          "A similaridade do vetor local não é probabilidade nem confiança.",
          "Escolha manual_review quando não houver correspondência segura."
        ]
      },
      criteria: questionCriteria(context)
    }];
  }));
}

function parseResponseAnswer(response: JevResponse, id: string): Record<string, unknown> | undefined {
  const answer = response.answers?.[id];
  return answer && typeof answer === "object" && !Array.isArray(answer) ? answer as Record<string, unknown> : undefined;
}

type JevAttemptDecision = {
  candidate?: VisionCandidate;
  choice: string;
  choiceItemId?: string;
  suggestedItemId?: string;
  modelConfidence: number;
  choiceProbability: number;
  suggestionProbability: number;
  score: number;
  autoAccepted: boolean;
  rankedItems: Array<{ itemId: string; probability: number }>;
};

function evaluateAnswer(
  page: PipelinePage,
  tile: VisionTile,
  activeItems: CatalogItem[],
  answer: Record<string, unknown> | undefined,
  minConfidence: number,
  minProbability: number
): JevAttemptDecision {
  if (!answer || answer.type !== "choice") {
    return {
      choice: "no_valid_response",
      modelConfidence: 0,
      choiceProbability: 0,
      suggestionProbability: 0,
      score: 0,
      autoAccepted: false,
      rankedItems: []
    };
  }
  const probabilities = numericRecord(answer.probabilities);
  const choice = typeof answer.choice === "string" ? answer.choice : MANUAL_REVIEW_OPTION;
  const reportedConfidence = typeof answer.confidence === "number" && Number.isFinite(answer.confidence)
    ? Math.max(0, Math.min(1, answer.confidence))
    : 0;
  const candidateItems = eligibleItemsForCandidate(tile, activeItems);
  const itemById = new Map<string, CatalogItem>(candidateItems.map((item) => [item.id, item] as const));
  const selectedItem = itemById.get(choice);
  const selectedProbability = probabilities[choice] ?? 0;
  const autoAccepted = Boolean(selectedItem)
    && reportedConfidence >= minConfidence
    && selectedProbability >= minProbability;
  const itemId = autoAccepted && selectedItem ? selectedItem.id : undefined;
  const rankedProbabilities = Object.entries(probabilities)
    .filter(([id]) => itemById.has(id))
    .sort((left, right) => right[1] - left[1]);
  const rankedItems = rankedProbabilities.map(([itemId, probability]) => ({ itemId, probability }));
  const alternatives: CandidateAlternative[] = rankedProbabilities
    .filter(([id]) => !autoAccepted || id !== itemId)
    .slice(0, 3)
    .map(([id, probability]) => ({
      itemId: id,
      confidence: confidenceLabel(probability),
      reason: `Jev probability ${probability.toFixed(3)}`
    }));
  if (!autoAccepted && selectedItem && !alternatives.some((alternative) => alternative.itemId === selectedItem.id)) {
    alternatives.unshift({
      itemId: selectedItem.id,
      confidence: confidenceLabel(selectedProbability),
      reason: `Jev selecionou esta opção, mas confidence=${reportedConfidence.toFixed(3)} e probability=${selectedProbability.toFixed(3)} não atingiram os limiares automáticos ${minConfidence.toFixed(3)} e ${minProbability.toFixed(3)}`
    });
  }
  const bestAlternative = alternatives[0]?.itemId;
  const suggestedItemId = selectedItem?.id || bestAlternative;
  const suggestionProbability = suggestedItemId ? probabilities[suggestedItemId] ?? 0 : 0;
  // A class choice is ranked by its probability and Jev's confidence. For an
  // abstention, confidence applies to the abstention itself, so compare the
  // strongest available class probability without treating that confidence
  // as support for the class.
  const score = selectedItem ? selectedProbability * reportedConfidence : suggestionProbability;
  // The display and automatic approval use the weaker of Jev's confidence
  // and its class probability. The product above remains only a retry rank.
  const confidenceScore = selectedItem
    ? Math.min(reportedConfidence, selectedProbability)
    : suggestionProbability;
  const catalogItem = selectedItem || (bestAlternative ? itemById.get(bestAlternative) : undefined);
  const similarity = tile.visualMatches?.find((match) => match.itemId === (itemId || catalogItem?.id))?.similarity;
  const reason = selectedItem
    ? autoAccepted
      ? `Jev selecionou ${selectedItem.name}; confiança ${reportedConfidence.toFixed(3)}, probabilidade da opção ${selectedProbability.toFixed(3)}.`
      : `Jev sugeriu ${selectedItem.name}, mas confidence=${reportedConfidence.toFixed(3)} e probability=${selectedProbability.toFixed(3)} não atingiram os limiares automáticos ${minConfidence.toFixed(3)} e ${minProbability.toFixed(3)}; mantido para revisão.`
    : `Jev encaminhou o candidato para revisão humana; confiança ${reportedConfidence.toFixed(3)}.`;
  const bbox: BBox = tile.candidateBbox || {
    x: tile.x,
    y: tile.y,
    width: tile.width,
    height: tile.height,
    coordinateSpace: "normalized"
  };

  const candidate: VisionCandidate = {
    pageNumber: page.pageNumber,
    candidateId: tile.id,
    itemId,
    alternatives,
    bbox,
    contextBbox: { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" },
    source: "jev",
    confidence: confidenceLabel(reportedConfidence),
    evidence: {
      source: "jev",
      reason,
      rawScore: selectedProbability,
      modelConfidence: reportedConfidence,
      confidenceScore,
      tileId: tile.id,
      candidateId: tile.id,
      candidateKind: tile.candidateKind,
      candidateFamily: tile.candidateFamily,
      anchorText: tile.anchorText,
      nearbyCodeTexts: tile.nearbyCodeTexts,
      shapeDescription: tile.shapeDescription,
      spatialTextRelations: tile.spatialTextRelations,
      expandedShapeDescription: tile.expandedShapeDescription,
      retrySpatialTextRelations: tile.retrySpatialTextRelations,
      colorSignal: tile.colorSignal,
      redRatio: tile.redRatio,
      greenRatio: tile.greenRatio,
      cropScale: tile.cropScale,
      detailScale: tile.detailScale,
      visualEmbeddingMethod: tile.visualEmbeddingMethod,
      visualScoreType: tile.visualScoreType,
      visualMatches: tile.visualMatches,
      visualMatchMargin: tile.visualMatchMargin,
      visualSimilarity: similarity
    }
  };
  return {
    candidate,
    choice,
    choiceItemId: selectedItem?.id,
    suggestedItemId,
    modelConfidence: reportedConfidence,
    choiceProbability: selectedProbability,
    suggestionProbability,
    score,
    autoAccepted,
    rankedItems
  };
}

function retryContext(decision: JevAttemptDecision): JevRetryContext {
  return {
    attempt: 2,
    previousChoice: decision.choice,
    previousSuggestedItemId: decision.suggestedItemId,
    previousConfidence: decision.modelConfidence,
    previousProbability: decision.choiceProbability,
    previousAlternatives: decision.rankedItems.slice(0, 3)
  };
}

function attemptAudit(decision: JevAttemptDecision, attempt: 1 | 2): NonNullable<VisionCandidate["evidence"]["jevAttempts"]>[number] {
  return {
    attempt,
    choice: decision.choice,
    suggestedItemId: decision.suggestedItemId,
    modelConfidence: decision.modelConfidence,
    probability: decision.suggestionProbability,
    choiceProbability: decision.choiceProbability,
    score: decision.score,
    autoAccepted: decision.autoAccepted
  };
}

function selectBestDecision(first: JevAttemptDecision, second: JevAttemptDecision): { decision: JevAttemptDecision; attempt: 1 | 2 } {
  if (second.autoAccepted && second.candidate) return { decision: second, attempt: 2 };
  if (first.autoAccepted && first.candidate) return { decision: first, attempt: 1 };
  if (!first.candidate) return { decision: second, attempt: 2 };
  if (!second.candidate) return { decision: first, attempt: 1 };
  return second.score > first.score
    ? { decision: second, attempt: 2 }
    : { decision: first, attempt: 1 };
}

export class JevSystemOneProvider {
  public constructor(private readonly settings: JevConfig) {}

  async detect(
    page: PipelinePage,
    activeItems: CatalogItem[],
    logger?: LoggerLike,
    flushTrace?: () => Promise<void>,
    resolvedCandidateIds: Set<string> = new Set(),
    onProgress?: (progress: JevBatchProgress) => Promise<void> | void
  ): Promise<VisionCandidate[]> {
    const issue = jevConfigurationError(this.settings);
    if (issue) throw new Error(issue);
    const tiles = (page.visionTiles || []).filter((tile) =>
      !resolvedCandidateIds.has(tile.id) && tile.visualMatches && tile.visualMatches.length > 0 && tile.candidateKind !== "line_area"
    );
    if (tiles.length === 0) {
      logger?.info("jev_skipped_no_visual_vectors", { page: page.pageNumber, candidates: page.visionTiles?.length || 0 });
      try {
        await onProgress?.({
          phase: "skipped_no_visual_vectors",
          pageNumber: page.pageNumber,
          batchIndex: 0,
          batchCount: 0,
          processedCandidates: 0,
          totalCandidates: page.visionTiles?.length || 0
        });
      } catch { /* progress reporting must not interrupt classification */ }
      return [];
    }

    const batchSize = Math.max(1, Math.min(64, this.settings.batchSize));
    const batches = chunk(tiles, batchSize);
    const firstDecisions = new Map<string, JevAttemptDecision>();
    const finalDecisions = new Map<string, JevAttemptDecision>();
    let firstBatchError: unknown;
    const flush = async (): Promise<void> => {
      try { await flushTrace?.(); } catch { /* tracing must not interrupt classification */ }
    };
    const reportProgress = async (progress: JevBatchProgress): Promise<void> => {
      try { await onProgress?.(progress); } catch { /* progress reporting must not interrupt classification */ }
    };

    const runBatch = async (
      batch: VisionTile[],
      batchIndex: number,
      batchCount: number,
      attempt: 1 | 2,
      processedCandidates: number,
      totalCandidates: number,
      retryByCandidate: Map<string, JevRetryContext> | undefined,
      consume: (response: JevResponse) => { classified: number; selectedAttempt1?: number; selectedAttempt2?: number }
    ): Promise<{ response?: JevResponse; error?: unknown }> => {
      const startedAt = Date.now();
      const eventPrefix = attempt === 2 ? "jev_retry_batch" : "jev_batch";
      logger?.info(`${eventPrefix}_started`, { page: page.pageNumber, attempt, batchIndex: batchIndex + 1, batchCount, candidates: batch.length });
      await reportProgress({
        phase: attempt === 2 ? "retry_batch_started" : "batch_started",
        pageNumber: page.pageNumber,
        batchIndex: batchIndex + 1,
        batchCount,
        attempt,
        processedCandidates,
        totalCandidates
      });
      await flush();

      const { state, contexts } = stateForBatch(page, batch, activeItems, retryByCandidate);
      const batchCatalog = new Map(contexts.flatMap((context) => context.options).map((option) => [option.itemId, option] as const));
      logger?.info(attempt === 2 ? "jev_retry_context_prepared" : "jev_decision_context_prepared", {
        page: page.pageNumber,
        attempt,
        candidates: batch.length,
        candidatesWithProjectText: batch.filter((tile) => Boolean(tile.anchorText || tile.nearbyCodeTexts?.length)).length,
        candidatesWithShapeDescription: batch.filter((tile) => Boolean(tile.shapeDescription)).length,
        candidatesWithSpatialText: batch.filter((tile) => Boolean(tile.spatialTextRelations?.length)).length,
        candidatesWithExpandedShape: attempt === 2 ? batch.filter((tile) => Boolean(tile.expandedShapeDescription)).length : 0,
        candidatesWithRetryText: attempt === 2 ? batch.filter((tile) => Boolean(tile.retrySpatialTextRelations?.length)).length : 0,
        candidatesWithLocalVisualRanking: batch.filter((tile) => Boolean(tile.visualMatches?.length)).length,
        catalogItems: batchCatalog.size,
        it4ItemDescriptions: [...batchCatalog.values()].filter((item) => Boolean(item.visualDescription)).length
      });

      let heartbeatReport = Promise.resolve();
      const heartbeat = setInterval(() => {
        const elapsedMs = Date.now() - startedAt;
        logger?.info(`${eventPrefix}_heartbeat`, { page: page.pageNumber, attempt, batchIndex: batchIndex + 1, batchCount, elapsedMs });
        heartbeatReport = heartbeatReport.then(() => reportProgress({
          phase: attempt === 2 ? "retry_batch_heartbeat" : "batch_heartbeat",
          pageNumber: page.pageNumber,
          batchIndex: batchIndex + 1,
          batchCount,
          attempt,
          processedCandidates,
          totalCandidates,
          elapsedMs
        }));
        void flush();
      }, 10_000);
      let response: JevResponse;
      try {
        response = await this.request({ model: this.settings.model, state, questions: makeQuestions(batch, contexts) });
      } catch (error) {
        clearInterval(heartbeat);
        await heartbeatReport;
        logger?.warn(`${eventPrefix}_failed`, {
          page: page.pageNumber,
          attempt,
          batchIndex: batchIndex + 1,
          batchCount,
          candidates: batch.length,
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : "erro desconhecido"
        });
        await reportProgress({
          phase: attempt === 2 ? "retry_batch_failed" : "batch_failed",
          pageNumber: page.pageNumber,
          batchIndex: batchIndex + 1,
          batchCount,
          attempt,
          processedCandidates: processedCandidates + batch.length,
          totalCandidates,
          elapsedMs: Date.now() - startedAt
        });
        await flush();
        return { error };
      }
      clearInterval(heartbeat);
      await heartbeatReport;
      const summary = consume(response);
      const usage = response.usage || {};
      const completion: Record<string, unknown> = {
        page: page.pageNumber,
        attempt,
        batchIndex: batchIndex + 1,
        durationMs: Date.now() - startedAt,
        decisions: batch.length,
        classified: summary.classified,
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens
      };
      if (summary.selectedAttempt1 !== undefined) completion.selectedAttempt1 = summary.selectedAttempt1;
      if (summary.selectedAttempt2 !== undefined) completion.selectedAttempt2 = summary.selectedAttempt2;
      logger?.info(`${eventPrefix}_completed`, completion);
      await reportProgress({
        phase: attempt === 2 ? "retry_batch_completed" : "batch_completed",
        pageNumber: page.pageNumber,
        batchIndex: batchIndex + 1,
        batchCount,
        attempt,
        processedCandidates: processedCandidates + batch.length,
        totalCandidates,
        elapsedMs: Date.now() - startedAt
      });
      await flush();
      return { response };
    };

    let firstPassProcessed = 0;
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const result = await runBatch(batch, batchIndex, batches.length, 1, firstPassProcessed, tiles.length, undefined, (response) => {
        let classified = 0;
        for (const tile of batch) {
          const answer = parseResponseAnswer(response, questionId(tile));
          const decision = evaluateAnswer(page, tile, activeItems, answer, this.settings.autoAcceptMinConfidence, this.settings.autoAcceptMinProbability);
          firstDecisions.set(tile.id, decision);
          finalDecisions.set(tile.id, decision);
          if (decision.candidate?.itemId) classified += 1;
        }
        return { classified };
      });
      firstPassProcessed += batch.length;
      if (result.error) firstBatchError ||= result.error;
    }

    const retryTiles = tiles.filter((tile) => {
      const decision = firstDecisions.get(tile.id);
      return Boolean(decision && !decision.autoAccepted);
    });
    const retryBatches = chunk(retryTiles, batchSize);
    let retryProcessed = 0;
    let selectedAttempt1 = 0;
    let selectedAttempt2 = 0;
    let retryChangedChoices = 0;
    let retryImprovedScores = 0;
    let retryTiedScores = 0;
    let retryLowerScores = 0;
    let retryAutoAccepted = 0;
    for (let batchIndex = 0; batchIndex < retryBatches.length; batchIndex += 1) {
      const batch = retryBatches[batchIndex];
      const retryByCandidate = new Map(batch.map((tile) => [tile.id, retryContext(firstDecisions.get(tile.id)!)] as const));
      const result = await runBatch(batch, batchIndex, retryBatches.length, 2, retryProcessed, retryTiles.length, retryByCandidate, (response) => {
        let classified = 0;
        let batchSelectedAttempt1 = 0;
        let batchSelectedAttempt2 = 0;
        for (const tile of batch) {
          const first = firstDecisions.get(tile.id)!;
          const answer = parseResponseAnswer(response, questionId(tile));
          const second = evaluateAnswer(page, tile, activeItems, answer, this.settings.autoAcceptMinConfidence, this.settings.autoAcceptMinProbability);
          const selected = selectBestDecision(first, second);
          if (second.choice !== first.choice) retryChangedChoices += 1;
          if (second.score > first.score) retryImprovedScores += 1;
          else if (second.score === first.score) retryTiedScores += 1;
          else retryLowerScores += 1;
          if (second.autoAccepted) retryAutoAccepted += 1;
          if (selected.decision.candidate) {
            selected.decision.candidate.evidence = {
              ...selected.decision.candidate.evidence,
              reason: `${selected.decision.candidate.evidence.reason} Melhor saída entre duas avaliações: tentativa ${selected.attempt} de 2.`,
              jevAttempts: [attemptAudit(first, 1), attemptAudit(second, 2)],
              jevSelectedAttempt: selected.attempt
            };
            finalDecisions.set(tile.id, selected.decision);
          } else {
            finalDecisions.delete(tile.id);
          }
          if (selected.decision.candidate?.itemId) classified += 1;
          if (selected.attempt === 1) batchSelectedAttempt1 += 1;
          else batchSelectedAttempt2 += 1;
        }
        selectedAttempt1 += batchSelectedAttempt1;
        selectedAttempt2 += batchSelectedAttempt2;
        return { classified, selectedAttempt1: batchSelectedAttempt1, selectedAttempt2: batchSelectedAttempt2 };
      });
      retryProcessed += batch.length;
      if (result.error) {
        // Keep the first response when the bounded enrichment retry fails.
        for (const tile of batch) {
          const first = firstDecisions.get(tile.id);
          if (first?.candidate) {
            first.candidate.evidence = {
              ...first.candidate.evidence,
              jevAttempts: [attemptAudit(first, 1)],
              jevSelectedAttempt: 1
            };
            finalDecisions.set(tile.id, first);
          }
        }
      }
    }

    for (const [candidateId, decision] of firstDecisions) {
      if (!retryTiles.some((tile) => tile.id === candidateId) && decision.candidate) {
        decision.candidate.evidence = {
          ...decision.candidate.evidence,
          jevAttempts: [attemptAudit(decision, 1)],
          jevSelectedAttempt: 1
        };
      }
    }

    const results = tiles.flatMap((tile) => {
      const candidate = finalDecisions.get(tile.id)?.candidate;
      return candidate ? [candidate] : [];
    });
    if (results.length === 0 && firstBatchError) throw firstBatchError;
    logger?.info("jev_retry_round_completed", {
      page: page.pageNumber,
      firstPassCandidates: tiles.length,
      retryCandidates: retryTiles.length,
      selectedAttempt1,
      selectedAttempt2,
      retryChangedChoices,
      retryImprovedScores,
      retryTiedScores,
      retryLowerScores,
      retryAutoAccepted,
      classified: results.filter((candidate) => Boolean(candidate.itemId)).length
    });
    await flush();
    return results;
  }

  private async request(body: Record<string, unknown>): Promise<JevResponse> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= MAX_TRANSPORT_RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.settings.timeoutMs);
      let response: Response;
      try {
        response = await fetch(this.settings.endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.settings.apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (error) {
        clearTimeout(timer);
        const message = error instanceof Error && error.name === "AbortError"
          ? "Jev excedeu o tempo limite configurado"
          : "Jev não pôde ser alcançado";
        lastError = new Error(message);
        if (attempt < MAX_TRANSPORT_RETRIES) {
          await wait(Math.min(8_000, 750 * (2 ** attempt)));
          continue;
        }
        throw lastError;
      }
      clearTimeout(timer);
      let payload: JevResponse & { error?: unknown };
      try { payload = await response.json() as typeof payload; }
      catch { payload = {}; }
      if (response.ok && payload && payload.answers && typeof payload.answers === "object") return payload;
      const retryable = response.status === 408 || response.status === 409 || response.status === 425 || response.status === 429 || response.status >= 500;
      const detail = typeof payload.error === "string" ? payload.error.slice(0, 180) : "";
      lastError = new Error(`TypeSafe API respondeu HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
      if (retryable && attempt < MAX_TRANSPORT_RETRIES) {
        await wait(retryDelay(response, attempt));
        continue;
      }
      throw lastError;
    }
    throw lastError || new Error("Falha ao consultar Jev");
  }
}
