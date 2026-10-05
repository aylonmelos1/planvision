import { JevConfig, JevSystemOneProvider } from "../../adapters/ai/jev";
import { Catalog, CatalogItem, PipelinePage, VisionTile } from "../../domain/types";
import { findCatalogMatches, normalizeText } from "../../infrastructure/catalog";
import { CandidateComparisonInput, LibraryListInput } from "./schemas";

export type LibraryItemSummary = Pick<CatalogItem,
  "id" | "name" | "category" | "measurementType" | "aliases" | "description" | "visualDescription" | "visualProfile"
>;

export type CandidateComparisonResult = {
  catalogVersion: string;
  decision: "suggestion" | "abstain";
  item: Pick<LibraryItemSummary, "id" | "name" | "category" | "measurementType"> | null;
  modelChoice: string;
  score: number | null;
  scoreMeaning: "probabilidade estimada pelo Jev; não calibrada";
  confidence: number | null;
  confidenceMeaning: "confiança declarada pelo Jev; estimativa, não acurácia";
  justification: string;
  manual_review: true;
  abstained: boolean;
};

export function listLibrary(catalog: Catalog, input: LibraryListInput): {
  catalogVersion: string;
  items: LibraryItemSummary[];
  total: number;
} {
  let items = input.query
    ? findCatalogMatches(input.query, catalog)
    : [...catalog.items];
  if (input.category) {
    const category = normalizeText(input.category);
    items = items.filter((item) => normalizeText(item.category).includes(category));
  }
  if (input.measurementType) items = items.filter((item) => item.measurementType === input.measurementType);
  items = items.sort((left, right) => left.category.localeCompare(right.category, "pt-BR")
    || left.name.localeCompare(right.name, "pt-BR") || left.id.localeCompare(right.id));
  const total = items.length;
  return {
    catalogVersion: catalog.version,
    total,
    items: items.slice(0, input.limit).map((item) => ({
      id: item.id,
      name: item.name,
      category: item.category,
      measurementType: item.measurementType,
      aliases: [...item.aliases],
      description: item.description?.slice(0, 800),
      visualDescription: item.visualDescription?.slice(0, 800),
      visualProfile: item.visualProfile
    }))
  };
}

function emptyTile(input: CandidateComparisonInput): VisionTile {
  return {
    // The Jev adapter consumes text and never reads this placeholder path.
    // MCP input schemas do not accept filesystem paths.
    id: "mcp-candidate",
    path: "",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    candidateKind: input.candidateKind,
    candidateFamily: input.candidateFamily,
    anchorText: input.anchorText,
    nearbyCodeTexts: input.nearbyCodeTexts,
    shapeDescription: input.shapeDescription,
    visualProfile: input.visualProfile,
    spatialTextRelations: input.spatialTextRelations,
    expandedShapeDescription: input.expandedShapeDescription,
    retrySpatialTextRelations: input.retrySpatialTextRelations,
    colorSignal: input.colorSignal
  };
}

function pageFor(input: CandidateComparisonInput, tile: VisionTile): PipelinePage {
  return {
    pageNumber: input.pageNumber,
    widthPt: 0,
    heightPt: 0,
    rotation: 0,
    sheetType: "unknown",
    name: "Candidato MCP",
    text: "",
    excludedRegions: [],
    projectLegendItems: [],
    visionTiles: [tile]
  };
}

function selectedDecision(result: Awaited<ReturnType<JevSystemOneProvider["detect"]>>[number] | undefined, catalog: Catalog): CandidateComparisonResult {
  const choice = result?.evidence.jevChoice;
  const chosenItem = choice && choice !== "manual_review"
    ? catalog.items.find((item) => item.id === choice)
    : undefined;
  const selectedAttemptNumber = result?.evidence.jevSelectedAttempt;
  const selectedAttempt = result?.evidence.jevAttempts?.find((attempt) => attempt.attempt === selectedAttemptNumber)
    || result?.evidence.jevAttempts?.at(-1);
  const item = chosenItem ? {
    id: chosenItem.id,
    name: chosenItem.name,
    category: chosenItem.category,
    measurementType: chosenItem.measurementType
  } : null;

  return {
    catalogVersion: catalog.version,
    decision: item ? "suggestion" : "abstain",
    item,
    modelChoice: chosenItem?.id || "manual_review",
    score: item ? selectedAttempt?.choiceProbability ?? result?.evidence.rawScore ?? null : null,
    scoreMeaning: "probabilidade estimada pelo Jev; não calibrada",
    confidence: selectedAttempt?.modelConfidence ?? result?.evidence.modelConfidence ?? null,
    confidenceMeaning: "confiança declarada pelo Jev; estimativa, não acurácia",
    justification: result?.evidence.reason || "Jev não apresentou correspondência sustentada; encaminhar para revisão manual.",
    manual_review: true,
    abstained: !item
  };
}

export async function compareTextCandidate(
  catalog: Catalog,
  input: CandidateComparisonInput,
  settings: JevConfig
): Promise<CandidateComparisonResult> {
  const tile = emptyTile(input);
  const page = pageFor(input, tile);
  const provider = new JevSystemOneProvider({
    ...settings,
    // This MCP is advisory. Its result always asks for human review, even
    // when the pipeline's configured automatic-accept thresholds are lower.
    autoAcceptMinConfidence: 1,
    autoAcceptMinProbability: 1
  });
  const candidates = await provider.detect(page, catalog.items);
  return selectedDecision(candidates[0], catalog);
}
