import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { BBox, CandidateAlternative, CatalogItem, Confidence, Evidence, PipelinePage, VisionTile } from "./types";
import type { LoggerLike } from "./logger";

export type VisionCandidate = {
  pageNumber: number;
  candidateId: string;
  itemId?: string;
  alternatives: CandidateAlternative[];
  bbox: BBox;
  contextBbox?: BBox;
  source: "muse" | "jev";
  confidence: Confidence;
  evidence: {
    source: "muse" | "jev";
    reason: string;
    rawScore?: number;
    tileId?: string;
    candidateId?: string;
    candidateKind?: VisionTile["candidateKind"];
    candidateFamily?: VisionTile["candidateFamily"];
    anchorText?: string;
    nearbyCodeTexts?: string[];
    shapeDescription?: string;
    spatialTextRelations?: VisionTile["spatialTextRelations"];
    expandedShapeDescription?: string;
    retrySpatialTextRelations?: VisionTile["retrySpatialTextRelations"];
    jevAttempts?: Evidence["jevAttempts"];
    jevSelectedAttempt?: Evidence["jevSelectedAttempt"];
    colorSignal?: VisionTile["colorSignal"];
    redRatio?: number;
    greenRatio?: number;
    cropScale?: number;
    detailScale?: number;
    modelConfidence?: number;
    confidenceScore?: number;
    visualSimilarity?: number;
    visualEmbeddingMethod?: string;
    visualScoreType?: string;
    visualMatches?: VisionTile["visualMatches"];
    visualMatchMargin?: number;
  };
};

export type MuseConfig = {
  enabled: boolean;
  baseUrl: string;
  apiKey?: string;
  model: string;
  cacheDir?: string;
};

export function museConfigurationError(settings: MuseConfig): string | undefined {
  if (!settings.apiKey) return "MUSE_API_KEY não configurada";
  if (!settings.model.trim()) return "MUSE_MODEL não configurado";
  try {
    const url = new URL(settings.baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "MUSE_BASE_URL precisa usar HTTP ou HTTPS";
  } catch {
    return "MUSE_BASE_URL não é uma URL válida";
  }
  return undefined;
}

export type ReferenceImage = { page: number; path: string; itemIds?: string[] };
export type TraceFlush = () => Promise<void>;

// Keep each multimodal decision small enough that the model can compare the
// candidate images without losing the individual project-legend references.
// The page-level loop remains bounded, so a multi-page PDF does not create an
// unbounded burst of requests. Two concurrent calls leave room for ordinary
// API rate limits; transient 429/5xx responses are retried below.
const MUSE_BATCH_SIZE = 4;
const MUSE_BATCH_CONCURRENCY = 2;
const MUSE_MAX_RETRIES = 2;

function parseJsonContent(value: unknown): unknown {
  if (Array.isArray(value)) {
    const text = value.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") return (part as Record<string, unknown>).text;
      return "";
    }).join("");
    return parseJsonContent(text);
  }
  if (typeof value !== "string") return value;
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(cleaned); } catch { return undefined; }
}

function responseFindings(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.findings)) return record.findings;
  if (Array.isArray(record.candidates)) return record.candidates;
  return [];
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  const seconds = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(8_000, Math.max(250, Math.round(seconds * 1000)));
  return Math.min(8_000, 750 * (2 ** attempt));
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isConfidence(value: unknown): value is Confidence {
  return value === "alta" || value === "media" || value === "baixa";
}

function safeErrorMessage(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return message
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/LLM[A-Za-z0-9_|-]+/g, "<redacted>")
    .slice(0, 300);
}

function transportErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "Muse excedeu o tempo limite de 120 segundos";
  const cause = error && typeof error === "object" ? (error as Record<string, unknown>).cause : undefined;
  const causeRecord = cause && typeof cause === "object" ? cause as Record<string, unknown> : undefined;
  const code = typeof causeRecord?.code === "string" ? causeRecord.code : undefined;
  const hostname = typeof causeRecord?.hostname === "string" ? causeRecord.hostname : undefined;
  if (code || hostname) return `Muse não pôde ser alcançado${code || hostname ? ` (${[code, hostname].filter(Boolean).join(" / ")})` : ""}`;
  return `Muse não pôde ser alcançado: ${safeErrorMessage(error)}`;
}

