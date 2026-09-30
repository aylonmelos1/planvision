import { CatalogItem, PipelinePage, SpatialTextRelation, VisionTile } from "./types";

export type ProjectCodeMatch = {
  code: string;
  itemId: string;
  itemName: string;
  association: "direct" | "partial";
  evidence: {
    codeRelation?: SpatialTextRelation;
    supportingDimension?: SpatialTextRelation;
    observedShape?: string;
    familyMatches: boolean;
  };
};

/** JSON-only handoff for a Jev decision; image files and paths are excluded. */
export type JevCandidateState = {
  schemaVersion: "planvision.jev-candidate.v5";
  task: "classify_plan_symbol";
  candidate: {
    id: string;
    pageNumber: number;
    kind?: VisionTile["candidateKind"];
    family?: VisionTile["candidateFamily"];
    anchorText?: string;
    nearbyCodeTexts: string[];
    shapeDescription?: string;
    observedFormat?: string;
    projectCodeMatch?: ProjectCodeMatch;
    spatialTextRelations: NonNullable<VisionTile["spatialTextRelations"]>;
    expandedEvidence?: {
      geometryDescription: string;
      alignedTextRelations: NonNullable<VisionTile["retrySpatialTextRelations"]>;
    };
    colorSignal?: VisionTile["colorSignal"];
  };
  visualEvidence: {
    imageSent: false;
    method?: string;
    scoreType?: string;
    matchMargin?: number;
    rankedMatches: Array<{ itemId: string; similarity: number; legendText?: string }>;
    similarityIsConfidence: false;
  };
  options: Array<{
    itemId: string;
    name: string;
    category: string;
    aliases: string[];
    measurementType: CatalogItem["measurementType"];
    similarity?: number;
    projectLegendLabel?: string;
    visualDescription?: string;
    referencePage?: number;
  }>;
  decisionRules: {
    allowedItemIds: string[];
    mayAbstain: true;
    similarityIsConfidence: false;
    instruction: string;
  };
  retry?: {
    attempt: 2;
    previousChoice: string;
    previousSuggestedItemId?: string;
    previousConfidence: number;
    previousProbability: number;
    previousAlternatives: Array<{ itemId: string; probability: number }>;
  };
};

export type JevRetryContext = NonNullable<JevCandidateState["retry"]>;

function projectCodeFamily(tile: VisionTile): "S" | "E" | undefined {
  const code = tile.anchorText?.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "").trim();
  return code && /^[SE]\d+$/.test(code) ? code[0] as "S" | "E" : undefined;
}

function itemProjectCodeFamily(item: CatalogItem): "S" | "E" | undefined {
  const idCode = item.id.match(/^sinalizacao_([se])\d+$/i)?.[1];
  if (idCode) return idCode.toUpperCase() as "S" | "E";
  for (const alias of item.aliases) {
    const aliasCode = alias.match(/(?:^|[^A-Z0-9])([SE])\s*\d+$/i)?.[1];
    if (aliasCode) return aliasCode.toUpperCase() as "S" | "E";
  }
  return undefined;
}

export function normalizeProjectCode(value: string | undefined): string | undefined {
  const normalized = value?.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "").trim();
  return normalized && /^[SE]\d+$/.test(normalized) ? normalized : undefined;
}

function isDimensionLabel(value: string): boolean {
  const number = "\\d+(?:[.,]\\d+)?";
  return new RegExp(`^${number}\\s*(?:/|x|×)\\s*${number}$`, "i").test(value.trim());
}

