import { readFile } from "node:fs/promises";
import path from "node:path";
import { CatalogItem, Confidence, Finding, PipelinePage, VisionTile } from "./types";

export type VisionCandidate = Omit<Finding, "id" | "analysisId" | "sheetId" | "reviewStatus"> & { pageNumber: number };

type MuseConfig = {
  enabled: boolean;
  baseUrl: string;
  apiKey?: string;
  model: string;
};

export type ReferenceImage = { page: number; path: string; itemIds?: string[] };

// Keep each multimodal decision small enough that the model can compare the
// candidate images without losing the individual project-legend references.
// The page-level loop remains bounded, so a multi-page PDF does not create an
// unbounded burst of requests.
const MUSE_BATCH_SIZE = 4;
const MUSE_BATCH_CONCURRENCY = 4;

function parseJsonContent(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(cleaned); } catch { return undefined; }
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
  if (typeof candidate.itemId !== "string" || !activeIds.has(candidate.itemId)) return undefined;
  const candidateId = typeof candidate.candidateId === "string" ? candidate.candidateId : undefined;
  const tile = candidateId ? tiles.get(candidateId) : fallbackTile;
  if (!tile) return undefined;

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
    itemId: candidate.itemId,
    bbox: { x, y, width, height, coordinateSpace: "normalized" },
    source: "muse",
    confidence,
    evidence: {
      source: "muse",
      reason: typeof candidate.reason === "string" ? candidate.reason : "Sugestão visual do modelo Muse Spark 1.3",
      rawScore: typeof candidate.rawScore === "number" ? candidate.rawScore : undefined,
      tileId: tile.id,
      candidateId: tile.candidateBbox ? tile.id : candidateId,
      candidateKind: tile.candidateKind,
      candidateFamily: tile.candidateFamily,
      anchorText: tile.anchorText,
      nearbyCodeTexts: tile.nearbyCodeTexts,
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

  async detect(page: PipelinePage, activeItems: CatalogItem[], references: ReferenceImage[] = []): Promise<VisionCandidate[]> {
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
    const groups = new Map<string, VisionTile[]>();
    for (const tile of tiles) {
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
    for (let index = 0; index < batches.length; index += MUSE_BATCH_CONCURRENCY) {
      const batch = batches.slice(index, index + MUSE_BATCH_CONCURRENCY);
      settled.push(...await Promise.allSettled(batch.map((candidateBatch) => this.detectBatch(page, candidateBatch, activeItems, activeIds, referenceImages, projectLegendItems, projectLegendImage))));
    }
    const results = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const firstError = settled.find((result): result is PromiseRejectedResult => result.status === "rejected")?.reason;
    const normalizedError = firstError instanceof Error ? firstError : firstError ? new Error("erro desconhecido") : undefined;
    if (results.length === 0 && normalizedError) throw normalizedError;
    return results;
  }

  private async detectBatch(
    page: PipelinePage,
    tiles: VisionTile[],
    activeItems: CatalogItem[],
    activeIds: Set<string>,
    referenceImages: LoadedReference[],
    projectLegendItems: LoadedProjectLegend[],
    projectLegendImage?: string
  ): Promise<VisionCandidate[]> {
    const referencePages = [...new Set(tiles.flatMap((tile) => tile.referencePages || []))];
    const tileReferences = referencePages.length
      ? referenceImages.filter((reference) => referencePages.includes(reference.page))
      : referenceImages;
    const scopedItems = tileReferences.length > 0 && referencePages.length
      ? activeItems.filter((item) => item.referencePage === undefined || referencePages.includes(item.referencePage))
      : activeItems;
    const guideItems = scopedItems.length > 0 ? scopedItems : activeItems;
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
      "Marque somente fichas em que exista um símbolo visualmente identificável. Se a ficha mostrar apenas texto, parte de uma linha ou uma forma ambígua, omita-a. Não transforme um rótulo isolado em símbolo.",
      "Cada ficha pode trazer duas imagens: a primeira mostra o contexto e a segunda é uma aproximação do mesmo candidato. Use as duas juntas; a aproximação existe para preservar traços pequenos e preenchimentos.",
      "A posição já foi determinada pelo detector local. Não retorne bbox: isso evita que um palpite de localização do modelo desloque a marcação na planta.",
      "Retorne exclusivamente JSON no formato {\"findings\":[{\"candidateId\":\"ID_DA_FICHA\",\"itemId\":\"ID_EXATO\",\"confidence\":\"alta|media|baixa\",\"reason\":\"...\"}] }.",
      "Inclua no máximo uma classificação para cada candidato e copie o candidateId exatamente como foi fornecido.",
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
    const referenceItemIds = new Set(tileReferences.flatMap((reference) => reference.itemIds));
    const relevantLegendItems = projectLegendItems.filter((reference) => referenceItemIds.size > 0
      ? referenceItemIds.has(reference.itemId)
      : guideItems.some((item) => item.id === reference.itemId));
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
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      let response: Response;
      try {
        response = await fetch(`${this.settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.settings.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: this.settings.model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content }]
          }),
          signal: controller.signal
        });
      } catch (error) {
        throw new Error(transportErrorMessage(error));
      }
      let payload: Record<string, unknown>;
      try {
        payload = await response.json() as Record<string, unknown>;
      } catch {
        throw new Error(`Muse respondeu HTTP ${response.status} com um corpo inválido`);
      }
      if (!response.ok) throw new Error(httpErrorMessage(response.status, payload));
      const choices = payload.choices as Array<Record<string, unknown>> | undefined;
      const responseContent = choices?.[0]?.message && (choices[0].message as Record<string, unknown>).content;
      const parsed = parseJsonContent(responseContent) as { findings?: unknown[] } | undefined;
      const tilesById = new Map(tiles.map((tile) => [tile.id, tile]));
      const fallbackTile = tiles.length === 1 ? tiles[0] : undefined;
      return (parsed?.findings || [])
        .map((candidate) => validCandidate(candidate, page.pageNumber, scopedIds.size > 0 ? scopedIds : activeIds, tilesById, fallbackTile))
        .filter((candidate): candidate is VisionCandidate => Boolean(candidate));
    } finally {
      clearTimeout(timeout);
    }
  }
}