function httpErrorMessage(status: number, payload: Record<string, unknown>): string {
  const error = payload.error;
  const detail = error && typeof error === "object"
    ? (error as Record<string, unknown>).message || (error as Record<string, unknown>).type || (error as Record<string, unknown>).code
    : error;
  const suffix = detail ? `: ${safeErrorMessage(detail)}` : "";
  return `Muse respondeu HTTP ${status}${suffix}`;
}

function normalizedBbox(value: unknown): BBoxLike | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const values = [candidate.x, candidate.y, candidate.width, candidate.height];
  if (!values.every((number) => typeof number === "number" && Number.isFinite(number))) return undefined;
  if (!values.every((number) => Number(number) >= 0 && Number(number) <= 1)) return undefined;
  const x = Number(candidate.x);
  const y = Number(candidate.y);
  const width = Number(candidate.width);
  const height = Number(candidate.height);
  if (width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) return undefined;
  return { x, y, width, height, coordinateSpace: "normalized" };
}

function validAlternatives(value: unknown, activeIds: Set<string>): CandidateAlternative[] {
  if (!Array.isArray(value)) return [];
  const alternatives: CandidateAlternative[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.itemId !== "string" || !activeIds.has(candidate.itemId)) continue;
    alternatives.push({
      itemId: candidate.itemId,
      confidence: isConfidence(candidate.confidence) ? candidate.confidence : "baixa",
      reason: typeof candidate.reason === "string" ? candidate.reason.slice(0, 300) : undefined
    });
    if (alternatives.length >= 3) break;
  }
  return alternatives;
}

type BBoxLike = {
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "normalized";
};

function validCandidate(
  value: unknown,
  pageNumber: number,
  activeIds: Set<string>,
  tiles: Map<string, VisionTile>,
  fallbackTile?: VisionTile
): VisionCandidate | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const candidateId = typeof candidate.candidateId === "string" ? candidate.candidateId : fallbackTile?.id;
  const tile = candidateId ? tiles.get(candidateId) || (fallbackTile?.id === candidateId ? fallbackTile : undefined) : fallbackTile;
  if (!tile) return undefined;
  const itemId = typeof candidate.itemId === "string" && activeIds.has(candidate.itemId) ? candidate.itemId : undefined;
  const alternatives = validAlternatives(candidate.alternatives, activeIds);
  if (!itemId && alternatives.length === 0) return undefined;

  // In candidate mode the local detector owns the position.  A model bbox is
  // still accepted for the legacy/fallback grid, but it cannot override the
  // deterministic box attached to an individual candidate.
  const targetBbox = tile.candidateBbox || normalizedBbox(candidate.bbox);
  if (!targetBbox) return undefined;
  const localBbox = tile.candidateBbox ? undefined : normalizedBbox(candidate.bbox);
  const x = localBbox ? tile.x + localBbox.x * tile.width : targetBbox.x;
  const y = localBbox ? tile.y + localBbox.y * tile.height : targetBbox.y;
  const width = localBbox ? localBbox.width * tile.width : targetBbox.width;
  const height = localBbox ? localBbox.height * tile.height : targetBbox.height;
  if (x + width > 1.001 || y + height > 1.001 || width <= 0 || height <= 0) return undefined;
  const modelConfidence = isConfidence(candidate.confidence) ? candidate.confidence : "baixa";
  // A Muse-only answer has no independent confirmation. Keep it reviewable
  // even when the model overstates its own certainty; vector+Muse merging can
  // still retain a corroborated confidence later in the pipeline.
  const confidence = modelConfidence === "alta" ? "media" : modelConfidence;
  return {
    pageNumber,
    candidateId: tile.id,
    itemId,
    alternatives,
    bbox: { x, y, width, height, coordinateSpace: "normalized" },
    contextBbox: { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" },
    source: "muse",
    confidence,
    evidence: {
      source: "muse",
      reason: typeof candidate.reason === "string" ? candidate.reason : "Sugestão visual do modelo Muse Spark 1.3",
      rawScore: typeof candidate.rawScore === "number" ? candidate.rawScore : undefined,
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
      detailScale: tile.detailScale
    }
  };
}