function hasRecognizableSignShape(tile: VisionTile): boolean {
  const shape = (tile.shapeDescription || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const redCircle = shape.includes("circulo") && (shape.includes("vermelho") || tile.colorSignal === "red" || tile.colorSignal === "red+green");
  const centerStroke = /traco (horizontal|vertical) no centro/.test(shape);
  return redCircle && centerStroke;
}

function projectCodeItem(code: string, items: CatalogItem[]): CatalogItem | undefined {
  return items.find((item) => item.category === "Sinalizações do projeto" && (
    item.id.toUpperCase() === `SINALIZACAO_${code}`
    || item.aliases.some((alias) => normalizeProjectCode(alias) === code)
  ));
}

/**
 * Connect a code printed in the PDF to its explicit project-catalog entry.
 * A direct match requires the same vector code, a recognized red sign mark,
 * and a vector dimension label spatially associated with that mark.
 */
export function matchProjectCode(tile: VisionTile, items: CatalogItem[]): ProjectCodeMatch | undefined {
  const code = normalizeProjectCode(tile.anchorText);
  if (!code) return undefined;
  const item = projectCodeItem(code, items);
  if (!item) return undefined;

  const relations = tile.spatialTextRelations || [];
  const codeRelation = relations.find((relation) => normalizeProjectCode(relation.text) === code);
  const supportingDimension = relations.find((relation) => relation.source === "vector" && isDimensionLabel(relation.text));
  const familyMatches = tile.candidateFamily === code[0];
  const anchorMatches = normalizeProjectCode(tile.anchorText) === code;
  const nearbyCodeMatches = (tile.nearbyCodeTexts || []).some((text) => normalizeProjectCode(text) === code);
  const directVectorCode = codeRelation?.source === "vector" && anchorMatches && nearbyCodeMatches;
  const directAssociation = tile.candidateKind === "point"
    && familyMatches
    && directVectorCode
    && supportingDimension !== undefined
    && hasRecognizableSignShape(tile);

  return {
    code,
    itemId: item.id,
    itemName: item.name,
    association: directAssociation ? "direct" : "partial",
    evidence: {
      codeRelation,
      supportingDimension,
      observedShape: tile.shapeDescription,
      familyMatches
    }
  };
}

export function describeObservedFormat(tile: VisionTile): string | undefined {
  const shape = tile.shapeDescription && !tile.shapeDescription.startsWith("geometria não confirmada")
    ? tile.shapeDescription
    : undefined;
  const relations = (tile.spatialTextRelations || []).map((relation) => `${relation.position}: ${relation.text}`);
  const parts = [shape, relations.length ? `textos extraídos: ${relations.join("; ")}` : undefined].filter(Boolean);
  return parts.length ? parts.join(". ") : undefined;
}

export function eligibleItemsForCandidate(tile: VisionTile, activeItems: CatalogItem[]): CatalogItem[] {
  let eligible = tile.candidateKind === "point"
    ? activeItems.filter((item) => item.measurementType === "point")
    : tile.candidateKind === "line_area"
      ? activeItems.filter((item) => item.measurementType === "line_area")
      : activeItems;
  const projectCodeMatch = matchProjectCode(tile, eligible);
  if (projectCodeMatch) {
    const projectSigns = eligible.filter((item) =>
      item.category === "Sinalizações do projeto" && itemProjectCodeFamily(item) === projectCodeMatch.code[0]
    );
    if (projectCodeMatch.association === "direct") {
      return projectSigns.filter((item) => item.id === projectCodeMatch.itemId);
    }
    return projectSigns;
  }

  const codeFamily = projectCodeFamily(tile);
  if (!codeFamily) return eligible.filter((item) =>
    item.category !== "Sinalizações do projeto" || itemProjectCodeFamily(item) === undefined
  );

  // An unmapped code such as E5/S8 must not be silently substituted with a
  // different known project code such as E1 or S2. Keep ordinary IT4 items
  // available for visual classification, but remove unrelated code entries.
  return eligible.filter((item) => item.category !== "Sinalizações do projeto");
}

/**
 * Build the text/numeric state Jev can consume after local image comparison.
 * The local cosine ranking narrows choices; Jev still makes the final choice.
 */
export function buildJevCandidateState(
  page: Pick<PipelinePage, "pageNumber" | "projectLegendItems">,
  tile: VisionTile,
  activeItems: CatalogItem[],
  retry?: JevRetryContext
): JevCandidateState {
  const candidateItems = eligibleItemsForCandidate(tile, activeItems);
  const projectCodeMatch = matchProjectCode(tile, activeItems);
  const itemsById = new Map<string, CatalogItem>(candidateItems.map((item) => [item.id, item] as const));
  const rankedMatches = (tile.visualMatches || [])
    .filter((match) => itemsById.has(match.itemId))
    .slice(0, 3)
    .map((match) => ({
      itemId: match.itemId,
      similarity: match.similarity,
      legendText: match.legendText
    }));
  const similarityById = new Map<string, number>(rankedMatches.map((match) => [match.itemId, match.similarity] as const));
  const legendLabelById = new Map<string, string | undefined>((page.projectLegendItems || [])
    .filter((reference) => reference.labelText)
    .map((reference) => [reference.itemId, reference.labelText] as const));
  for (const match of rankedMatches) {
    if (match.legendText) legendLabelById.set(match.itemId, match.legendText);
  }
  const options = candidateItems.map((item) => ({
      itemId: item.id,
      name: item.name,
      category: item.category,
      aliases: item.aliases,
      measurementType: item.measurementType,
      similarity: similarityById.get(item.id),
      projectLegendLabel: legendLabelById.get(item.id),
      visualDescription: item.visualDescription,
      referencePage: item.referencePage
    }));

  return {
    schemaVersion: "planvision.jev-candidate.v5",
    task: "classify_plan_symbol",
    candidate: {
      id: tile.id,
      pageNumber: page.pageNumber,
      kind: tile.candidateKind,
      family: tile.candidateFamily,
      anchorText: tile.anchorText,
      nearbyCodeTexts: tile.nearbyCodeTexts || [],
      shapeDescription: tile.shapeDescription,
      observedFormat: describeObservedFormat(tile),
      projectCodeMatch,
      spatialTextRelations: tile.spatialTextRelations || [],
      expandedEvidence: retry ? {
        geometryDescription: tile.expandedShapeDescription || "Sem nova geometria local confirmada no recorte ampliado.",
        alignedTextRelations: tile.retrySpatialTextRelations || []
      } : undefined,
      colorSignal: tile.colorSignal
    },
    visualEvidence: {
      imageSent: false,
      method: tile.visualEmbeddingMethod,
      scoreType: tile.visualScoreType,
      matchMargin: tile.visualMatchMargin,
      rankedMatches,
      similarityIsConfidence: false
    },
    options,
    decisionRules: {
      allowedItemIds: [...options.map((option) => option.itemId), "manual_review"],
      mayAbstain: true,
      similarityIsConfidence: false,
      instruction: "Escolha somente entre os IDs listados; use a similaridade como evidência auxiliar, não como probabilidade. Trate a descrição de forma e os textos acima/abaixo/laterais como evidência extraída do candidato, sem inventar detalhes. Se os indícios não sustentarem uma classe ou nenhuma se aplicar, escolha manual_review."
    },
    retry
  };
}