function unclassifiedCandidate(pageNumber: number, tile: VisionTile): VisionCandidate {
  const bbox = tile.candidateBbox || { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" as const };
  return {
    pageNumber,
    candidateId: tile.id,
    alternatives: [],
    bbox,
    contextBbox: { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" },
    source: "muse",
    confidence: "baixa",
    evidence: {
      source: "muse",
      reason: "O Muse não conseguiu classificar este candidato; confira o símbolo na planta ampliada.",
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
      detailScale: tile.detailScale
    }
  };
}

type LoadedReference = { page: number; itemIds: string[]; image: string };
type LoadedProjectLegend = { itemId: string; image: string };

export class MuseSparkProvider {
  public constructor(private readonly settings: MuseConfig) {}

  async detect(
    page: PipelinePage,
    activeItems: CatalogItem[],
    references: ReferenceImage[] = [],
    logger?: LoggerLike,
    flushTrace?: TraceFlush,
    resolvedCandidateIds: Set<string> = new Set()
  ): Promise<VisionCandidate[]> {
    if (!this.settings.apiKey) throw new Error("MUSE_API_KEY não configurada");
    const fullPath = page.previewPath;
    if (!fullPath) return [];

    const referenceImages: LoadedReference[] = await Promise.all(references.map(async (reference) => ({
      page: reference.page,
      itemIds: reference.itemIds || [],
      image: (await readFile(path.resolve(reference.path))).toString("base64")
    })));
    const projectLegendItems: LoadedProjectLegend[] = await Promise.all((page.projectLegendItems || []).map(async (reference) => ({
      itemId: reference.itemId,
      image: (await readFile(path.resolve(reference.path))).toString("base64")
    })));
    const projectLegendImage = projectLegendItems.length === 0 && page.projectLegendPath
      ? (await readFile(path.resolve(page.projectLegendPath))).toString("base64")
      : undefined;
    const tiles = page.visionTiles?.length
      ? page.visionTiles
      : [{ id: `p${String(page.pageNumber).padStart(3, "0")}-full`, path: fullPath, x: 0, y: 0, width: 1, height: 1 } satisfies VisionTile];
    const activeIds = new Set(activeItems.map((item) => item.id));
    const modelTiles = tiles.filter((tile) => !resolvedCandidateIds.has(tile.id));
    if (modelTiles.length !== tiles.length) {
      logger?.info("muse_local_candidates_skipped", {
        page: page.pageNumber,
        totalCandidates: tiles.length,
        skippedCandidates: tiles.length - modelTiles.length,
        unresolvedCandidates: modelTiles.length
      });
    }
    if (modelTiles.length === 0) return [];
    const groups = new Map<string, VisionTile[]>();
    for (const tile of modelTiles) {
      const key = tile.candidateFamily || (tile.referencePages || []).join(",");
      groups.set(key, [...(groups.get(key) || []), tile]);
    }
    const batches: VisionTile[][] = [];
    for (const group of groups.values()) {
      for (let index = 0; index < group.length; index += MUSE_BATCH_SIZE) {
        batches.push(group.slice(index, index + MUSE_BATCH_SIZE));
      }
    }
    const settled: PromiseSettledResult<VisionCandidate[]>[] = [];
    const flush = async (): Promise<void> => {
      try { await flushTrace?.(); } catch { /* diagnóstico nunca pode interromper a análise */ }
    };
    for (let index = 0; index < batches.length; index += MUSE_BATCH_CONCURRENCY) {
      const batch = batches.slice(index, index + MUSE_BATCH_CONCURRENCY);
      settled.push(...await Promise.allSettled(batch.map(async (candidateBatch, offset) => {
        const batchIndex = index + offset + 1;
        const startedAt = Date.now();
        logger?.info("muse_batch_started", { page: page.pageNumber, batchIndex, batchCount: batches.length, candidates: candidateBatch.length });
        await flush();
        const heartbeat = setInterval(() => {
          logger?.info("muse_batch_heartbeat", { page: page.pageNumber, batchIndex, batchCount: batches.length, elapsedMs: Date.now() - startedAt });
          void flush();
        }, 15_000);
        try {
          const result = await this.detectBatch(page, candidateBatch, activeItems, activeIds, referenceImages, projectLegendItems, projectLegendImage, logger);
          logger?.info("muse_batch_completed", { page: page.pageNumber, batchIndex, durationMs: Date.now() - startedAt, decisions: result.length, classified: result.filter((candidate) => candidate.itemId).length });
          await flush();
          return result;
        } catch (error) {
          logger?.warn("muse_batch_failed", { page: page.pageNumber, batchIndex, durationMs: Date.now() - startedAt, message: error instanceof Error ? error.message : "erro desconhecido" });
          await flush();
          throw error;
        } finally {
          clearInterval(heartbeat);
        }
      })));
    }
    const results = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const firstError = settled.find((result): result is PromiseRejectedResult => result.status === "rejected")?.reason;
    const normalizedError = firstError instanceof Error ? firstError : firstError ? new Error("erro desconhecido") : undefined;
    if (results.length === 0 && normalizedError) throw normalizedError;
    const classifiedIds = new Set(results.map((result) => result.candidateId));
    return [...results, ...modelTiles.filter((tile) => !classifiedIds.has(tile.id)).map((tile) => unclassifiedCandidate(page.pageNumber, tile))];
  }

  private async detectBatch(
    page: PipelinePage,
    tiles: VisionTile[],
    activeItems: CatalogItem[],
    activeIds: Set<string>,
    referenceImages: LoadedReference[],
    projectLegendItems: LoadedProjectLegend[],
    projectLegendImage?: string,
    logger?: LoggerLike
  ): Promise<VisionCandidate[]> {
    // The E/S/HID prefix is a project label, not an IT4 page/category. In the
    // sample plant, for example, E1/E2 are close to alarm and emergency-light
    // symbols; restricting E to one guessed IT4 page makes the correct class
    // impossible to return. Keep every active item in the closed guide and
    // use the project legend rows to narrow the visual comparison instead.
    const tileReferences = referenceImages;
    const guideItems = activeItems;
    const scopedIds = new Set(guideItems.map((item) => item.id));
    const itemGuide = guideItems.map((item) => {
      const aliases = item.aliases.length > 0 ? `; apelidos: ${item.aliases.join(", ")}` : "";
      return `ID EXATO: ${item.id} | nome: ${item.name} | tipo: ${item.measurementType}${aliases}`;
    }).join("\n");
    const referenceGuide = (itemIds: string[]): string => itemIds
      .map((itemId) => guideItems.find((item) => item.id === itemId))
      .filter((item): item is CatalogItem => Boolean(item))
      .map((item) => `${item.id} (${item.name})`)
      .join(", ");
    const candidateGuide = tiles.map((tile) => [
      `CANDIDATO ${tile.id}`,
      `tipo de medida: ${tile.candidateKind || "unknown"}`,
      tile.anchorText ? `rótulo próximo: ${tile.anchorText}` : "sem rótulo próximo",
      tile.nearbyCodeTexts && tile.nearbyCodeTexts.length > 0 ? `todos os rótulos próximos: ${tile.nearbyCodeTexts.join(", ")}` : "sem outros rótulos próximos",
      tile.colorSignal ? `sinais de cor detectados: ${tile.colorSignal}` : "sem sinal de cor detectado",
      "a posição já foi calculada pelo detector local"
    ].join(" | ")).join("\n");
    const prompt = [
      "Você é um assistente de quantificação de símbolos de segurança contra incêndio em uma planta PPCI.",
      `As imagens seguintes são ${tiles.length} fichas de candidatos independentes da prancha ${page.pageNumber}. Cada ficha começa com o seu ID e a imagem imediatamente seguinte corresponde somente a esse ID.`,
      "Analise o símbolo vermelho ou colorido no centro de cada ficha, usando o pequeno contexto da planta para entender a orientação. Ignore legenda, detalhes, carimbo, quadro de notas e textos fora da ficha.",
      "Quando houver um contorno ciano, ele é somente a indicação visual do candidato calculado pelo sistema; não é um símbolo da planta e não deve ser classificado.",
      "Neste projeto, os elementos de segurança contra incêndio costumam ser desenhados em vermelho; alguns símbolos também têm preenchimento verde. Use essas cores apenas como pistas de localização, nunca como identidade do item.",
      "A correspondência deve começar pela linha individual da legenda visual desta própria planta e ser validada pelo formato da referência IT4. Não use posição, ordem da legenda, cor ou proximidade do texto para adivinhar o item.",
      "Cada ficha é um candidato físico independente. Nunca agrupe duas fichas vizinhas em um quadrante e nunca deixe que um detector, luminária ou acionador absorva as sinalizações E1, E2, E9 ou S1, S2, S3 próximas.",
      "Marque somente fichas em que exista um símbolo visualmente identificável. Se a ficha mostrar apenas texto, parte de uma linha ou uma forma ambígua, retorne alternatives com as opções possíveis; não transforme um rótulo isolado em símbolo.",
      "Cada ficha pode trazer duas imagens: a primeira mostra o contexto e a segunda é uma aproximação do mesmo candidato. Use as duas juntas; a aproximação existe para preservar traços pequenos e preenchimentos.",
      "A posição já foi determinada pelo detector local. Não retorne bbox: isso evita que um palpite de localização do modelo desloque a marcação na planta.",
      "Retorne exclusivamente JSON no formato {\"findings\":[{\"candidateId\":\"ID_DA_FICHA\",\"itemId\":\"ID_EXATO\",\"alternatives\":[{\"itemId\":\"OUTRO_ID_POSSIVEL\",\"confidence\":\"media\",\"reason\":\"...\"}],\"confidence\":\"alta|media|baixa\",\"reason\":\"...\"}] }.",
      "Inclua no máximo uma classificação para cada candidato e copie o candidateId exatamente como foi fornecido. Se não houver segurança para uma única classe, omita itemId e retorne até três alternatives; o sistema deixará o candidato para conferência e não o contará automaticamente.",
      "Itens lineares/área devem ser marcados apenas como sugestão para revisão. Use exatamente um itemId permitido, copiando o ID sem alterá-lo.",
      `Fichas a analisar:\n${candidateGuide}`,
      `Itens permitidos na legenda ativa:\n${itemGuide}`,
      tileReferences.length > 0 && projectLegendItems.length === 0 && !projectLegendImage
        ? "As imagens seguintes são referências da IT4. Cada texto antes da imagem informa quais IDs aparecem naquela página; não associe um símbolo a outro ID da mesma página. Conte ocorrências somente nas fichas da planta."
        : projectLegendItems.length > 0 || projectLegendImage
          ? "A legenda visual da própria planta é a referência visual principal deste lote; a lista fechada de IDs evita criar itens fora do escopo. Conte ocorrências somente nas fichas da planta."
        : "Não há imagens de referência IT4 disponíveis; seja conservador e retorne somente formas inequívocas."
    ].join("\n\n");
    const images = await Promise.all(tiles.map(async (tile) => ({
      tile,
      image: (await readFile(path.resolve(tile.path))).toString("base64"),
      detailImage: tile.detailPath && (await readFile(path.resolve(tile.detailPath))).toString("base64")
    })));
    const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
    for (const { tile, image, detailImage } of images) {
      content.push({
        type: "text",
        text: `CANDIDATO ${tile.id}. A imagem seguinte é a visão de contexto deste candidato. ${tile.candidateKind === "line_area" ? "É uma possível representação linear/área; se identificada, mantenha como sugestão para revisão." : "A caixa calculada ao redor do sinal colorido é a posição desta ficha."}`
      });
      content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } });
      if (detailImage) {
        content.push({ type: "text", text: `CANDIDATO ${tile.id}. A imagem seguinte é a aproximação do mesmo símbolo; não é um segundo candidato e não deve gerar uma segunda ocorrência.` });
        content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${detailImage}`, detail: "high" } });
      }
    }
    // Project legend rows are already limited to the active catalog scope by
    // the PDF worker. Sending all of those rows is safer than filtering by a
    // guessed code-family/page relationship and is still much smaller than
    // sending the whole IT4 document.
    const relevantLegendItems = projectLegendItems.filter((reference) => guideItems.some((item) => item.id === reference.itemId));
    if (relevantLegendItems.length > 0) {
      content.push({ type: "text", text: "Linhas individuais da legenda visual da própria planta. Use-as para corresponder a forma do símbolo; não conte estas imagens." });
      for (const reference of relevantLegendItems) {
        content.push({ type: "text", text: `Legenda do item permitido ${reference.itemId}.` });
        content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${reference.image}`, detail: "high" } });
      }
    } else if (projectLegendImage) {
      content.push({ type: "text", text: "Legenda visual da própria planta. Use-a para confirmar a correspondência; não conte os símbolos desta legenda como ocorrências." });
      content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${projectLegendImage}`, detail: "high" } });
    }
    if (projectLegendItems.length === 0 && !projectLegendImage) {
      for (const reference of tileReferences) {
        content.push({ type: "text", text: `Página ${reference.page} da IT4. IDs referenciados nesta página: ${referenceGuide(reference.itemIds) || "não informado"}.` });
        content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${reference.image}`, detail: "high" } });
      }
    }
    const requestBody = {
      model: this.settings.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content }]
    };
    const requestJson = JSON.stringify(requestBody);
    const cachePath = this.settings.cacheDir?.trim()
      ? path.join(path.resolve(this.settings.cacheDir), `${createHash("sha256").update(requestJson).digest("hex")}.json`)
      : undefined;
    const tilesById = new Map(tiles.map((tile) => [tile.id, tile]));
    const fallbackTile = tiles.length === 1 ? tiles[0] : undefined;
    if (cachePath) {
      try {
        const cached = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, unknown>;
        if (cached.version === 1 && cached.model === this.settings.model && Array.isArray(cached.findings)) {
          const cachedResults = responseFindings(cached.findings)
            .map((candidate) => validCandidate(candidate, page.pageNumber, scopedIds.size > 0 ? scopedIds : activeIds, tilesById, fallbackTile))
            .filter((candidate): candidate is VisionCandidate => Boolean(candidate));
          logger?.info("muse_cache_hit", { page: page.pageNumber, candidates: tiles.length, decisions: cachedResults.length });
          return cachedResults;
        }
      } catch {
        // A missing or incomplete cache entry is equivalent to a cache miss.
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      let response: Response | undefined;
      let payload: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt <= MUSE_MAX_RETRIES; attempt += 1) {
        try {
          response = await fetch(`${this.settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${this.settings.apiKey}`, "Content-Type": "application/json" },
            body: requestJson,
            signal: controller.signal
          });
        } catch (error) {
          throw new Error(transportErrorMessage(error));
        }
        try {
          payload = await response.json() as Record<string, unknown>;
        } catch {
          if (retryableStatus(response.status) && attempt < MUSE_MAX_RETRIES) {
            const waitMs = retryDelay(response, attempt);
            logger?.warn("muse_request_retry", { page: page.pageNumber, candidates: tiles.length, attempt: attempt + 1, status: response.status, waitMs });
            await wait(waitMs);
            continue;
          }
          throw new Error(`Muse respondeu HTTP ${response.status} com um corpo inválido`);
        }
        if (response.ok) break;
        if (retryableStatus(response.status) && attempt < MUSE_MAX_RETRIES) {
          const waitMs = retryDelay(response, attempt);
          logger?.warn("muse_request_retry", { page: page.pageNumber, candidates: tiles.length, attempt: attempt + 1, status: response.status, waitMs });
          await wait(waitMs);
          continue;
        }
        throw new Error(httpErrorMessage(response.status, payload));
      }
      if (!response || !payload) throw new Error("Muse não retornou uma resposta válida");
      const choices = payload.choices as Array<Record<string, unknown>> | undefined;
      const responseContent = choices?.[0]?.message && (choices[0].message as Record<string, unknown>).content;
      const parsed = parseJsonContent(responseContent);
      const rawFindings = responseFindings(parsed);
      const results = rawFindings
        .map((candidate) => validCandidate(candidate, page.pageNumber, scopedIds.size > 0 ? scopedIds : activeIds, tilesById, fallbackTile))
        .filter((candidate): candidate is VisionCandidate => Boolean(candidate));
      if (cachePath) {
        try {
          await mkdir(path.dirname(cachePath), { recursive: true });
          await writeFile(cachePath, JSON.stringify({ version: 1, model: this.settings.model, findings: rawFindings }), "utf8");
        } catch (error) {
          logger?.warn("muse_cache_write_failed", { page: page.pageNumber, message: error instanceof Error ? error.message : "erro desconhecido" });
        }
      }
      return results;
    } finally {
      clearTimeout(timeout);
    }
  }
}
