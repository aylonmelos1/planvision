import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { mkdir, unlink } from "node:fs/promises";
import { AnalysisProvenance, AnalysisRepository, BBox, CandidateAlternative, Catalog, CatalogItem, Confidence, Evidence, Finding, HumanReviewedOccurrenceExample, LegendRow, LegendRowDecision, PageRegionKind, PipelineOutput, PipelinePage, ProgressUpdate, VisionTile } from "../../domain/types";
import { AppConfig, runtimeEnvironment } from "../../config/index";
import { Storage } from "../../infrastructure/storage";
import { buildCsv, buildMarkdown } from "../reports";
import { hasReliablePlanRegion, isReliablePageLayout, MuseSparkProvider, museConfigurationError, ReferenceImage, VisionCandidate } from "../../adapters/ai/muse";
import { GeminiFlashProvider, geminiConfigurationError } from "../../adapters/ai/gemini";
import { jevConfigurationError, JevSystemOneProvider, type JevBatchProgress } from "../../adapters/ai/jev";
import { eligibleItemsForCandidate, matchProjectCode } from "../../adapters/ai/jev-context";
import { AUTO_APPROVE_MIN_CONFIDENCE_SCORE } from "../../domain/confidence";
import { isTransientAnalysisFailure, PlanvisionError } from "../../domain/errors";
import { AnalysisTraceLogger, LoggerLike, persistAnalysisTrace } from "../../infrastructure/logger";
import {
  legendClassificationHeartbeatStage,
  legendClassificationPercent,
  legendClassificationProgressStage,
  normalizeProgressUpdate,
  vectorMatchHeartbeatStage,
  vectorMatchInspectionStage
} from "./progress";
import { buildAnalysisProvenance } from "../dossier/analysis-provenance";
import { parseWorkerFailure, parseWorkerOutput, workerFailureToPlanvisionError, type WorkerInspection } from "./worker-contract";

const execFileAsync = promisify(execFile);

type Inspection = WorkerInspection;

type InspectionOptions = {
  layoutOnly?: boolean;
  pageNumbers?: number[];
  forcePlanPages?: number[];
  artifactName?: string;
  /** Runs the worker's legend-guided vector matcher (`--vector-legend-match`) on every selected page. */
  vectorLegendMatch?: boolean;
};

export function planDetectionTargets(
  pages: PipelinePage[],
  localSheetTypes: Map<number, PipelinePage["sheetType"]>
): { pageNumbers: number[]; forcePlanPages: number[] } {
  const pageNumbers: number[] = [];
  const forcePlanPages: number[] = [];
  for (const page of pages) {
    const hasPlanRegion = hasReliablePlanRegion({
      pageType: page.layoutPageType || "unknown",
      confidence: page.layoutConfidence || 0,
      regions: page.scopeRegions || []
    });
    const museRecognizedPlan = hasPlanRegion || ((page.layoutPageType === "plan" || page.layoutPageType === "mixed") && (page.layoutConfidence || 0) >= 0.75);
    const confidentlyInformational = page.layoutPageType === "informational" && (page.layoutConfidence || 0) >= 0.9 && !hasPlanRegion;
    if (confidentlyInformational) continue;
    if (museRecognizedPlan) {
      pageNumbers.push(page.pageNumber);
      forcePlanPages.push(page.pageNumber);
      continue;
    }
    // When Muse is uncertain or unavailable for this page, keep the existing
    // local plan detector as a fail-open review path. Do not use sheet position
    // or a presumed legend location to exclude anything.
    if (localSheetTypes.get(page.pageNumber) === "plan") pageNumbers.push(page.pageNumber);
  }
  return { pageNumbers, forcePlanPages };
}

function center(bbox: Finding["bbox"]): [number, number] {
  return [bbox.x + bbox.width / 2, bbox.y + bbox.height / 2];
}

function closeEnough(left: Finding["bbox"], right: Finding["bbox"]): boolean {
  const [lx, ly] = center(left); const [rx, ry] = center(right);
  return Math.hypot(lx - rx, ly - ry) < 0.025 || (Math.abs(lx - rx) < 0.04 && Math.abs(ly - ry) < 0.04);
}

function samePhysicalSymbol(left: Finding["bbox"], right: Finding["bbox"]): boolean {
  const [lx, ly] = center(left); const [rx, ry] = center(right);
  const horizontal = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const vertical = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  const overlap = horizontal > 0 && vertical > 0;
  return overlap || Math.hypot(lx - rx, ly - ry) < 0.012;
}

function sameCandidateLocation(left: Finding["bbox"], right: Finding["bbox"]): boolean {
  const [lx, ly] = center(left); const [rx, ry] = center(right);
  const horizontal = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const vertical = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  const overlap = horizontal > 0 && vertical > 0;
  // Individual red components are intentionally close to one another in the
  // sample plant.  Candidate mode must not collapse neighbouring symbols just
  // because their centres are within the old family-tile tolerance.
  return (overlap && Math.hypot(lx - rx, ly - ry) < 0.008) || Math.hypot(lx - rx, ly - ry) < 0.0045;
}

function vectorBoxesOverlapEnough(left: BBox, right: BBox): boolean {
  const intersection = bboxIntersectionArea(left, right);
  const smaller = Math.min(left.width * left.height, right.width * right.height);
  return smaller > 0 && intersection / smaller >= 0.5;
}

function normalizedAnchor(value: string | undefined): string | undefined {
  const normalized = value?.trim().toUpperCase().replace(/\s+/g, "");
  return normalized || undefined;
}

function candidateAnchorsAreCompatible(left: VisionCandidate, right: VisionCandidate): boolean {
  const leftAnchor = normalizedAnchor(left.evidence.anchorText);
  const rightAnchor = normalizedAnchor(right.evidence.anchorText);
  // Different project codes are evidence of different physical candidates,
  // even when their context crops overlap (E1/E2/S2 are intentionally dense).
  if (leftAnchor && rightAnchor && leftAnchor !== rightAnchor) return false;
  return true;
}

function sameVisionCandidate(left: VisionCandidate, right: VisionCandidate): boolean {
  const leftId = left.evidence.candidateId;
  const rightId = right.evidence.candidateId;
  if (leftId && rightId && leftId === rightId) return true;
  const leftVector = left.evidence.detectionMethod === "vector_legend_match";
  const rightVector = right.evidence.detectionMethod === "vector_legend_match";
  if (leftVector && rightVector) {
    const intersection = bboxIntersectionArea(left.bbox, right.bbox);
    const smaller = Math.min(left.bbox.width * left.bbox.height, right.bbox.width * right.bbox.height);
    return smaller > 0 && intersection / smaller >= 0.5;
  }
  if (!candidateAnchorsAreCompatible(left, right)) return false;
  return sameCandidateLocation(left.bbox, right.bbox);
}

function confidenceRank(value: Finding["confidence"]): number {
  return value === "alta" ? 3 : value === "media" ? 2 : 1;
}

export function deduplicateVisionCandidates(candidates: VisionCandidate[]): VisionCandidate[] {
  const clusters: VisionCandidate[][] = [];
  for (const candidate of candidates) {
    const cluster = clusters.find((values) => values.some((value) =>
      value.pageNumber === candidate.pageNumber
      && sameVisionCandidate(value, candidate)
    ));
    if (cluster) cluster.push(candidate);
    else clusters.push([candidate]);
  }

  return clusters.flatMap((cluster) => {
    const vectorMatches = cluster.filter((candidate) => candidate.evidence.detectionMethod === "vector_legend_match");
    if (vectorMatches.length > 0) {
      const rank = (candidate: VisionCandidate): number => candidate.evidence.matchMethod === "vector-match" ? 3 : candidate.evidence.matchMethod === "red-text-code" ? 2 : 1;
      const priority = Math.max(...vectorMatches.map(rank));
      cluster = vectorMatches.filter((candidate) => rank(candidate) === priority);
    }
    const byItem = new Map<string, VisionCandidate[]>();
    for (const candidate of cluster) {
      if (!candidate.itemId) continue;
      byItem.set(candidate.itemId, [...(byItem.get(candidate.itemId) || []), candidate]);
    }
    const distinctItems = [...byItem.keys()];
    if (distinctItems.length > 1) {
      const selected = [...cluster].sort((left, right) => confidenceRank(right.confidence) - confidenceRank(left.confidence))[0];
      const alternatives = [...new Map(cluster
        .filter((candidate): candidate is VisionCandidate & { itemId: string } => Boolean(candidate.itemId))
        .map((candidate) => [candidate.itemId, { itemId: candidate.itemId, confidence: candidate.confidence, reason: candidate.evidence.reason }]))
        .values()];
      return [{
        ...selected,
        itemId: undefined,
        alternatives,
        confidence: "baixa",
        evidence: {
          ...selected.evidence,
          reason: `Classificações conflitantes para o mesmo candidato físico: ${distinctItems.join(", ")}. Confira manualmente.`
        }
      }];
    }
    if (distinctItems.length === 0) {
      const alternativeCandidates = cluster.filter((candidate) => candidate.alternatives.length > 0);
      if (alternativeCandidates.length === 0) return [];
      const selected = [...alternativeCandidates].sort((left, right) => confidenceRank(right.confidence) - confidenceRank(left.confidence))[0];
      const alternatives = [...new Map(alternativeCandidates
        .flatMap((candidate) => candidate.alternatives)
        .map((alternative) => [alternativeKey(alternative), alternative]))
        .values()];
      return [{
        ...selected,
        itemId: undefined,
        alternatives,
        confidence: "baixa",
        evidence: {
          ...selected.evidence,
          reason: selected.evidence.reason || "Mais de uma classificação possível; confira manualmente."
        }
      }];
    }
    const itemGroup = [...byItem.values()].sort((left, right) => {
      if (right.length !== left.length) return right.length - left.length;
      return confidenceRank(right[0].confidence) - confidenceRank(left[0].confidence);
    })[0];
    if (!itemGroup) return [];
    const selected = [...itemGroup].sort((left, right) => confidenceRank(right.confidence) - confidenceRank(left.confidence))[0];
    if (itemGroup.length > 1) {
      selected.evidence = {
        ...selected.evidence,
        reason: `${selected.evidence.reason || "Sugestão visual"}; confirmada em ${itemGroup.length} recortes ampliados`
      };
    }
    return [selected];
  });
}

export function legacyVisualFallbackSuggestions(candidates: VisionCandidate[]): VisionCandidate[] {
  return candidates.flatMap((candidate) => {
    const alternatives = [
      ...(candidate.itemId ? [{
        itemId: candidate.itemId,
        confidence: candidate.confidence,
        reason: `Sugestão do detector visual anterior: ${candidate.evidence.reason || candidate.itemId}`
      }] : []),
      ...candidate.alternatives
    ].slice(0, 3);
    if (alternatives.length === 0) return [];
    return [{
      ...candidate,
      itemId: undefined,
      alternatives,
      confidence: "baixa" as const,
      evidence: {
        ...candidate.evidence,
        reason: "Fallback visual do formato anterior; sugestão encaminhada para conferência humana, sem aprovação automática.",
        confidenceScore: undefined,
        autoApproved: false
      }
    }];
  });
}

export function mergeFindings(
  baseline: Inspection["findings"],
  model: VisionCandidate[]
): Inspection["findings"] {
  const conflictingCodeCandidates = new Set(baseline.flatMap((finding) => {
    if (!isProjectCodeFinding(finding)) return [];
    const decision = model.find((candidate) =>
      candidate.pageNumber === finding.pageNumber
      && candidate.candidateId === finding.evidence.candidateId
    );
    return decision && modelContradictsProjectCode(finding, decision) && finding.evidence.candidateId
      ? [finding.evidence.candidateId]
      : [];
  }));
  const result = baseline.filter((finding) => !conflictingCodeCandidates.has(finding.evidence.candidateId || ""));
  for (const candidate of model) {
      if (!candidate.itemId) continue;
      if (conflictingCodeCandidates.has(candidate.candidateId)) continue;
      const classifiedCandidate = { ...candidate, itemId: candidate.itemId };
      const duplicate = result.find((finding) => {
        if (finding.pageNumber !== classifiedCandidate.pageNumber || finding.itemId !== classifiedCandidate.itemId) return false;
        if (classifiedCandidate.evidence.candidateId) {
          if (finding.evidence.candidateId === classifiedCandidate.evidence.candidateId) return true;
          const findingAnchor = normalizedAnchor(finding.evidence.anchorText);
          const candidateAnchor = normalizedAnchor(classifiedCandidate.evidence.anchorText);
          const bothVector = finding.evidence.detectionMethod === "vector_legend_match" && classifiedCandidate.evidence.detectionMethod === "vector_legend_match";
          return (!findingAnchor || !candidateAnchor || findingAnchor === candidateAnchor)
            && (bothVector ? vectorBoxesOverlapEnough(finding.bbox, classifiedCandidate.bbox) : sameCandidateLocation(finding.bbox, classifiedCandidate.bbox));
        }
        return closeEnough(finding.bbox, classifiedCandidate.bbox);
      });
      if (duplicate) {
      const codeWasConfirmedByJev = isProjectCodeFinding(duplicate)
        && classifiedCandidate.source === "jev"
        && duplicate.itemId === classifiedCandidate.itemId
        && classifiedCandidate.confidence === "alta";
      duplicate.evidence = {
        ...duplicate.evidence,
        reason: isProjectCodeFinding(duplicate)
          ? `${duplicate.evidence.reason || "Código vetorial"}; Jev confirmou a mesma sinalização`
          : `${duplicate.evidence.reason || "Evidência visual"}; confirmado por segunda fonte visual`,
        source: classifiedCandidate.source,
        rawScore: classifiedCandidate.evidence.rawScore ?? duplicate.evidence.rawScore,
        modelConfidence: classifiedCandidate.evidence.modelConfidence ?? duplicate.evidence.modelConfidence,
        confidenceScore: codeWasConfirmedByJev
          ? Math.max(duplicate.evidence.confidenceScore ?? 0, classifiedCandidate.evidence.confidenceScore ?? 0)
          : classifiedCandidate.evidence.confidenceScore !== undefined
            ? Math.min(duplicate.evidence.confidenceScore ?? 1, classifiedCandidate.evidence.confidenceScore)
            : duplicate.evidence.confidenceScore
      };
      duplicate.source = classifiedCandidate.source;
      duplicate.confidence = codeWasConfirmedByJev
        ? "alta"
        : duplicate.confidence === "media" || classifiedCandidate.confidence === "media" ? "media" : "alta";
        continue;
      }
      // A deterministic vector/OCR label is stronger than a conflicting
      // visual guess at the exact same point. Do not add a second item there.
      const strongerEvidence = result.find((finding) =>
        finding.pageNumber === classifiedCandidate.pageNumber
        && finding.source !== "muse"
        && finding.source !== "gemini"
        && finding.source !== "jev"
        && (!normalizedAnchor(finding.evidence.anchorText) || !normalizedAnchor(classifiedCandidate.evidence.anchorText)
          || normalizedAnchor(finding.evidence.anchorText) === normalizedAnchor(classifiedCandidate.evidence.anchorText))
        && (classifiedCandidate.evidence.candidateId
          ? finding.evidence.detectionMethod === "vector_legend_match" && classifiedCandidate.evidence.detectionMethod === "vector_legend_match"
            ? vectorBoxesOverlapEnough(finding.bbox, classifiedCandidate.bbox)
            : sameCandidateLocation(finding.bbox, classifiedCandidate.bbox)
          : samePhysicalSymbol(finding.bbox, classifiedCandidate.bbox))
      );
      if (strongerEvidence) continue;
      result.push(classifiedCandidate);
  }
  return result;
}

function keepUnscopedFindingsForReview(
  findings: Inspection["findings"],
  pages: PipelinePage[]
): Inspection["findings"] {
  const unresolvedPages = new Set(pages.filter((page) => page.scopeApplied === false).map((page) => page.pageNumber));
  return findings.map((finding) => {
    if (!unresolvedPages.has(finding.pageNumber) || !finding.evidence.candidateId) return finding;
    // The vector matcher's own legend/exclusion regions are authoritative for
    // its lane; an uncertain Muse/Gemini scope must not demote it.
    if (finding.source === "vector-legend") return finding;
    return {
      ...finding,
      confidence: finding.confidence === "alta" ? "media" as const : finding.confidence,
      evidence: {
        ...finding.evidence,
        autoApproved: false,
        reason: "Área útil sem delimitação confirmada; sugestão mantida para conferência. " + (finding.evidence.reason || "")
      }
    };
  });
}

type PipelineCandidate = NonNullable<PipelineOutput["candidates"]>[number];

function tileBbox(tile: VisionTile): BBox {
  return tile.candidateBbox || { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" };
}

const nonPlanRegionKinds = new Set<PageRegionKind>(["legend", "technical_detail", "notes", "title_block", "schedule"]);

function pageScopeRegions(page: PipelinePage) {
  const regions = page.scopeRegions || [];
  return {
    plans: regions.filter((region) => region.kind === "building_plan" && region.confidence >= 0.75),
    exclusions: regions.filter((region) => nonPlanRegionKinds.has(region.kind) && region.confidence >= 0.8)
  };
}

function regionContainsPoint(region: NonNullable<PipelinePage["scopeRegions"]>[number], x: number, y: number): boolean {
  return x >= region.bbox.x && x <= region.bbox.x + region.bbox.width
    && y >= region.bbox.y && y <= region.bbox.y + region.bbox.height;
}

function tileInMuseExclusion(page: PipelinePage, tile: VisionTile): boolean {
  const { exclusions } = pageScopeRegions(page);
  const box = tileBbox(tile);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  return exclusions.some((region) => regionContainsPoint(region, x, y));
}

function pointIsInConfirmedPlan(page: PipelinePage, x: number, y: number): boolean {
  const { plans, exclusions } = pageScopeRegions(page);
  if (exclusions.some((region) => regionContainsPoint(region, x, y))) return false;
  if (!page.scopeApplied) return true;
  return plans.some((region) => regionContainsPoint(region, x, y));
}

export function applyPageLayoutScope(page: PipelinePage): { applied: boolean; before: number; after: number } {
  const beforeTiles = page.visionTiles || [];
  const { plans, exclusions } = pageScopeRegions(page);
  const outsideKnownExclusions = beforeTiles.filter((tile) => {
    const bbox = tileBbox(tile);
    const x = bbox.x + bbox.width / 2;
    const y = bbox.y + bbox.height / 2;
    return !exclusions.some((region) => regionContainsPoint(region, x, y));
  });
  if (plans.length === 0) {
    if (page.layoutPageType === "informational" && (page.layoutConfidence || 0) >= 0.9) {
      page.visionTiles = [];
      page.scopeApplied = true;
      return { applied: true, before: beforeTiles.length, after: 0 };
    }
    page.visionTiles = outsideKnownExclusions;
    page.scopeApplied = false;
    return { applied: false, before: beforeTiles.length, after: outsideKnownExclusions.length };
  }
  const included = beforeTiles.filter((tile) => {
    const bbox = tileBbox(tile);
    const x = bbox.x + bbox.width / 2;
    const y = bbox.y + bbox.height / 2;
    return plans.some((region) => regionContainsPoint(region, x, y))
      && !exclusions.some((region) => regionContainsPoint(region, x, y));
  });
  // An empty intersection leaves the page unscoped. Keep only candidates
  // outside regions already identified as non-plan content.
  if (beforeTiles.length > 0 && included.length === 0) {
    page.visionTiles = outsideKnownExclusions;
    page.scopeApplied = false;
    return { applied: false, before: beforeTiles.length, after: outsideKnownExclusions.length };
  }
  page.visionTiles = included;
  page.scopeApplied = true;
  return { applied: true, before: beforeTiles.length, after: included.length };
}

function tileContextBbox(tile: VisionTile): BBox {
  return { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" };
}

function tileEvidence(tile: VisionTile): Evidence {
  return {
    source: "cv",
    reason: "Candidato físico gerado pelo detector local; ainda aguardando classificação.",
    tileId: tile.id,
    candidateId: tile.id,
    candidateKind: tile.candidateKind,
    detectionMethod: tile.detectionMethod,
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
    // Vector-lane provenance only exists with VECTOR_LEGEND_MATCH_ENABLED.
    ...(tile.legendId ? { legendId: tile.legendId } : {}),
    ...(typeof tile.legendMatchScore === "number" ? { legendMatchScore: tile.legendMatchScore } : {}),
    ...(tile.clusterGroupId ? { clusterGroupId: tile.clusterGroupId } : {})
  };
}

function normalizeProjectCode(value: string | undefined): string | undefined {
  const normalized = value?.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "").trim();
  return normalized && /^[SE]\d+$/.test(normalized) ? normalized : undefined;
}

function isProjectCodeFinding(finding: Pick<Inspection["findings"][number], "source" | "itemId" | "evidence">): boolean {
  return finding.source === "vector"
    && Boolean(normalizeProjectCode(finding.evidence.anchorText))
    && isProjectCodeItemId(finding.itemId);
}

function isProjectCodeItemId(itemId: string): boolean {
  return itemId.startsWith("sinalizacao_");
}

function modelContradictsProjectCode(
  finding: Inspection["findings"][number],
  decision: VisionCandidate
): boolean {
  if (!isProjectCodeFinding(finding) || !decision.evidence.candidateId || decision.evidence.candidateId !== finding.evidence.candidateId) return false;
  if (decision.itemId && decision.itemId !== finding.itemId && isProjectCodeItemId(decision.itemId)) return true;
  // A direct code, sign-shape, and dimension match is stronger than an
  // unselected alternative. Only Jev's explicit, threshold-passing choice
  // above may overturn that deterministic match.
  if (finding.confidence === "alta" && (finding.evidence.confidenceScore || 0) >= 0.9) return false;
  return decision.alternatives.some((alternative) =>
    alternative.itemId !== finding.itemId
    && isProjectCodeItemId(alternative.itemId)
    && confidenceRank(alternative.confidence) >= confidenceRank("media")
  );
}

function projectCodeItem(code: string, catalog: Catalog): CatalogItem | undefined {
  return catalog.items.find((item) => item.category === "Sinalizações do projeto" && (
    item.id === `sinalizacao_${code.toLowerCase()}`
    || item.aliases.some((alias) => normalizeProjectCode(alias) === code)
  ));
}

/**
 * The plant's own S/E code is stronger than a visual guess for the generic
 * project-sign rows in the catalog. Keep one finding per tile so adjacent
 * codes such as E1/E2 cannot be merged by the multimodal model.
 */
export function projectCodeFindings(pages: PipelinePage[], catalog: Catalog): Inspection["findings"] {
  return pages.flatMap((page) => (page.visionTiles || []).flatMap((tile) => {
    const code = normalizeProjectCode(tile.anchorText);
    const item = code ? projectCodeItem(code, catalog) : undefined;
    if (!code || !item) return [];
    const evidence = tileEvidence(tile);
    const match = matchProjectCode(tile, catalog.items);
    const directMatch = match?.itemId === item.id && match.association === "direct";
    const dimension = match?.evidence.supportingDimension?.text;
    const reason = directMatch
      ? `Correspondência direta: código vetorial ${code}, formato ${tile.shapeDescription}, e dimensão ${dimension} ligados ao item ${item.name}.`
      : `Código vetorial ${code} associado ao item ${item.name}; faltam evidências geométricas e espaciais completas para elevar a confiança.`;
    return [{
      pageNumber: page.pageNumber,
      itemId: item.id,
      bbox: tileBbox(tile),
      source: "vector" as const,
      confidence: directMatch ? "alta" as const : "media" as const,
      evidence: {
        ...evidence,
        source: "vector" as const,
        candidateId: tile.id,
        confidenceScore: directMatch ? 0.9 : 0.65,
        reason
      }
    }];
  }));
}

function initialCandidates(pages: PipelinePage[], baselineFindings: Inspection["findings"] = []): PipelineCandidate[] {
  const baselineByKey = new Map(
    baselineFindings
      .filter((finding) => finding.evidence.candidateId)
      .map((finding) => [`${finding.pageNumber}:${finding.evidence.candidateId}`, finding])
  );
  return pages.flatMap((page) => (page.visionTiles || []).map((tile) => {
    const baseline = baselineByKey.get(`${page.pageNumber}:${tile.id}`);
    return {
      pageNumber: page.pageNumber,
      candidateId: tile.id,
      bbox: tileBbox(tile),
      contextBbox: tileContextBbox(tile),
      status: baseline ? "classified" as const : "unclassified" as const,
      selectedItemId: baseline?.itemId,
      evidence: baseline ? { ...tileEvidence(tile), ...baseline.evidence, source: baseline.source, reason: baseline.evidence.reason } : tileEvidence(tile),
      alternatives: []
    };
  }));
}

function alternativeKey(alternative: CandidateAlternative): string {
  return `${alternative.itemId}:${alternative.confidence}`;
}

function candidateIsAmbiguous(candidate: VisionCandidate): boolean {
  if (!candidate.itemId) return candidate.alternatives.length > 0;
  const primaryRank = confidenceRank(candidate.confidence);
  return candidate.alternatives.some((alternative) => alternative.itemId !== candidate.itemId && confidenceRank(alternative.confidence) >= primaryRank);
}

export function applyVisionToCandidates(pages: PipelinePage[], model: VisionCandidate[], baselineFindings: Inspection["findings"] = []): PipelineCandidate[] {
  const base = initialCandidates(pages, baselineFindings);
  const normalizedModel = model;
  const unresolvedPages = new Set(pages.filter((page) => page.scopeApplied === false).map((page) => page.pageNumber));
  const byKey = new Map(normalizedModel.map((candidate) => [`${candidate.pageNumber}:${candidate.candidateId}`, candidate]));
  const output = base.map((candidate) => {
    const decision = byKey.get(`${candidate.pageNumber}:${candidate.candidateId}`);
    // Vector-legend decisions keep their own outcome on pages whose useful
    // area the visual model could not confirm (matcher regions are authoritative).
    if (unresolvedPages.has(candidate.pageNumber) && decision?.source !== "vector-legend") {
      const suggestions = [
        ...candidate.alternatives,
        ...(candidate.selectedItemId ? [{
          itemId: candidate.selectedItemId,
          confidence: "media" as const,
          reason: "Classificação anterior mantida apenas como sugestão porque a área útil não foi confirmada."
        }] : []),
        ...(decision?.itemId ? [{
          itemId: decision.itemId,
          confidence: decision.confidence,
          reason: decision.evidence.reason
        }] : []),
        ...(decision?.alternatives || [])
      ];
      const alternatives = [...new Map(suggestions.map((alternative) => [alternativeKey(alternative), alternative])).values()];
      const hasConflict = decision ? candidateIsAmbiguous(decision) : alternatives.length > 1;
      const evidence = decision?.evidence || candidate.evidence;
      return {
        ...candidate,
        status: hasConflict ? "ambiguous" as const : "unclassified" as const,
        selectedItemId: undefined,
        alternatives,
        evidence: {
          ...candidate.evidence,
          ...evidence,
          autoApproved: false,
          reason: "Área útil sem delimitação confirmada; candidato mantido para conferência. " + (evidence.reason || "")
        }
      };
    }
    if (!decision) return candidate;
    // Keep an explicit vector code as a fallback. Jev may confirm it; a
    // meaningful disagreement must go to review instead of silently keeping
    // one answer or counting both.
    if (candidate.status === "classified" && candidate.evidence.source === "vector") {
      const baseline = baselineFindings.find((finding) =>
        finding.pageNumber === candidate.pageNumber
        && finding.evidence.candidateId === candidate.candidateId
      );
      if (!baseline || !isProjectCodeFinding(baseline)) return candidate;
      const suggestedAlternatives = [
        ...(decision.itemId ? [{ itemId: decision.itemId, confidence: decision.confidence, reason: decision.evidence.reason }] : []),
        ...decision.alternatives
      ];
      const directCodeEvidence = baseline.confidence === "alta" && (baseline.evidence.confidenceScore || 0) >= 0.9;
      const competingAlternatives = suggestedAlternatives.filter((alternative) =>
        alternative.itemId !== baseline.itemId
        && isProjectCodeItemId(alternative.itemId)
        && (directCodeEvidence
          ? decision.itemId === alternative.itemId
          : confidenceRank(alternative.confidence) >= confidenceRank("media"))
      );
      if (competingAlternatives.length > 0) {
        const alternatives = [...new Map([
          { itemId: baseline.itemId, confidence: baseline.confidence, reason: baseline.evidence.reason || "Código vetorial da planta" },
          ...competingAlternatives
        ].map((alternative) => [alternativeKey(alternative), alternative])).values()];
        return {
          ...candidate,
          status: "ambiguous" as const,
          selectedItemId: undefined,
          alternatives,
          evidence: {
            ...candidate.evidence,
            ...decision.evidence,
            source: decision.source,
            reason: `Divergência: código vetorial ${baseline.evidence.anchorText} e Jev sugerem itens diferentes. Nenhum foi contado automaticamente.`
          }
        };
      }
      if (decision.itemId === baseline.itemId) {
        return {
          ...candidate,
          evidence: {
            ...candidate.evidence,
            ...decision.evidence,
            source: decision.source,
            reason: `Jev confirmou a sinalização ${baseline.evidence.anchorText} lida do PDF.`
          }
        };
      }
      return {
        ...candidate,
        evidence: {
          ...candidate.evidence,
          ...(decision.evidence.jevAttempts ? { jevAttempts: decision.evidence.jevAttempts } : {}),
          ...(decision.evidence.jevSelectedAttempt ? { jevSelectedAttempt: decision.evidence.jevSelectedAttempt } : {})
        }
      };
    }
    const alternatives = [...new Map([
      ...(decision.itemId ? [{ itemId: decision.itemId, confidence: decision.confidence, reason: decision.evidence.reason }] : []),
      ...decision.alternatives
    ].map((alternative) => [alternativeKey(alternative), alternative])).values()];
    const ambiguous = candidateIsAmbiguous(decision);
    return {
      ...candidate,
      bbox: decision.bbox,
      status: ambiguous ? "ambiguous" as const : decision.itemId ? "classified" as const : "unclassified" as const,
      selectedItemId: ambiguous ? undefined : decision.itemId,
      alternatives,
      evidence: { ...candidate.evidence, ...decision.evidence, reason: decision.evidence.reason }
    };
  });
  const known = new Set(base.map((candidate) => `${candidate.pageNumber}:${candidate.candidateId}`));
  for (const decision of normalizedModel) {
    const key = `${decision.pageNumber}:${decision.candidateId}`;
    if (known.has(key)) continue;
    const ambiguous = candidateIsAmbiguous(decision);
    output.push({
      pageNumber: decision.pageNumber,
      candidateId: decision.candidateId,
      bbox: decision.bbox,
      contextBbox: decision.contextBbox,
      status: ambiguous ? "ambiguous" : decision.itemId ? "classified" : "unclassified",
      selectedItemId: ambiguous ? undefined : decision.itemId,
      alternatives: decision.alternatives,
      evidence: decision.evidence
    });
  }
  return output;
}

// ---------------------------------------------------------------------------
// Vector legend lane (VECTOR_LEGEND_MATCH_ENABLED)
//
// The worker's deterministic matcher pairs plan geometry with the plan's own
// legend. Jev classifies each legend row (and each red code without a row)
// once per page, and every occurrence inherits that row decision. Occurrences
// whose row failed, or that have no row, keep today's per-candidate path.
// ---------------------------------------------------------------------------

type VectorLaneEvidence = VisionCandidate["evidence"] & Pick<Evidence,
  "detectionMethod" | "matchMethod" | "legendId" | "legendText" | "legendMatchScore" | "legendClassSource" | "clusterGroupId" | "propagatedFromCandidateId">;

/** Minimum geometric match score for the vector lane to keep the "alta" band. */
export const VECTOR_LEGEND_HIGH_MATCH_SCORE = AUTO_APPROVE_MIN_CONFIDENCE_SCORE;

/** Detection emitted by the worker's legend-guided vector matcher (`--vector-legend-match`). */
export function isVectorLegendTile(tile: Pick<VisionTile, "detectionMethod">): boolean {
  return tile.detectionMethod === "vector_legend_match";
}

/** Canonical red project code (E5, S1, HID19…) used to group occurrences that have no legend row. */
export function canonicalLegendCode(value: string | undefined): string | undefined {
  const normalized = value?.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
  return normalized && /^[A-Z]{1,6}\d{1,4}[A-Z]?$/.test(normalized) ? normalized : undefined;
}

/** Row a vector occurrence inherits from: its matched legend row, or the pseudo-row of its red code. */
export function legendRowIdForTile(tile: VisionTile): string | undefined {
  if (tile.legendId) return tile.legendId;
  if (!isVectorLegendTile(tile)) return undefined;
  const code = canonicalLegendCode(tile.anchorText);
  return code ? `code:${code}` : undefined;
}

/**
 * Red codes printed on the plan without a legend row (E1, S1, HID-19…) become
 * one pseudo-row per code, decided by Jev once per page in the same call as the
 * legend rows. The bbox is the first occurrence's box, as [x0, y0, x1, y1].
 */
export function buildCodePseudoRows(tiles: VisionTile[], existingRowIds: Iterable<string> = []): LegendRow[] {
  const reserved = new Set(existingRowIds);
  const groups = new Map<string, VisionTile[]>();
  for (const tile of tiles) {
    if (tile.legendId || !isVectorLegendTile(tile)) continue;
    const code = canonicalLegendCode(tile.anchorText);
    if (!code || reserved.has(`code:${code}`)) continue;
    groups.set(code, [...(groups.get(code) || []), tile]);
  }
  return [...groups.entries()].map(([code, occurrences]) => {
    const first = occurrences[0];
    const printed = (first.anchorText || code).replace(/\s+/g, "").toUpperCase().slice(0, 24);
    const description = occurrences
      .map((tile) => tile.codeDescription?.replace(/\s+/g, " ").trim().slice(0, 300))
      .find((value): value is string => Boolean(value));
    const box = tileBbox(first);
    return {
      legendId: `code:${code}`,
      text: `Código de projeto ${printed} marcado na planta${description ? `: ${description}` : ""}`,
      code: printed,
      bbox: [box.x, box.y, box.x + box.width, box.y + box.height] as [number, number, number, number],
      kind: "code" as const
    };
  });
}

/** Same thresholds as Jev's band (0.75 = automatic-approval minimum, 0.5). */
function confidenceBand(value: number): Confidence {
  if (value >= AUTO_APPROVE_MIN_CONFIDENCE_SCORE) return "alta";
  if (value >= 0.5) return "media";
  return "baixa";
}

function capConfidence(value: Confidence, ceiling: Confidence): Confidence {
  return confidenceRank(value) > confidenceRank(ceiling) ? ceiling : value;
}

function finiteUnitScore(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : undefined;
}

function projectCodeItemIn(code: string, items: CatalogItem[]): CatalogItem | undefined {
  return items.find((item) => item.category === "Sinalizações do projeto" && (
    item.id === `sinalizacao_${code.toLowerCase()}`
    || item.aliases.some((alias) => normalizeProjectCode(alias) === code)
  ));
}

function quotedLegendText(text: string | undefined, legendId: string): string {
  const value = text?.replace(/\s+/g, " ").trim().slice(0, 160);
  return value ? `"${value}" (${legendId})` : legendId;
}

function vectorLaneEvidence(tile: VisionTile, extra: Partial<VectorLaneEvidence> & Pick<VectorLaneEvidence, "source" | "reason">): VectorLaneEvidence {
  return {
    tileId: tile.id,
    candidateId: tile.id,
    candidateKind: tile.candidateKind,
    candidateFamily: tile.candidateFamily,
    detectionMethod: tile.detectionMethod,
    matchMethod: tile.matchMethod,
    vectorMatch: tile.vectorMatch,
    anchorText: tile.anchorText,
    nearbyCodeTexts: tile.nearbyCodeTexts,
    shapeDescription: tile.shapeDescription,
    spatialTextRelations: tile.spatialTextRelations,
    colorSignal: tile.colorSignal,
    redRatio: tile.redRatio,
    greenRatio: tile.greenRatio,
    ...extra
  };
}

export type LegendDecisionApplication = {
  /** Inherited classes (autoAccepted rows) and suggestion-only candidates (ambiguous). */
  candidates: VisionCandidate[];
  /** Occurrences of manual_review rows: unclassified, outside the total, never re-sent per candidate. */
  reviewCandidates: VisionCandidate[];
  /** Failed rows, rows without a decision, and tiles without a row: keep the per-candidate path. */
  remainingTiles: VisionTile[];
};

/**
 * Applies Jev's legend-row decisions to the page's vector occurrences.
 * - classified + autoAccepted → inherits the class (source "vector-legend",
 *   confidenceScore = min(probability, legendMatchScore); band "alta" only with
 *   a high match score — an occurrence tied to a code pseudo-row by its own
 *   printed code counts as an exact link, 1.0, when the worker reports none);
 * - classified below the thresholds → ambiguous candidate carrying the suggestion;
 * - manual_review → unclassified review candidate, never counted;
 * - failed / missing decision / no row → remaining tiles (per-candidate path).
 * A project code printed on the occurrence that maps to another catalog item
 * turns the occurrence ambiguous, as in applyVisionToCandidates.
 */
export function applyLegendDecisionsToTiles(
  page: Pick<PipelinePage, "pageNumber">,
  tiles: VisionTile[],
  decisions: Map<string, LegendRowDecision>,
  options: { catalogItems: CatalogItem[]; rows?: LegendRow[]; highMatchScore?: number }
): LegendDecisionApplication {
  const rowsById = new Map((options.rows || []).map((row) => [row.legendId, row] as const));
  const itemsById = new Map(options.catalogItems.map((item) => [item.id, item] as const));
  const highMatchScore = options.highMatchScore ?? VECTOR_LEGEND_HIGH_MATCH_SCORE;
  const result: LegendDecisionApplication = { candidates: [], reviewCandidates: [], remainingTiles: [] };
  for (const tile of tiles) {
    const legendId = legendRowIdForTile(tile);
    const decision = legendId ? decisions.get(legendId) : undefined;
    if (!legendId || !decision || decision.outcome === "failed" || (decision.outcome === "classified" && !decision.itemId)) {
      result.remainingTiles.push(tile);
      continue;
    }
    const row = rowsById.get(legendId);
    const legendText = row?.text.replace(/\s+/g, " ").trim().slice(0, 300) || undefined;
    const rowLabel = quotedLegendText(legendText, legendId);
    const reportedMatchScore = finiteUnitScore(tile.legendMatchScore);
    // Only a printed red code with an explicit balloon is an exact pseudo-row link.
    const codePseudoRowLink = !tile.legendId && tile.matchMethod === "red-text-code" && Boolean(tile.vectorMatch?.balloon || tile.anchorText) && legendId.startsWith("code:");
    const matchScore = reportedMatchScore ?? finiteUnitScore(tile.vectorMatch?.score) ?? (codePseudoRowLink ? 1 : undefined);
    const common = {
      pageNumber: page.pageNumber,
      candidateId: tile.id,
      bbox: tileBbox(tile),
      contextBbox: tileContextBbox(tile),
      source: "vector-legend" as const
    };
    const legendEvidence = {
      legendId,
      ...(legendText ? { legendText } : {}),
      ...(reportedMatchScore !== undefined ? { legendMatchScore: reportedMatchScore } : {}),
      legendClassSource: "jev" as const,
      modelConfidence: decision.confidence
    };
    if (decision.outcome === "manual_review") {
      result.reviewCandidates.push({
        ...common,
        itemId: undefined,
        alternatives: [],
        confidence: "baixa",
        evidence: vectorLaneEvidence(tile, {
          ...legendEvidence,
          source: "vector-legend",
          jevChoice: "manual_review",
          autoApproved: false,
          reason: `Jev encaminhou a linha da legenda ${rowLabel} para revisão humana (manual_review); ocorrência mantida para conferência, fora do total.`
        })
      });
      continue;
    }
    const itemId = decision.itemId!;
    const itemLabel = itemsById.get(itemId)?.name || itemId;
    const confidenceScore = Math.min(decision.confidence, decision.probability, matchScore ?? 1);
    if ((matchScore !== undefined && matchScore < 0.5) || tile.vectorMatch?.conflict === true) {
      result.reviewCandidates.push({ ...common, itemId: undefined, alternatives: [{ itemId, confidence: "media", reason: decision.reason }], confidence: "baixa", evidence: vectorLaneEvidence(tile, { ...legendEvidence, source: "vector-legend", autoApproved: false, reason: `Vínculo vetorial fraco ou conflitante para ${rowLabel}; requer conferência humana.` }) });
      continue;
    }
    const highMatch = matchScore !== undefined && matchScore >= highMatchScore;
    const band = capConfidence(confidenceBand(confidenceScore), highMatch ? "alta" : "media");
    const scoreEvidence = { ...legendEvidence, rawScore: decision.probability, confidenceScore, jevChoice: itemId };
    const jevAlternatives: CandidateAlternative[] = decision.alternatives
      .filter((alternative) => alternative.itemId !== itemId)
      .map((alternative) => ({
        itemId: alternative.itemId,
        confidence: confidenceBand(alternative.probability),
        reason: `Probabilidade do Jev para a linha da legenda: ${alternative.probability.toFixed(3)}`
      }));
    const code = normalizeProjectCode(tile.anchorText);
    const codeItem = code ? projectCodeItemIn(code, options.catalogItems) : undefined;
    const rowCodeItem = row?.code ? projectCodeItemIn(normalizeProjectCode(row.code) || "", options.catalogItems) : undefined;
    if (itemsById.get(itemId)?.category === "Sinalizações do projeto" && (row?.kind === "code" ? rowCodeItem?.id !== itemId : !codeItem && rowCodeItem?.id !== itemId)) {
      result.reviewCandidates.push({ ...common, itemId: undefined, alternatives: [], confidence: "baixa", evidence: vectorLaneEvidence(tile, { ...scoreEvidence, source: "vector-legend", autoApproved: false, reason: `A linha da legenda não confirma exatamente o código da sinalização ${itemLabel}; requer revisão humana.` }) });
      continue;
    }
    if (row?.kind === "code" && (!codeItem || codeItem.id !== itemId)) {
      result.reviewCandidates.push({ ...common, itemId: undefined, alternatives: [], confidence: "baixa", evidence: vectorLaneEvidence(tile, { ...scoreEvidence, source: "vector-legend", autoApproved: false, reason: `O código ${code || row.code || "impresso"} não corresponde exatamente a um item de sinalização ativo; requer revisão humana.` }) });
      continue;
    }
    if (code && codeItem && codeItem.id !== itemId) {
      const match = matchProjectCode(tile, options.catalogItems);
      const directCode = match?.itemId === codeItem.id && match.association === "direct";
      result.candidates.push({
        ...common,
        itemId: undefined,
        alternatives: [...new Map([
          { itemId: codeItem.id, confidence: directCode ? "alta" as const : "media" as const, reason: `Código vetorial ${code} da planta` },
          { itemId, confidence: capConfidence(band, "media"), reason: decision.reason }
        ].map((alternative) => [alternative.itemId, alternative])).values()],
        confidence: "baixa",
        evidence: vectorLaneEvidence(tile, {
          ...scoreEvidence,
          source: "vector-legend",
          autoApproved: false,
          reason: `Divergência: código vetorial ${code} e a classe da linha da legenda ${rowLabel} (${itemLabel}) indicam itens diferentes. Nenhum foi contado automaticamente.`
        })
      });
      continue;
    }
    if (decision.autoAccepted) {
      const matchLabel = reportedMatchScore !== undefined ? `nota de casamento ${reportedMatchScore.toFixed(2)}`
        : codePseudoRowLink ? "vínculo exato pelo código impresso" : "sem nota de casamento";
      result.candidates.push({
        ...common,
        itemId,
        // Row-level alternatives only inform; a weak geometric match lowers the
        // band but must not make Jev's weaker options look competitive.
        alternatives: jevAlternatives.filter((alternative) => confidenceRank(alternative.confidence) < confidenceRank(band)),
        confidence: band,
        evidence: vectorLaneEvidence(tile, {
          ...scoreEvidence,
          source: "vector-legend",
          reason: `Classe herdada da linha da legenda ${rowLabel}: Jev classificou a linha como ${itemLabel} (confiança ${decision.confidence.toFixed(3)}, probabilidade ${decision.probability.toFixed(3)}); casamento vetorial com ${matchLabel}.`
        })
      });
      continue;
    }
    result.candidates.push({
      ...common,
      itemId: undefined,
      alternatives: [...new Map([
        { itemId, confidence: capConfidence(band, "media"), reason: decision.reason },
        ...jevAlternatives
      ].map((alternative) => [alternative.itemId, alternative])).values()],
      confidence: "baixa",
      evidence: vectorLaneEvidence(tile, {
        ...scoreEvidence,
        source: "vector-legend",
        autoApproved: false,
        reason: `Jev sugeriu ${itemLabel} para a linha da legenda ${rowLabel}, abaixo dos limiares de aceitação automática; ocorrência encaminhada para conferência com a sugestão.`
      })
    });
  }
  return result;
}

export type ClusterGroupPlan = {
  pageNumber: number;
  clusterGroupId: string;
  /** The only member sent through describe/Jev/fallback. */
  representative: VisionTile;
  /** Every other member; inherits the representative's outcome. */
  members: VisionTile[];
};

function bboxIntersectionArea(left: BBox, right: BBox): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function compareTileIds(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

/**
 * Repeated identical unmatched geometry (worker `clusterGroupId`, not
 * `singleton`) sends a single representative through the per-candidate path:
 * the member whose context crop overlaps other detections the least, ties
 * broken by the lowest id. Groups need at least two members on the page.
 */
export function planClusterRepresentatives(
  page: Pick<PipelinePage, "pageNumber" | "visionTiles">,
  candidates: VisionTile[] = page.visionTiles || []
): ClusterGroupPlan[] {
  const groups = new Map<string, VisionTile[]>();
  for (const tile of candidates) {
    if (!isVectorLegendTile(tile) || tile.singleton === true || !tile.clusterGroupId || legendRowIdForTile(tile)) continue;
    groups.set(tile.clusterGroupId, [...(groups.get(tile.clusterGroupId) || []), tile]);
  }
  const pageTiles = page.visionTiles || [];
  return [...groups.entries()]
    .filter(([, tiles]) => tiles.length >= 2)
    .sort(([left], [right]) => compareTileIds(left, right))
    .map(([clusterGroupId, tiles]) => {
      const ranked = tiles
        .map((tile) => {
          const crop = tileContextBbox(tile);
          const overlap = pageTiles.reduce((sum, other) => other === tile ? sum : sum + bboxIntersectionArea(crop, tileBbox(other)), 0);
          return { tile, overlap };
        })
        .sort((left, right) => Math.abs(left.overlap - right.overlap) > 1e-12
          ? left.overlap - right.overlap
          : compareTileIds(left.tile.id, right.tile.id));
      const representative = ranked[0].tile;
      return { pageNumber: page.pageNumber, clusterGroupId, representative, members: tiles.filter((tile) => tile !== representative) };
    });
}

/**
 * Copies each representative's resulting class, band and suggestions to the
 * other members of its group. A representative that ended without a usable
 * decision leaves every member unclassified (returned as review candidates).
 */
export function propagateClusterDecisions(
  groups: ClusterGroupPlan[],
  decisions: VisionCandidate[],
  options: { source: VisionCandidate["source"] }
): { candidates: VisionCandidate[]; reviewCandidates: VisionCandidate[] } {
  const output = { candidates: [] as VisionCandidate[], reviewCandidates: [] as VisionCandidate[] };
  for (const group of groups) {
    const own = decisions.filter((decision) => decision.pageNumber === group.pageNumber && decision.candidateId === group.representative.id);
    // Resolve the representative alone (e.g. a Jev answer plus a fallback
    // suggestion); copies keep the shared list free of in-place updates.
    const resolved = own.length > 1 ? deduplicateVisionCandidates(own.map((decision) => ({ ...decision })))[0] : own[0];
    const usable = Boolean(resolved && (resolved.itemId || resolved.alternatives.length > 0));
    const size = group.members.length + 1;
    const header = `Classe propagada do representante do grupo ${group.clusterGroupId} (${group.representative.id}) — ${size} ocorrências semelhantes agrupadas pelo detector vetorial`;
    for (const member of group.members) {
      const common = {
        pageNumber: group.pageNumber,
        candidateId: member.id,
        bbox: tileBbox(member),
        contextBbox: tileContextBbox(member)
      };
      const link = {
        ...(member.legendId ? { legendId: member.legendId } : {}),
        clusterGroupId: group.clusterGroupId,
        propagatedFromCandidateId: group.representative.id
      };
      if (resolved && usable) {
        output.candidates.push({
          ...common,
          itemId: resolved.itemId,
          alternatives: resolved.alternatives.map((alternative) => ({ ...alternative })),
          source: resolved.source,
          confidence: resolved.confidence === "baixa" ? "baixa" : "media",
          evidence: vectorLaneEvidence(member, {
            ...link,
            source: resolved.evidence.source,
            rawScore: resolved.evidence.rawScore,
            jevChoice: resolved.evidence.jevChoice,
            modelConfidence: resolved.evidence.modelConfidence,
            confidenceScore: Math.min(resolved.evidence.confidenceScore ?? 0.65, 0.65),
            autoApproved: false,
            ...(resolved.evidence.autoApproved === false ? { autoApproved: false } : {}),
            reason: resolved.itemId
              ? `${header}. ${resolved.evidence.reason}`
              : `${header}; o representante ficou sem classe definida e todas seguem para conferência. ${resolved.evidence.reason}`
          })
        });
        continue;
      }
      output.reviewCandidates.push({
        ...common,
        itemId: undefined,
        alternatives: [],
        source: resolved?.source || options.source,
        confidence: "baixa",
        evidence: vectorLaneEvidence(member, {
          ...link,
          source: resolved?.evidence.source || options.source,
          autoApproved: false,
          reason: `O representante do grupo ${group.clusterGroupId} (${group.representative.id}) não recebeu classificação utilizável; as ${size} ocorrências com geometria idêntica seguem para conferência manual.`
        })
      });
    }
  }
  return output;
}

/** Adds review-only (unclassified) decisions after deduplication without replacing existing ones. */
function withReviewOnlyCandidates(candidates: VisionCandidate[], reviewCandidates: VisionCandidate[]): VisionCandidate[] {
  const known = new Set(candidates.map((candidate) => `${candidate.pageNumber}:${candidate.candidateId}`));
  return [...candidates, ...reviewCandidates.filter((candidate) => !known.has(`${candidate.pageNumber}:${candidate.candidateId}`))];
}

/** Keeps the matcher's provenance on per-candidate decisions about vector occurrences. */
function withVectorTileProvenance(decisions: VisionCandidate[], tilesByKey: Map<string, VisionTile>): VisionCandidate[] {
  return decisions.map((decision) => {
    const tile = tilesByKey.get(`${decision.pageNumber}:${decision.candidateId}`);
    if (!tile || !isVectorLegendTile(tile)) return decision;
    const evidence: VectorLaneEvidence = {
      ...decision.evidence,
      detectionMethod: tile.detectionMethod,
      matchMethod: tile.matchMethod,
      vectorMatch: tile.vectorMatch,
      ...(tile.legendId ? { legendId: tile.legendId } : {}),
      ...(typeof tile.legendMatchScore === "number" ? { legendMatchScore: tile.legendMatchScore } : {}),
      ...(tile.clusterGroupId ? { clusterGroupId: tile.clusterGroupId } : {})
    };
    return { ...decision, evidence };
  });
}

/** Vector-lane page data comes from the candidate inspection that ran the matcher. */
function adoptVectorPageData(page: PipelinePage, detectedPage: PipelinePage): void {
  if (detectedPage.vectorLegend !== undefined) page.vectorLegend = detectedPage.vectorLegend;
  if (detectedPage.vectorLegendAvailable !== undefined) page.vectorLegendAvailable = detectedPage.vectorLegendAvailable;
  if (detectedPage.vectorContent !== undefined) page.vectorContent = detectedPage.vectorContent;
}

function discardLegacyTilesInVectorLegendRegions(page: PipelinePage): number {
  if (page.vectorLegendAvailable !== true || !page.vectorLegend?.regions || !page.visionTiles) return 0;
  const boxes = [page.vectorLegend.regions.legend, ...page.vectorLegend.regions.excluded].filter((box): box is [number, number, number, number] => Boolean(box));
  const before = page.visionTiles.length;
  page.visionTiles = page.visionTiles.filter((tile) => {
    if (isVectorLegendTile(tile)) return true;
    const x = tile.candidateBbox ? tile.candidateBbox.x + tile.candidateBbox.width / 2 : tile.x + tile.width / 2;
    const y = tile.candidateBbox ? tile.candidateBbox.y + tile.candidateBbox.height / 2 : tile.y + tile.height / 2;
    return !boxes.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);
  });
  return before - page.visionTiles.length;
}

/** How many vector occurrences the visual-model layout scope would have discarded (trace only). */
function vectorTilesOutsideLayoutScope(page: PipelinePage, vectorTiles: VisionTile[]): number {
  if (vectorTiles.length === 0) return 0;
  const scope = applyPageLayoutScope({ ...page, visionTiles: [...vectorTiles] });
  return scope.before - scope.after;
}

function summarizeVectorPages(pages: PipelinePage[]) {
  const kinds = { vector: 0, mixed: 0, raster: 0, unreported: 0 };
  for (const page of pages) {
    const kind = page.vectorContent?.kind;
    if (kind === "vector" || kind === "mixed" || kind === "raster") kinds[kind] += 1;
    else kinds.unreported += 1;
  }
  const legendPages = pages.filter((page) => page.vectorLegendAvailable === true);
  const tiles = pages.flatMap((page) => (page.visionTiles || []).filter(isVectorLegendTile));
  return {
    // "mixed" pages still carry usable vector geometry; only raster pages
    // (typically scanned sheets) count as non-vector.
    vectorPages: kinds.vector + kinds.mixed,
    nonVectorPages: kinds.raster,
    kinds,
    legendPages: legendPages.length,
    legendRowsDetected: legendPages.reduce((total, page) => total + (page.vectorLegend?.rows.length || 0), 0),
    vectorCandidates: tiles.length,
    candidatesLinkedToLegendRow: tiles.filter((tile) => Boolean(tile.legendId)).length,
    candidatesWithCodeOnly: tiles.filter((tile) => !tile.legendId && Boolean(legendRowIdForTile(tile))).length,
    candidatesInClusterGroups: tiles.filter((tile) => !legendRowIdForTile(tile) && Boolean(tile.clusterGroupId) && tile.singleton !== true).length
  };
}

/** Serializes progress writes coming from trace flushes and heartbeats. */
function serialProgress(update: (value: ProgressUpdate) => Promise<void>): (value: ProgressUpdate) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  return (value) => {
    const next = chain.then(() => update(value));
    chain = next.catch(() => undefined);
    return next;
  };
}

/** Emits a progress beat while a long step has no events of its own; beats never fail the step. */
async function withProgressHeartbeat<T>(task: Promise<T>, intervalMs: number, beat: (elapsedMs: number) => Promise<void>): Promise<T> {
  const startedAt = Date.now();
  let pending: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(() => beat(Date.now() - startedAt)).catch(() => undefined);
  }, intervalMs);
  try {
    return await task;
  } finally {
    clearInterval(timer);
    await pending;
  }
}

const VECTOR_LANE_HEARTBEAT_MS = 15_000;
/** Progress band used by legend classification; the per-candidate loop starts after it. */
const LEGEND_STAGE_START_PERCENT = 45;
const LEGEND_STAGE_SPAN_PERCENT = 4;

type VectorLegendLaneResult = {
  candidates: VisionCandidate[];
  reviewCandidates: VisionCandidate[];
  /** `${pageNumber}:${tileId}` of occurrences resolved by their row decision. */
  handledTileKeys: Set<string>;
  /** classifyLegendRows returned at least once. */
  invoked: boolean;
  /** The legend progress band was used; the per-candidate loop starts after it. */
  stageRan: boolean;
};

/**
 * Classifies, once per page, the legend rows (plus red-code pseudo-rows)
 * referenced by the page's vector occurrences. Independent of Muse/Gemini:
 * runs on every page that the matcher processed, whatever its sheet type.
 */
async function classifyVectorLegendPages(input: {
  pages: PipelinePage[];
  jev: JevSystemOneProvider | undefined;
  catalogItems: CatalogItem[];
  trace: AnalysisTraceLogger;
  persistTrace: () => Promise<void>;
  updateProgress: (update: ProgressUpdate) => Promise<void>;
  metrics: NonNullable<AnalysisProvenance["execution"]>;
  warnings: string[];
}): Promise<VectorLegendLaneResult> {
  const { trace, metrics, warnings } = input;
  const result: VectorLegendLaneResult = { candidates: [], reviewCandidates: [], handledTileKeys: new Set(), invoked: false, stageRan: false };
  const work = input.pages.flatMap((page) => {
    const vectorTiles = (page.visionTiles || []).filter(isVectorLegendTile);
    const legendRows = page.vectorLegendAvailable === true ? (page.vectorLegend?.rows || []).filter((row) => Boolean(row.legendId)) : [];
    const codeRows = buildCodePseudoRows(vectorTiles, legendRows.map((row) => row.legendId));
    const rows = [...legendRows, ...codeRows];
    const rowIds = new Set(rows.map((row) => row.legendId));
    const referenced = vectorTiles.some((tile) => {
      const legendId = legendRowIdForTile(tile);
      return Boolean(legendId && rowIds.has(legendId));
    });
    if (!referenced) {
      if (legendRows.length > 0) trace.info("vector_legend_classification_skipped", { page: page.pageNumber, legendRows: legendRows.length, vectorCandidates: vectorTiles.length, cause: "no_occurrence_linked_to_legend" });
      return [];
    }
    return [{ page, vectorTiles, legendRows, codeRows, rows }];
  });
  if (work.length === 0) return result;
  if (!input.jev) {
    const rows = work.reduce((total, entry) => total + entry.rows.length, 0);
    warnings.push(`A comparação vetorial associou ocorrências a ${rows} linha(s) de legenda ou código, mas o Jev não está ativo para classificá-las; essas ocorrências seguem a avaliação individual por candidato.`);
    trace.warn("vector_legend_classification_unavailable", { pages: work.length, rows, cause: "jev_not_active" });
    await input.persistTrace();
    return result;
  }
  const jev = input.jev;
  result.stageRan = true;
  // Legend rows describe countable symbols; line/area items cannot be
  // inherited by point occurrences.
  const pointItems = input.catalogItems.filter((item) => item.measurementType === "point");
  const progress = serialProgress(input.updateProgress);
  const rowDecisionCache = new Map<string, LegendRowDecision>();
  const rowCacheKey = (row: LegendRow): string => `${row.text.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-BR")}\u0000${(row.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
  for (const [pageIndex, entry] of work.entries()) {
    const { page, vectorTiles, legendRows, codeRows, rows } = entry;
    const percentFor = (batchesDone: number, batchCount: number): number => legendClassificationPercent({
      pageIndex, pageCount: work.length, batchesDone, batchCount, start: LEGEND_STAGE_START_PERCENT, span: LEGEND_STAGE_SPAN_PERCENT
    });
    let lastPercent = percentFor(0, 1);
    let pendingStage: ProgressUpdate | undefined;
    const observe = (args: unknown[]): void => {
      const [event, context] = args;
      if (typeof event !== "string" || !event.startsWith("jev_legend_")) return;
      const fields = context && typeof context === "object" && !Array.isArray(context) ? context as Record<string, unknown> : {};
      const stage = legendClassificationProgressStage(event, fields);
      if (!stage) return;
      const batchCount = typeof fields.batchCount === "number" ? fields.batchCount : 1;
      const batchIndex = typeof fields.batchIndex === "number" ? fields.batchIndex : 0;
      const batchesDone = event === "jev_legend_batch_started" ? batchIndex - 1
        : event === "jev_legend_batch_completed" || event === "jev_legend_batch_failed" ? batchIndex
          : event === "jev_legend_batches_planned" ? 0 : batchCount;
      lastPercent = percentFor(batchesDone, batchCount);
      pendingStage = { status: "detecting", stage, percent: lastPercent };
    };
    const legendLogger: LoggerLike = {
      info: (...args: unknown[]) => { trace.info(...args); observe(args); },
      warn: (...args: unknown[]) => { trace.warn(...args); observe(args); },
      error: (...args: unknown[]) => { trace.error(...args); }
    };
    const flushLegendTrace = async (): Promise<void> => {
      const next = pendingStage;
      pendingStage = undefined;
      if (next) await progress(next);
      else await input.persistTrace();
    };
    trace.info("vector_legend_classification_started", {
      page: page.pageNumber,
      legendRows: legendRows.length,
      codeRows: codeRows.length,
      vectorCandidates: vectorTiles.length,
      catalogOptions: pointItems.length
    });
    await progress({
      status: "detecting",
      stage: `Preparando a legenda da prancha ${page.pageNumber} para o Jev · ${legendRows.length} linha(s) e ${codeRows.length} código(s) de projeto`,
      percent: lastPercent
    });
    const startedAt = Date.now();
    let decisions = new Map<string, LegendRowDecision>();
    let failed = false;
    try {
      const pendingRows = rows.filter((row) => !rowDecisionCache.has(rowCacheKey(row)));
      for (const row of rows) {
        const cached = rowDecisionCache.get(rowCacheKey(row));
        if (cached) decisions.set(row.legendId, cached);
      }
      if (pendingRows.length > 0) {
        const fresh = await withProgressHeartbeat(
          jev.classifyLegendRows(page, pendingRows, pointItems, legendLogger, flushLegendTrace),
          VECTOR_LANE_HEARTBEAT_MS,
          (elapsedMs) => progress({ status: "detecting", stage: legendClassificationHeartbeatStage(page.pageNumber, elapsedMs), percent: lastPercent })
        );
        for (const row of pendingRows) {
          const decision = fresh.get(row.legendId);
          if (!decision) continue;
          decisions.set(row.legendId, decision);
          if (decision.outcome !== "failed") rowDecisionCache.set(rowCacheKey(row), decision);
        }
        result.invoked = true;
      }
    } catch (error) {
      failed = true;
      metrics.stageFailures!.legendClassification = (metrics.stageFailures!.legendClassification || 0) + 1;
      const message = error instanceof Error ? error.message : "erro desconhecido";
      warnings.push(`Jev não classificou a legenda da prancha ${page.pageNumber}: ${message}. As ocorrências casadas com a legenda seguem a avaliação individual por candidato.`);
      trace.warn("vector_legend_classification_failed", { page: page.pageNumber, rows: rows.length, durationMs: Date.now() - startedAt, message });
    }
    metrics.stageDurationsMs!.legendClassification = (metrics.stageDurationsMs!.legendClassification || 0) + Date.now() - startedAt;
    const applied = applyLegendDecisionsToTiles(page, vectorTiles, decisions, { catalogItems: input.catalogItems, rows });
    const remaining = new Set(applied.remainingTiles);
    for (const tile of vectorTiles) if (!remaining.has(tile)) result.handledTileKeys.add(`${page.pageNumber}:${tile.id}`);
    result.candidates.push(...applied.candidates.map((candidate) => {
      const tile = vectorTiles.find((entry) => entry.id === candidate.candidateId);
      if (!tile || !tileInMuseExclusion(page, tile)) return candidate;
      return {
        ...candidate,
        confidence: candidate.confidence === "baixa" ? "baixa" as const : "media" as const,
        evidence: { ...candidate.evidence, autoApproved: false, reason: `Ocorrência dentro de região excluída pelo Muse; mantida somente para conferência. ${candidate.evidence.reason || ""}` }
      };
    }));
    result.reviewCandidates.push(...applied.reviewCandidates);
    const outcomeOf = (row: LegendRow) => decisions.get(row.legendId)?.outcome || "failed";
    metrics.legendRowsClassified = (metrics.legendRowsClassified || 0) + legendRows.filter((row) => outcomeOf(row) === "classified").length;
    trace.info("vector_legend_classification_completed", {
      page: page.pageNumber,
      durationMs: Date.now() - startedAt,
      legendRows: legendRows.length,
      legendRowsClassified: legendRows.filter((row) => outcomeOf(row) === "classified").length,
      legendRowsManualReview: legendRows.filter((row) => outcomeOf(row) === "manual_review").length,
      legendRowsFailed: legendRows.filter((row) => outcomeOf(row) === "failed").length,
      codeRows: codeRows.length,
      codeRowsClassified: codeRows.filter((row) => outcomeOf(row) === "classified").length,
      codeRowsManualReview: codeRows.filter((row) => outcomeOf(row) === "manual_review").length,
      codeRowsFailed: codeRows.filter((row) => outcomeOf(row) === "failed").length,
      rowsAutoAccepted: rows.filter((row) => decisions.get(row.legendId)?.autoAccepted === true).length,
      candidatesInherited: applied.candidates.filter((candidate) => Boolean(candidate.itemId)).length,
      candidatesWithSuggestion: applied.candidates.filter((candidate) => !candidate.itemId).length,
      candidatesForReview: applied.reviewCandidates.length,
      candidatesBackToPerCandidatePath: applied.remainingTiles.length
    });
    await progress({
      status: "detecting",
      stage: `Jev avaliou a legenda da prancha ${page.pageNumber} · ${vectorTiles.length - applied.remainingTiles.length}/${vectorTiles.length} ocorrência(s) vetorial(is) resolvida(s) pela linha`,
      percent: percentFor(1, 1)
    });
  }
  return result;
}

function choosePython(config: AppConfig, storage: Storage): string {
  return config.pythonBinary && config.pythonBinary !== "python3" ? config.pythonBinary : "python3";
}

function workerProcessFailure(error: unknown): PlanvisionError {
  const candidate = error && typeof error === "object" ? error as NodeJS.ErrnoException & { killed?: boolean } : undefined;
  const detail = (error instanceof Error ? error.message : String(error || "falha sem detalhes")).replace(/\s+/g, " ").slice(0, 300);
  if (candidate?.code === "ETIMEDOUT" || candidate?.killed) {
    return new PlanvisionError("WORKER_TIMEOUT", "A leitura do PDF excedeu o tempo limite; a análise será tentada novamente.", 503, { retryable: true, workerDetail: detail });
  }
  if (candidate?.code === "ENOENT") {
    return new PlanvisionError("WORKER_NOT_AVAILABLE", "O utilitário de leitura do PDF não está disponível no servidor.", 500, { workerDetail: detail });
  }
  return new PlanvisionError("WORKER_PROCESS_FAILED", "O processo de leitura do PDF foi interrompido antes de concluir.", 503, { retryable: true, workerDetail: detail });
}

function outputContractError(problem: string): PlanvisionError {
  const safeProblem = problem.replace(/\s+/g, " ").slice(0, 240);
  return new PlanvisionError("WORKER_CONTRACT_INVALID", `O worker Python retornou uma resposta incompatível: ${safeProblem}`, 500, { problem: safeProblem });
}

function logWorkerContractFailure(logger: LoggerLike, analysisId: string, error: unknown): void {
  if (!(error instanceof PlanvisionError) || error.code !== "WORKER_CONTRACT_INVALID") return;
  const problem = typeof error.details?.problem === "string" ? error.details.problem.slice(0, 240) : error.message.slice(0, 240);
  logger.error("worker_contract_invalid", { analysisId, problem });
}

function shouldFallbackVectorWorker(error: unknown): boolean {
  if (!(error instanceof PlanvisionError)) return false;
  // Timeout consumiu o orçamento total do worker; repetir sem a flag dobraria a espera.
  return error.code === "WORKER_PROCESS_FAILED"
    || (error.code === "WORKER_FAILED" && error.details?.workerCode === "INTERNAL");
}

async function readWorkerValue(storage: Storage, outputPath: string, optional = false): Promise<unknown> {
  let contents: Buffer;
  try {
    contents = await storage.readFile(outputPath);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw outputContractError("arquivo de saída ausente");
    throw error;
  }
  try {
    return JSON.parse(contents.toString("utf8")) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "JSON inválido";
    throw outputContractError(`JSON inválido: ${detail}`);
  }
}

async function runPythonInspection(
  binary: string,
  args: string[],
  outputPath: string,
  storage: Storage,
  analysisId: string,
  logger: LoggerLike,
  timeoutMs: number
): Promise<Inspection> {
  await unlink(outputPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    await execFileAsync(binary, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    let value: unknown;
    try {
      value = await readWorkerValue(storage, outputPath, true);
    } catch (outputError) {
      logWorkerContractFailure(logger, analysisId, outputError);
      throw outputError;
    }
    if (value !== undefined) {
      let failure: ReturnType<typeof parseWorkerFailure>;
      try {
        failure = parseWorkerFailure(value);
      } catch (contractError) {
        logWorkerContractFailure(logger, analysisId, contractError);
        throw contractError;
      }
      if (failure) {
        const mapped = workerFailureToPlanvisionError(failure);
        logger.error("python_worker_failed", { analysisId, code: mapped.code, workerCode: failure.code, detail: failure.detail?.slice(0, 300) });
        throw mapped;
      }
      // A nonzero process exit with malformed output is a contract error, not
      // an opaque child-process failure.
      try {
        parseWorkerOutput(value);
      } catch (contractError) {
        logWorkerContractFailure(logger, analysisId, contractError);
        throw contractError;
      }
    }
    const processFailure = workerProcessFailure(error);
    const detail = processFailure.details?.workerDetail;
    logger.error("python_worker_failed", { analysisId, code: processFailure.code, detail });
    throw processFailure;
  }

  let value: unknown;
  try {
    value = await readWorkerValue(storage, outputPath);
  } catch (contractError) {
    logWorkerContractFailure(logger, analysisId, contractError);
    throw contractError;
  }
  let failure: ReturnType<typeof parseWorkerFailure>;
  try {
    failure = parseWorkerFailure(value);
  } catch (contractError) {
    logWorkerContractFailure(logger, analysisId, contractError);
    throw contractError;
  }
  if (failure) {
    const mapped = workerFailureToPlanvisionError(failure);
    logger.error("python_worker_failed", { analysisId, code: mapped.code, workerCode: failure.code, detail: failure.detail?.slice(0, 300) });
    throw mapped;
  }
  try {
    return parseWorkerOutput(value);
  } catch (error) {
    const problem = error instanceof PlanvisionError ? error.details?.problem : undefined;
    logger.error("worker_contract_invalid", { analysisId, problem: typeof problem === "string" ? problem.slice(0, 240) : "resposta inválida" });
    throw error;
  }
}

async function runInspection(analysisId: string, inputPath: string, storage: Storage, config: AppConfig, catalog: Catalog, logger: LoggerLike, flushTrace?: () => Promise<void>, options: InspectionOptions = {}): Promise<Inspection> {
  const jobDir = await storage.createJobDir(analysisId);
  const artifactRoot = options.artifactName ? path.join(jobDir, options.artifactName) : jobDir;
  const outputPath = path.join(artifactRoot, options.layoutOnly ? "inspection-layout.json" : "inspection.json");
  const previewDir = path.join(artifactRoot, options.layoutOnly ? "layout-previews" : "previews");
  const catalogPath = await storage.writeJson(analysisId, "artifacts/catalog-snapshot.json", {
    version: catalog.version,
    source: catalog.source,
    items: catalog.items.map(({ referenceImages: _referenceImages, ...item }) => item)
  });
  const workerPath = path.resolve(process.cwd(), "python_worker/planvision_pdf.py");
  const binary = await storage.exists(config.pythonBinary) ? config.pythonBinary : choosePython(config, storage);
  const startedAt = Date.now();
  logger.info("pdf_inspection_started", {
    analysisId,
    mode: options.layoutOnly ? "page-layout" : "candidate-detection",
    selectedPages: options.pageNumbers,
    maxPages: config.maxPages,
    previewDpi: config.previewDpi,
    visionDpi: config.visionDpi,
    ...(options.vectorLegendMatch ? { vectorLegendMatch: true } : {})
  });
  await flushTrace?.();
  const args = [workerPath, "--input", inputPath, "--output", outputPath, "--preview-dir", previewDir, "--catalog", catalogPath, "--max-pages", String(config.maxPages), "--preview-dpi", String(config.previewDpi), "--vision-dpi", String(config.visionDpi)];
  if (options.layoutOnly) args.push("--layout-only");
  if (options.pageNumbers?.length) args.push("--only-pages", options.pageNumbers.join(","));
  if (options.forcePlanPages?.length) args.push("--force-plan-pages", options.forcePlanPages.join(","));
  if (options.vectorLegendMatch) args.push("--vector-legend-match");
  let vectorFlagEffective = options.vectorLegendMatch === true;
  let inspection: Inspection;
  try {
    inspection = await runPythonInspection(binary, args, outputPath, storage, analysisId, logger, config.analysisTimeoutMs);
  } catch (error) {
    if (!options.vectorLegendMatch || !shouldFallbackVectorWorker(error)) throw error;
    vectorFlagEffective = false;
    const failure = error as PlanvisionError;
    const failureCode = typeof failure.details?.workerCode === "string" ? failure.details.workerCode : failure.code;
    const reason = typeof failure.details?.workerDetail === "string" ? failure.details.workerDetail : failure.message;
    logger.warn("vector_legend_worker_retry_without_flag", { analysisId, code: failureCode, reason: reason.slice(0, 300) });
    inspection = await runPythonInspection(binary, args.filter((argument) => argument !== "--vector-legend-match"), outputPath, storage, analysisId, logger, config.analysisTimeoutMs);
    inspection.warnings.push(`A comparação vetorial falhou (código ${failureCode}); a análise foi repetida sem esse recurso e seguiu pelas trilhas disponíveis.`);
    logger.warn("vector_legend_fallback_completed", { analysisId, code: failureCode, reason: reason.slice(0, 300) });
  }
  const failedVectorPages = options.vectorLegendMatch
    ? inspection.pages.filter((page) => page.vectorLegendAvailable === false
      && ["error", "module_unavailable", "pdf_unavailable", "render_unavailable"].includes((page as PipelinePage & { vectorLegendReason?: string }).vectorLegendReason || ""))
    : [];
  if (failedVectorPages.length > 0) {
    const pageNumbers = failedVectorPages.map((page) => page.pageNumber);
    const warning = `A comparação vetorial guiada pela legenda falhou nas pranchas ${pageNumbers.join(", ")} (código VECTOR_LEGEND_FAILED); essas páginas seguiram pelas trilhas disponíveis.`;
    inspection.warnings.push(warning);
    logger.warn("vector_legend_match_degraded", { analysisId, code: "VECTOR_LEGEND_FAILED", pageNumbers });
  }
  inspection.vectorLegendMatchEnabled = vectorFlagEffective;
  logger.info("pdf_inspection_completed", {
    analysisId,
    durationMs: Date.now() - startedAt,
    mode: options.layoutOnly ? "page-layout" : "candidate-detection",
    pages: inspection.pages.length,
    identifiedPageCount: inspection.pages.length,
    identifiedPages: inspection.pages.slice(0, 12).map((page) => ({
      pageNumber: page.pageNumber,
      sheetType: page.sheetType,
      candidates: page.visionTiles?.length || 0
    })),
    candidates: inspection.pages.reduce((total, page) => total + (page.visionTiles?.length || 0), 0),
    candidatesWithVisualVectors: inspection.pages.reduce((total, page) => total + (page.visionTiles || []).filter((tile) => (tile.visualMatches?.length || 0) > 0).length, 0),
    visualMatchOptions: inspection.pages.reduce((total, page) => total + (page.visionTiles || []).reduce((pageTotal, tile) => pageTotal + (tile.visualMatches?.length || 0), 0), 0),
    candidatesByDetectionMethod: inspection.pages.flatMap((page) => page.visionTiles || []).reduce<Record<string, number>>((counts, tile) => {
      const method = tile.detectionMethod || "unknown";
      counts[method] = (counts[method] || 0) + 1;
      return counts;
    }, {}),
    baselineFindings: inspection.findings.length,
    warnings: inspection.warnings.length,
    ...(options.vectorLegendMatch ? {
      vectorLegendMatch: true,
      vectorLegendPages: inspection.pages.filter((page) => page.vectorLegendAvailable === true).length,
      vectorCandidates: inspection.pages.reduce((total, page) => total + (page.visionTiles || []).filter(isVectorLegendTile).length, 0)
    } : {})
  });
  return inspection;
}

async function prepareIt4References(activeItemIds: string[], catalog: Catalog, storage: Storage, config: AppConfig, logger: LoggerLike, flushTrace?: () => Promise<void>): Promise<ReferenceImage[]> {
  const visionModelEnabled = config.visionProvider === "gemini"
    ? Boolean(config.gemini.apiKey)
    : config.muse.enabled && Boolean(config.muse.apiKey);
  if (!visionModelEnabled || !config.it4PdfPath || activeItemIds.length === 0 || !(await storage.exists(config.it4PdfPath))) return [];
  logger.info("it4_references_started", { activeItems: activeItemIds.length });
  await flushTrace?.();
  const itemsByPage = new Map<number, CatalogItem[]>();
  for (const itemId of activeItemIds) {
    const item = catalog.items.find((candidate) => candidate.id === itemId);
    if (!item?.referencePage) continue;
    const pageItems = itemsByPage.get(item.referencePage) || [];
    pageItems.push(item);
    itemsByPage.set(item.referencePage, pageItems);
  }
  const pages = [...itemsByPage.keys()].sort((a, b) => a - b);
  const references: ReferenceImage[] = [];
  const directory = storage.runtimePath("it4"); await mkdir(directory, { recursive: true });
  for (const page of pages) {
    const destination = path.join(directory, `it4-page-${String(page).padStart(3, "0")}.png`);
    if (!(await storage.exists(destination))) {
      try {
        await execFileAsync("pdftoppm", ["-png", "-r", "144", "-f", String(page), "-l", String(page), "-singlefile", config.it4PdfPath, destination.replace(/\.png$/, "")], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
      } catch (error) {
        logger.warn("it4_reference_failed", { page, message: error instanceof Error ? error.message : "erro desconhecido" });
      }
    }
    if (await storage.exists(destination)) {
      references.push({
        page,
        path: destination,
        itemIds: (itemsByPage.get(page) || []).map((item) => item.id)
      });
    }
  }
  logger.info("it4_references_completed", { pages: references.length, items: references.reduce((total, reference) => total + (reference.itemIds?.length || 0), 0) });
  return references;
}

async function prepareSymbolPhotoReferences(
  pages: PipelinePage[],
  catalog: Catalog,
  repo: AnalysisRepository,
  logger: LoggerLike,
  flushTrace?: () => Promise<void>
): Promise<ReferenceImage[]> {
  const scoreByItem = new Map<string, number>();
  const observedText = pages.flatMap((page) => page.visionTiles || []).flatMap((tile) => [tile.anchorText, ...(tile.nearbyCodeTexts || [])])
    .filter((value): value is string => Boolean(value)).map((value) => value.toLocaleLowerCase("pt-BR"));
  for (const page of pages) for (const tile of page.visionTiles || []) {
    for (const [rank, match] of (tile.visualMatches || []).entries()) scoreByItem.set(match.itemId, (scoreByItem.get(match.itemId) || 0) + Math.max(1, 4 - rank));
  }
  for (const item of catalog.items) {
    const searchable = [item.name, ...item.aliases].map((value) => value.toLocaleLowerCase("pt-BR"));
    const evidenceMatches = observedText.filter((text) => searchable.some((term) => term.length > 1 && text.includes(term)));
    if (evidenceMatches.length) scoreByItem.set(item.id, (scoreByItem.get(item.id) || 0) + evidenceMatches.length * 5);
  }
  const referencedItems = catalog.items.filter((item) => (item.referenceImageIds?.length || 0) > 0)
    .sort((left, right) => (scoreByItem.get(right.id) || 0) - (scoreByItem.get(left.id) || 0)
      || Number(right.origin === "custom") - Number(left.origin === "custom")
      || left.id.localeCompare(right.id));
  const selected = referencedItems.slice(0, 12);
  if (referencedItems.length > selected.length) {
    logger.info("symbol_reference_image_limit", { availableItems: referencedItems.length, selectedItems: selected.length, limit: 12 });
  }
  const imageIds = selected.flatMap((item) => item.referenceImageIds?.slice(0, 1) || []);
  if (!imageIds.length) return [];
  await flushTrace?.();
  const images = await repo.getSymbolReferenceImages(imageIds);
  const itemByImage = new Map(selected.flatMap((item) => (item.referenceImageIds || []).map((id) => [id, item] as const)));
  const references = images.flatMap((image) => {
    const item = itemByImage.get(image.id);
    return item && image.dataBase64 ? [{
      imageBase64: image.dataBase64,
      mediaType: image.mediaType,
      itemIds: [item.id],
      label: `Foto cadastrada para ${item.name}`
    }] : [];
  });
  logger.info("symbol_reference_images_ready", { items: selected.length, images: references.length });
  await flushTrace?.();
  return references;
}

export async function finalizeReports(id: string, repo: AnalysisRepository, storage: Storage, _catalog?: Catalog): Promise<void> {
  const reportStartedAt = Date.now();
  const analysis = await repo.getAnalysis(id);
  if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
  const catalog = await repo.getCatalogForAnalysis(id);
  const sheets = await repo.listSheets(id);
  const findings = await repo.listFindings(id);
  const candidates = await repo.listCandidates(id);
  const activeItemIds = await repo.getActiveItemIds(id);
  const input = { analysis, activeItemIds, sheets, findings, candidates, catalog, provider: analysis.provider || "baseline-vector-cv" };
  const csv = buildCsv(input);
  const markdown = buildMarkdown(input);
  const csvPath = await storage.writeText(id, "artifacts/quantificacao.csv", csv);
  const markdownPath = await storage.writeText(id, "artifacts/relatorio.md", markdown);
  await repo.replaceArtifacts(id, [
    { kind: "csv", path: csvPath, sha256: await storage.hashFile(csvPath) },
    { kind: "md", path: markdownPath, sha256: await storage.hashFile(markdownPath) }
  ], { durationMs: Date.now() - reportStartedAt });
}

export type RunAnalysisOptions = { propagateFailures?: boolean };

export async function runAnalysis(
  id: string,
  repo: AnalysisRepository,
  storage: Storage,
  catalog: Catalog,
  config: AppConfig,
  logger: LoggerLike,
  executionAttempt = 0,
  options: RunAnalysisOptions = {}
): Promise<void> {
    const trace = new AnalysisTraceLogger(logger, id);
  try {
    const analysis = await repo.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    catalog = await repo.getCatalogForAnalysis(id);
    trace.info("analysis_started", { filename: analysis.originalFilename });
    const updateProgress = async (update: ProgressUpdate): Promise<void> => {
      // Normalize fractional page spans before they reach the integer DB column.
      const normalizedUpdate = normalizeProgressUpdate(update);
      await repo.updateProgress(id, normalizedUpdate, executionAttempt);
      trace.info("analysis_progress", normalizedUpdate);
      await persistAnalysisTrace(trace, id, storage, logger);
    };
    const inputPath = path.join(storage.jobDir(id), "original.pdf");
    const jevRequested = Boolean(config.jev?.enabled);
    const jevIssue = jevRequested && config.jev ? jevConfigurationError(config.jev, runtimeEnvironment.nodeEnvironment === "production") : undefined;
    const usingJev = jevRequested && !jevIssue && Boolean(config.jev);
    const museIssue = config.muse.enabled ? museConfigurationError(config.muse) : undefined;
    const geminiIssue = config.visionProvider === "gemini" ? geminiConfigurationError(config.gemini) : undefined;
    if (jevIssue) {
      throw new PlanvisionError("AI_PROVIDER_CONFIGURATION_INVALID", `A análise não pode iniciar: ${jevIssue}. Configure o Jev no ambiente ou nas configurações salvas.`, 503);
    }
    if (config.visionProvider === "muse" && config.muse.enabled && museIssue) {
      throw new PlanvisionError("AI_PROVIDER_CONFIGURATION_INVALID", `A análise não pode iniciar: ${museIssue}. Configure o Muse no ambiente ou nas configurações salvas.`, 503);
    }
    if (config.visionProvider === "gemini" && geminiIssue) {
      throw new PlanvisionError("AI_PROVIDER_CONFIGURATION_INVALID", `A análise não pode iniciar: ${geminiIssue}. Configure o Gemini no ambiente ou nas configurações salvas.`, 503);
    }
    const museAvailable = config.visionProvider === "muse" && config.muse.enabled && !museIssue;
    const geminiAvailable = config.visionProvider === "gemini" && !geminiIssue;
    const usingMuse = !usingJev && museAvailable;
    const usingGemini = !usingJev && geminiAvailable;
    const usingAi = usingJev || usingMuse || usingGemini;
    const visualProvider = geminiAvailable ? new GeminiFlashProvider(config.gemini)
      : museAvailable ? new MuseSparkProvider(config.muse) : undefined;
    const visualProviderKey = config.visionProvider;
    const visualProviderLabel = visualProviderKey === "gemini" ? "Gemini" : "Muse";
    const visualEvent = (event: string): string => visualProviderKey === "gemini" ? event.replace(/^muse_/, "gemini_") : event;
    const layoutVision = usingAi ? visualProvider : undefined;
    const provenance = buildAnalysisProvenance(config, catalog, {
      usingJev,
      usingMuse,
      usingGemini,
      museForPageSegmentation: Boolean(layoutVision && visualProviderKey === "muse"),
      geminiForPageSegmentation: Boolean(layoutVision && visualProviderKey === "gemini"),
      museAvailableForCandidateDescription: Boolean(usingJev && !config.jev?.imagesEnabled && layoutVision && visualProviderKey === "muse"),
      geminiAvailableForCandidateDescription: Boolean(usingJev && !config.jev?.imagesEnabled && layoutVision && visualProviderKey === "gemini")
    });
    await repo.recordAnalysisExecutionStarted(id, provenance, executionAttempt);
    const executionMetrics: NonNullable<AnalysisProvenance["execution"]> = {
      pagesInspected: 0,
      layoutPagesSubmitted: 0,
      layoutPagesSucceeded: 0,
      layoutScopesApplied: 0,
      layoutCandidatesPreservedOnUncertainty: 0,
      candidatesDetected: 0,
      candidatesSentToMuseDescription: 0,
      candidatesDescribedByMuse: 0,
      candidatesSentToMuseClassification: 0,
      museDecisionsReturned: 0,
      candidatesSentToMuseFallback: 0,
      candidatesSentToGeminiDescription: 0,
      candidatesDescribedByGemini: 0,
      candidatesSentToGeminiClassification: 0,
      geminiDecisionsReturned: 0,
      candidatesSentToGeminiFallback: 0,
      candidatesSentToJev: 0,
      jevDecisionsReturned: 0,
      findingsReturned: 0,
      candidatesReturned: 0,
      stageDurationsMs: {
        pdfInspection: 0,
        pageSegmentation: 0,
        localDetection: 0,
        museVisualDescription: 0,
        jevClassification: 0,
        museClassification: 0,
        legacyVisualFallback: 0,
        geminiVisualDescription: 0,
        geminiClassification: 0,
        geminiFallback: 0,
        ...(config.vectorLegendMatchEnabled === true ? { legendClassification: 0 } : {})
      },
      stageFailures: {
        pageSegmentation: 0,
        jevClassification: 0,
        museClassification: 0,
        legacyVisualFallback: 0,
        geminiClassification: 0,
        geminiFallback: 0,
        ...(config.vectorLegendMatchEnabled === true ? { legendClassification: 0 } : {})
      }
    };
    // The vector legend lane is opt-in; with the flag off nothing below
    // changes the worker call, the progress stages or the metrics.
    const vectorLaneEnabled = config.vectorLegendMatchEnabled === true;
    if (vectorLaneEnabled) {
      Object.assign(executionMetrics, {
        legendRowsDetected: 0,
        legendRowsClassified: 0,
        vectorCandidates: 0,
        candidatesFallbackToImages: 0,
        vectorPages: 0,
        nonVectorPages: 0,
        clusterGroups: 0,
        propagatedCandidates: 0
      });
      executionMetrics.stageDurationsMs!.legendClassification = 0;
    }
    trace.info("analysis_execution_provenance_recorded", {
      decisionProvider: provenance.models.decisionProvider,
      catalogVersion: provenance.catalog.version,
      museForPageSegmentation: provenance.models.muse.usedForPageSegmentation,
      geminiForPageSegmentation: provenance.models.gemini.usedForPageSegmentation,
      jevModel: provenance.models.jev.model,
      museModel: provenance.models.muse.model,
      geminiModel: provenance.models.gemini.model,
      ...(vectorLaneEnabled ? { vectorLegendMatch: true } : {})
    });
    // Without page segmentation the first worker call already produces the
    // candidates, so it is the one that runs the vector matcher.
    const firstInspectionMatchesLegend = vectorLaneEnabled && !layoutVision;
    const firstInspectionStage = firstInspectionMatchesLegend
      ? vectorMatchInspectionStage({ layoutSegmentation: false })
      : layoutVision ? "Preparando páginas para identificar planta, legenda e informações" : "Lendo estrutura do PDF";
    await updateProgress({
      status: "inspecting",
      stage: firstInspectionStage,
      percent: 15
    });
    const inspectionStartedAt = Date.now();
    const firstInspection = runInspection(
      id,
      inputPath,
      storage,
      config,
      catalog,
      trace,
      () => persistAnalysisTrace(trace, id, storage, logger),
      { layoutOnly: Boolean(layoutVision), ...(firstInspectionMatchesLegend ? { vectorLegendMatch: true } : {}) }
    );
    const inspection = firstInspectionMatchesLegend
      ? await withProgressHeartbeat(firstInspection, VECTOR_LANE_HEARTBEAT_MS, (elapsedMs) => updateProgress({
        status: "inspecting",
        stage: vectorMatchHeartbeatStage(firstInspectionStage, elapsedMs),
        percent: 15
      }))
      : await firstInspection;
    executionMetrics.stageDurationsMs!.pdfInspection! += Date.now() - inspectionStartedAt;
    if (firstInspectionMatchesLegend) {
      for (const page of inspection.pages) {
        const excludedLegacy = discardLegacyTilesInVectorLegendRegions(page);
        if (excludedLegacy > 0) trace.info("vector_legend_legacy_tiles_excluded", { page: page.pageNumber, candidates: excludedLegacy });
      }
    }
    const localSheetTypes = new Map(inspection.pages.map((page) => [page.pageNumber, page.sheetType]));
    await persistAnalysisTrace(trace, id, storage, logger);
    const warnings = [...inspection.warnings];
    let provider = inspection.provider || "baseline-vector-cv";
    const layoutFailureReasons = new Map<number, string>();
    if (layoutVision) {
      const layoutPages = inspection.pages.filter((page) => page.layoutPreviewPath || page.previewPath);
      const pageSegmentationStartedAt = Date.now();
      executionMetrics.layoutPagesSubmitted = layoutPages.length;
      trace.info(visualEvent("muse_page_layout_stage_started"), { pages: layoutPages.length, beforeCandidateClassification: true });
      await persistAnalysisTrace(trace, id, storage, logger);
      await updateProgress({ status: "detecting", stage: `${visualProviderLabel} lendo as páginas inteiras e separando planta, legenda, detalhes e informações`, percent: 34 });
      const configuredRetries = visualProviderKey === "gemini" ? config.gemini.layoutRetries : config.muse.layoutRetries;
      const maxLayoutRetries = Math.max(0, Math.min(3, Math.floor(configuredRetries ?? 1)));
      const maxLayoutAttempts = maxLayoutRetries + 1;
      for (const [layoutIndex, page] of layoutPages.entries()) {
        trace.info(visualEvent("muse_page_layout_started"), { page: page.pageNumber, image: "full_page_reduced_preview" });
        await persistAnalysisTrace(trace, id, storage, logger);
        try {
          let layout: Awaited<ReturnType<typeof layoutVision.analyzePageLayout>> | undefined;
          let attemptsPerformed = 0;
          for (let attempt = 1; attempt <= maxLayoutAttempts; attempt += 1) {
            attemptsPerformed = attempt;
            try {
              const nextLayout = await layoutVision.analyzePageLayout(page, trace, { attempt, previousLayout: layout });
              layout = nextLayout;
              trace.info(visualEvent("muse_page_layout_attempt_completed"), {
                page: page.pageNumber,
                attempt,
                maxLayoutRetries,
                pageType: nextLayout.pageType,
                confidence: nextLayout.confidence,
                regions: nextLayout.regions.length,
                reliable: isReliablePageLayout(nextLayout)
              });
              if (isReliablePageLayout(nextLayout)) break;
              if (attempt < maxLayoutAttempts) {
                trace.info(visualEvent("muse_page_layout_retry_scheduled"), {
                  page: page.pageNumber,
                  attempt,
                  maxLayoutRetries,
                  trigger: "no_reliable_plan_region",
                  pageType: nextLayout.pageType,
                  confidence: nextLayout.confidence
                });
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : "erro desconhecido";
              trace.warn(visualEvent("muse_page_layout_attempt_failed"), { page: page.pageNumber, attempt, maxLayoutRetries, message });
              if (attempt >= maxLayoutAttempts) {
                if (!layout) throw error;
                break;
              }
              trace.info(visualEvent("muse_page_layout_retry_scheduled"), {
                page: page.pageNumber,
                attempt,
                maxLayoutRetries,
                trigger: "request_failed"
              });
            }
          }
          if (!layout) throw new Error(`${visualProviderLabel} não retornou uma delimitação utilizável para esta prancha`);
          executionMetrics.layoutPagesSucceeded += 1;
          page.layoutPageType = layout.pageType;
          page.layoutConfidence = layout.confidence;
          page.scopeRegions = layout.regions;
          const hasConfidentPlanRegion = layout.regions.some((region) => region.kind === "building_plan" && region.confidence >= 0.75);
          if (hasConfidentPlanRegion || ((layout.pageType === "plan" || layout.pageType === "mixed") && layout.confidence >= 0.75)) {
            page.sheetType = "plan";
          } else if (layout.pageType === "informational" && layout.confidence >= 0.9) {
            const dominantInformationRegion = [...layout.regions]
              .filter((region) => region.kind !== "building_plan" && region.kind !== "other")
              .sort((left, right) => right.confidence - left.confidence)[0];
            page.sheetType = dominantInformationRegion?.kind === "legend" ? "legend"
              : dominantInformationRegion?.kind === "technical_detail" ? "detail"
                : dominantInformationRegion?.kind === "schedule" ? "schedule" : "unknown";
          }
          const scope = applyPageLayoutScope(page);
          if (!scope.applied) {
            trace.info(visualEvent("muse_page_layout_uncertain"), {
              page: page.pageNumber,
              pageType: layout.pageType,
              confidence: layout.confidence,
              regionDetails: layout.regions,
              regionCount: layout.regions.length,
              attemptsPerformed,
              candidateDetectionPending: true
            });
          } else {
            trace.info(visualEvent("muse_page_layout_completed"), {
              page: page.pageNumber,
              pageType: layout.pageType,
              confidence: layout.confidence,
              attemptsPerformed,
              regions: layout.regions.length,
              regionKinds: layout.regions.reduce<Record<string, number>>((counts, region) => {
                counts[region.kind] = (counts[region.kind] || 0) + 1;
                return counts;
              }, {}),
              candidatesBefore: scope.before,
              candidatesInPlanAreas: scope.after,
              candidatesOutsidePlanAreas: scope.before - scope.after
            });
          }
        } catch (error) {
          executionMetrics.stageFailures!.pageSegmentation! += 1;
          const message = error instanceof Error ? error.message : "erro desconhecido";
          layoutFailureReasons.set(page.pageNumber, message);
          page.scopeApplied = false;
          trace.warn(visualEvent("muse_page_layout_failed"), { page: page.pageNumber, candidateDetectionPending: true, message });
        }
        const percent = 34 + Math.floor(((layoutIndex + 1) / Math.max(1, layoutPages.length)) * 8);
        const pageState = page.layoutPageType && page.layoutConfidence !== undefined
          ? `${page.layoutPageType} · confiança ${Math.round(page.layoutConfidence * 100)}%`
          : "áreas mantidas para conferência";
        await updateProgress({ status: "detecting", stage: `${visualProviderLabel} delimitou a prancha ${page.pageNumber} · ${pageState}`, percent });
      }
      executionMetrics.stageDurationsMs!.pageSegmentation! += Date.now() - pageSegmentationStartedAt;
    }
    if (layoutVision) {
      const targets = planDetectionTargets(inspection.pages, localSheetTypes);
      trace.info("page_layout_detection_targets_ready", {
        pagesInspected: inspection.pages.length,
        pagesSentToDetector: targets.pageNumbers,
        pagesForcedByVisionModel: targets.forcePlanPages,
        pagesSkippedAsInformational: inspection.pages.length - targets.pageNumbers.length
      });
      await persistAnalysisTrace(trace, id, storage, logger);
      // With the vector lane every inspected page goes through the matcher
      // exactly once, whatever the segmentation decided. Legacy detection
      // keeps targeting only the delimited pages.
      const vectorMatchPages = vectorLaneEnabled
        ? [...new Set([...targets.pageNumbers, ...inspection.pages.map((page) => page.pageNumber)])].sort((left, right) => left - right)
        : [];
      if (vectorLaneEnabled) {
        trace.info("vector_legend_match_pages_ready", {
          pages: vectorMatchPages.length,
          delimitedPages: targets.pageNumbers.length,
          pagesOutsideDelimitedTargets: vectorMatchPages.filter((pageNumber) => !targets.pageNumbers.includes(pageNumber)).length
        });
      }
      if (targets.pageNumbers.length > 0 || vectorMatchPages.length > 0) {
        const detectionStage = vectorLaneEnabled
          ? vectorMatchInspectionStage({ layoutSegmentation: true, totalPages: vectorMatchPages.length, delimitedPages: targets.pageNumbers.length })
          : `Detector local procurando símbolos em ${targets.pageNumbers.length} prancha(s) delimitada(s)`;
        await updateProgress({ status: "detecting", stage: detectionStage, percent: 43 });
        const localDetectionStartedAt = Date.now();
        const detection = runInspection(
          id,
          inputPath,
          storage,
          config,
          catalog,
          trace,
          () => persistAnalysisTrace(trace, id, storage, logger),
          vectorLaneEnabled
            ? { pageNumbers: vectorMatchPages, forcePlanPages: targets.forcePlanPages, artifactName: "layout-detection", vectorLegendMatch: true }
            : { pageNumbers: targets.pageNumbers, forcePlanPages: targets.forcePlanPages, artifactName: "layout-detection" }
        );
        const detected = vectorLaneEnabled
          ? await withProgressHeartbeat(detection, VECTOR_LANE_HEARTBEAT_MS, (elapsedMs) => updateProgress({
            status: "detecting",
            stage: vectorMatchHeartbeatStage(detectionStage, elapsedMs),
            percent: 43
          }))
          : await detection;
        warnings.push(...detected.warnings);
        if (vectorLaneEnabled) {
          inspection.vectorLegendMatchEnabled = inspection.vectorLegendMatchEnabled !== false && detected.vectorLegendMatchEnabled !== false;
        }
        executionMetrics.stageDurationsMs!.localDetection! += Date.now() - localDetectionStartedAt;
        const detectedPages = new Map(detected.pages.map((page) => [page.pageNumber, page]));
        const vectorOnlyPageNumbers = new Set<number>();
        for (const page of inspection.pages) {
          const detectedPage = detectedPages.get(page.pageNumber);
          if (!detectedPage) continue;
          if (vectorLaneEnabled) {
            adoptVectorPageData(page, detectedPage);
            if (!targets.pageNumbers.includes(page.pageNumber)) {
              // The legacy detector did not target this page; only the vector
              // lane is adopted, and the layout scope cannot discard it.
              vectorOnlyPageNumbers.add(page.pageNumber);
              const vectorTiles = (detectedPage.visionTiles || []).filter(isVectorLegendTile);
              page.visionTiles = vectorTiles;
              trace.info("vector_legend_scope_bypassed", {
                page: page.pageNumber,
                legacyDetectorRan: false,
                layoutModel: visualProviderKey,
                vectorCandidates: vectorTiles.length,
                candidatesOutsideLayoutScope: vectorTilesOutsideLayoutScope(page, vectorTiles)
              });
              continue;
            }
          }
          page.previewPath = detectedPage.previewPath || page.previewPath;
          page.visionTiles = detectedPage.visionTiles || [];
          page.projectLegendPath = detectedPage.projectLegendPath;
          page.projectLegendItems = detectedPage.projectLegendItems;
          page.countRegion = detectedPage.countRegion || page.countRegion;
          page.excludedRegions = detectedPage.excludedRegions || page.excludedRegions;
          const legacyInLegendRegions = vectorLaneEnabled ? discardLegacyTilesInVectorLegendRegions(page) : 0;
          if (legacyInLegendRegions > 0) trace.info("vector_legend_legacy_tiles_excluded", { page: page.pageNumber, candidates: legacyInLegendRegions });
          const scope = applyPageLayoutScope(page);
          if (vectorLaneEnabled) {
            // The matcher's own regions are authoritative for its lane: put
            // back vector occurrences the layout scope dropped and record them.
            const detectedTiles = detectedPage.visionTiles || [];
            const vectorTiles = detectedTiles.filter(isVectorLegendTile);
            if (vectorTiles.length > 0) {
              const kept = new Set(page.visionTiles || []);
              const outside = vectorTiles.filter((tile) => !kept.has(tile)).length;
              if (outside > 0) page.visionTiles = detectedTiles.filter((tile) => kept.has(tile) || isVectorLegendTile(tile));
              trace.info("vector_legend_scope_bypassed", {
                page: page.pageNumber,
                legacyDetectorRan: true,
                layoutModel: visualProviderKey,
                vectorCandidates: vectorTiles.length,
                candidatesOutsideLayoutScope: outside,
                scopeApplied: scope.applied
              });
            }
          }
          trace.info("local_page_candidates_detected", {
            page: page.pageNumber,
            detectionCount: scope.before,
            candidatesInsidePlanAreas: scope.after,
            scopeApplied: scope.applied,
            forcedByVisionModel: targets.forcePlanPages.includes(page.pageNumber)
          });
        }
        // Baseline findings of pages only scanned for the vector lane stay out,
        // as they would without the flag.
        inspection.findings.push(...(vectorOnlyPageNumbers.size > 0
          ? detected.findings.filter((finding) => !vectorOnlyPageNumbers.has(finding.pageNumber))
          : detected.findings));
        warnings.push(...detected.warnings);
        inspection.activeItemIds = [...new Set([...inspection.activeItemIds, ...detected.activeItemIds])];
        provider = detected.provider || provider;
      }
      const layoutPages = inspection.pages.filter((page) => page.layoutPreviewPath || page.previewPath);
      executionMetrics.layoutScopesApplied = layoutPages.filter((page) => page.scopeApplied === true).length;
      for (const page of layoutPages) {
        if (page.scopeApplied !== false) continue;
        // Vector occurrences are not "preserved on uncertainty": the matcher's
        // regions decide them, so they stay out of this count and warning.
        const candidateCount = (page.visionTiles || []).filter((tile) => !vectorLaneEnabled || !isVectorLegendTile(tile)).length;
        executionMetrics.layoutCandidatesPreservedOnUncertainty += candidateCount;
        const reason = layoutFailureReasons.get(page.pageNumber);
        if (!targets.pageNumbers.includes(page.pageNumber)) {
          const vectorCovered = vectorLaneEnabled && page.vectorLegendAvailable === true;
          warnings.push(vectorCovered
            ? `A segmentação visual não confirmou a área útil na prancha ${page.pageNumber}; o detector local não analisou esta página, mas a legenda vetorial foi processada. Confira as ocorrências vetoriais e os itens não cobertos pela legenda.`
            : reason
              ? `${visualProviderLabel} não conseguiu delimitar a prancha ${page.pageNumber}; o detector local não analisou esta página. Defina a área útil antes de iniciar a análise de itens. Motivo: ${reason}`
              : `${visualProviderLabel} não confirmou uma área útil na prancha ${page.pageNumber}; o detector local não analisou esta página. Defina a área útil antes de iniciar a análise de itens.`);
        } else if (candidateCount > 0) {
          warnings.push(`${visualProviderLabel} não delimitou com confiança a área útil da prancha ${page.pageNumber}; ${candidateCount} candidato(s) fora das regiões identificadas como legenda, notas ou carimbo foram mantidos para conferência e não entram na contagem automática.`);
        } else {
          warnings.push(`${visualProviderLabel} não delimitou com confiança a área útil da prancha ${page.pageNumber}; nenhum candidato fora das regiões excluídas foi encontrado e esta prancha não gerou contagem automática.`);
        }
        trace.info(visualEvent("muse_page_layout_uncertain_after_detection"), {
          page: page.pageNumber,
          candidateDetectionRan: targets.pageNumbers.includes(page.pageNumber),
          candidatesPreservedForReview: candidateCount,
          knownNonPlanRegionsExcluded: true,
          failureReason: reason
        });
      }
    }
    executionMetrics.pagesInspected = inspection.pages.length;
    executionMetrics.candidatesDetected = inspection.pages.reduce((sum, page) => sum + (page.visionTiles?.length || 0), 0);
    if (vectorLaneEnabled) {
      const vectorSummary = summarizeVectorPages(inspection.pages);
      executionMetrics.vectorPages = vectorSummary.vectorPages;
      executionMetrics.nonVectorPages = vectorSummary.nonVectorPages;
      executionMetrics.legendRowsDetected = vectorSummary.legendRowsDetected;
      executionMetrics.vectorCandidates = vectorSummary.vectorCandidates;
      trace.info("vector_legend_inspection_summary", {
        pages: inspection.pages.length,
        vectorPages: vectorSummary.vectorPages,
        nonVectorPages: vectorSummary.nonVectorPages,
        pagesByContentKind: vectorSummary.kinds,
        legendPages: vectorSummary.legendPages,
        legendRowsDetected: vectorSummary.legendRowsDetected,
        vectorCandidates: vectorSummary.vectorCandidates,
        candidatesLinkedToLegendRow: vectorSummary.candidatesLinkedToLegendRow,
        candidatesWithCodeOnly: vectorSummary.candidatesWithCodeOnly,
        candidatesInClusterGroups: vectorSummary.candidatesInClusterGroups
      });
      await persistAnalysisTrace(trace, id, storage, logger);
    }
    inspection.findings = inspection.findings.filter((finding) => {
      const page = inspection.pages.find((entry) => entry.pageNumber === finding.pageNumber);
      if (!page?.scopeApplied) return true;
      const [x, y] = center(finding.bbox);
      return pointIsInConfirmedPlan(page, x, y);
    });
    inspection.findings = keepUnscopedFindingsForReview(inspection.findings, inspection.pages);
    const localFallbackFindings = keepUnscopedFindingsForReview(
      [...inspection.findings, ...projectCodeFindings(inspection.pages, catalog)],
      inspection.pages
    );
    // In the AI path, local labels and code-to-catalog mappings are evidence
    // for the candidate state, not findings that can be counted before Jev
    // (or the configured fallback) makes the class decision. Keep only local
    // non-candidate measurements as baseline output.
    const baselineFindings = usingAi
      ? inspection.findings.filter((finding) => !finding.evidence.candidateId)
      : localFallbackFindings;
    let findings = [...baselineFindings];
    if (jevIssue) {
      warnings.push(`Jev não foi iniciado: ${jevIssue}.${usingGemini ? " O Gemini será usado como alternativa." : usingMuse ? " O Muse será usado como alternativa." : " O resultado usará o baseline local para conferência."}`);
      trace.warn("jev_configuration_invalid", { reason: jevIssue });
    }
    if (config.visionProvider === "muse" && museIssue && !usingJev) {
      warnings.push(`Muse Spark 1.3 não foi iniciado: ${museIssue}. O baseline local continuará disponível para conferência.`);
      trace.warn("muse_configuration_invalid", { reason: museIssue });
    }
    if (config.visionProvider === "gemini" && geminiIssue && !usingJev) {
      warnings.push(`Gemini Flash não foi iniciado: ${geminiIssue}. O baseline local continuará disponível para conferência.`);
      trace.warn("gemini_configuration_invalid", { reason: geminiIssue });
    }
    if (usingJev && config.visionProvider === "muse" && config.muse.enabled && museIssue) {
      warnings.push(`Muse não está disponível para descrever os candidatos: ${museIssue}. Jev receberá as evidências geométricas locais e a biblioteca estruturada.`);
      trace.warn("muse_visual_description_unavailable", { reason: museIssue });
    }
    if (usingJev && config.visionProvider === "gemini" && geminiIssue) {
      warnings.push(`Gemini não está disponível para descrever os candidatos: ${geminiIssue}. Jev receberá as evidências geométricas locais e a biblioteca estruturada.`);
      trace.warn("gemini_visual_description_unavailable", { reason: geminiIssue });
    }
    if (usingJev && layoutVision) trace.info(`${visualProviderKey}_selected_with_jev_visual_description`, {
      jevModel: config.jev?.model,
      visualModel: visualProviderKey === "gemini" ? config.gemini.model : config.muse.model
    });
    if (!usingJev && !usingMuse && !usingGemini) {
      warnings.push("Nenhum provedor de decisão está ativo; o resultado usa o baseline local e deve ser tratado como uma pré-contagem para conferência.");
    }
    if (inspection.activeItemIds.length === 0) trace.info("project_legend_not_required_for_scope", { pages: inspection.pages.length, decisionScope: "full_symbol_library" });
    if (!inspection.pages.some((page) => page.sheetType === "plan")) warnings.push("Nenhuma prancha foi identificada como planta para contagem.");
    if (!usingAi && inspection.pages.some((page) => page.sheetType === "plan") && findings.length === 0) warnings.push("Nenhuma ocorrência foi confirmada automaticamente; confira a planta e adicione os itens necessários.");

    await updateProgress({ status: "detecting", stage: usingJev ? "Preparando evidências para o Jev" : usingGemini ? "Comparando evidências visuais com Gemini Flash" : usingMuse ? "Comparando evidências visuais" : "Localizando símbolos visuais", percent: 45 });
    let modelCandidates: VisionCandidate[] = [];
    let jevWasInvoked = false;
    const decisionItems = usingAi ? catalog.items : [];
    if (usingAi && decisionItems.length === 0) {
      warnings.push("A biblioteca de símbolos está vazia; as evidências visuais ficaram para conferência manual.");
      trace.info("ai_skipped_empty_catalog", { pages: inspection.pages.filter((page) => page.sheetType === "plan").length });
    } else if (usingAi) {
      const jev = usingJev && config.jev ? new JevSystemOneProvider(config.jev) : undefined;
      const vision = layoutVision;
      const modelFindings: VisionCandidate[] = [];
      const references = vision
        ? [
            ...await prepareIt4References(decisionItems.map((item) => item.id), catalog, storage, config, trace, () => persistAnalysisTrace(trace, id, storage, logger)),
            ...await prepareSymbolPhotoReferences(inspection.pages, catalog, repo, trace, () => persistAnalysisTrace(trace, id, storage, logger))
          ]
        : [];
      // Local vector labels and candidate detections remain evidence. They do
      // not keep a physical symbol out of Jev's structured class decision.
      const resolvedCandidateIds = new Set<string>();
      const planPages = inspection.pages.filter((candidate) => candidate.sheetType === "plan" && candidate.previewPath);
      let reviewedOccurrenceExamples: HumanReviewedOccurrenceExample[] = [];
      let reviewedRejectionExamples: Awaited<ReturnType<typeof repo.listHumanReviewedRejectionExamples>> = [];
      if (jev && config.jev?.useHumanReviewedExamples !== false) {
        try {
          reviewedOccurrenceExamples = await repo.listHumanReviewedOccurrenceExamples({
            itemIds: decisionItems.map((item) => item.id),
            excludeAnalysisId: id,
            limitPerItem: 2
          });
          trace.info("human_review_examples_loaded", {
            examples: reviewedOccurrenceExamples.length,
            representedItems: new Set(reviewedOccurrenceExamples.map((example) => example.itemId)).size,
            source: "effective_human_review_feedback"
          });
        } catch (error) {
          trace.warn("human_review_examples_unavailable", {
            message: error instanceof Error ? error.message : "erro desconhecido"
          });
        }
        try {
          reviewedRejectionExamples = await repo.listHumanReviewedRejectionExamples({
            excludeAnalysisId: id,
            limitPerReason: 2
          });
          trace.info("human_review_rejection_examples_loaded", {
            examples: reviewedRejectionExamples.length,
            reasons: [...new Set(reviewedRejectionExamples.map((example) => example.reason))],
            source: "effective_explicit_discard_reasons"
          });
        } catch (error) {
          trace.warn("human_review_rejection_examples_unavailable", {
            message: error instanceof Error ? error.message : "erro desconhecido"
          });
        }
      } else if (jev) {
        trace.info("human_review_examples_disabled", { setting: "JEV_USE_REVIEWED_EXAMPLES" });
      }
      // Vector legend lane: one text-only Jev decision per legend row (and per
      // red code without a row) on every page the matcher processed, before
      // and independently of the per-candidate path.
      const vectorLane = vectorLaneEnabled
        ? await classifyVectorLegendPages({
          pages: inspection.pages,
          jev,
          catalogItems: decisionItems,
          trace,
          persistTrace: () => persistAnalysisTrace(trace, id, storage, logger),
          updateProgress,
          metrics: executionMetrics,
          warnings
        })
        : undefined;
      if (vectorLane?.invoked) jevWasInvoked = true;
      const clusterGroups: ClusterGroupPlan[] = [];
      const detectionStartPercent = vectorLane?.stageRan ? LEGEND_STAGE_START_PERCENT + LEGEND_STAGE_SPAN_PERCENT : 45;
      const detectionSpanPercent = 75 - detectionStartPercent;
      for (const [pageIndex, page] of planPages.entries()) {
        const pageSpan = detectionSpanPercent / Math.max(1, planPages.length);
        const pageStartPercent = detectionStartPercent + pageIndex * pageSpan;
        const pageDonePercent = detectionStartPercent + Math.floor(((pageIndex + 1) / Math.max(1, planPages.length)) * detectionSpanPercent);
        // Occurrences resolved by their legend row, and the non-representative
        // members of repeated clusters, never reach describe/Jev/fallback.
        let modelPage = page;
        if (vectorLaneEnabled) {
          const pageTiles = page.visionTiles || [];
          const resolvedByRow = new Set(pageTiles.filter((tile) => vectorLane?.handledTileKeys.has(`${page.pageNumber}:${tile.id}`)));
      const groups = planClusterRepresentatives(page, pageTiles.filter((tile) => !resolvedByRow.has(tile) && !vectorLane?.reviewCandidates.some((candidate) => candidate.candidateId === tile.id)));
          clusterGroups.push(...groups);
          const propagatedMembers = new Set(groups.flatMap((group) => group.members));
          const perCandidateTiles = pageTiles.filter((tile) => !resolvedByRow.has(tile) && !propagatedMembers.has(tile));
          if (perCandidateTiles.length !== pageTiles.length) modelPage = { ...page, visionTiles: perCandidateTiles };
          trace.info("vector_legend_page_routing", {
            page: page.pageNumber,
            candidates: pageTiles.length,
            resolvedByLegendRow: resolvedByRow.size,
            clusterGroups: groups.length,
            membersPropagated: propagatedMembers.size,
            perCandidatePath: perCandidateTiles.length,
            vectorCandidatesPerCandidatePath: perCandidateTiles.filter(isVectorLegendTile).length
          });
          if (pageTiles.length > 0 && perCandidateTiles.length === 0) {
            await updateProgress({
              status: "detecting",
              stage: `Jev avaliou a prancha ${page.pageNumber} pela legenda vetorial · ${resolvedByRow.size} ocorrência(s) resolvida(s) sem envio individual`,
              percent: pageDonePercent
            });
            continue;
          }
        }
        const pageEligibleTiles = jev
          ? (modelPage.visionTiles || []).filter((tile) =>
            !resolvedCandidateIds.has(tile.id) && eligibleItemsForCandidate(tile, decisionItems).length > 0
          )
          : [];
        const visualDescriptionEnabled = Boolean(jev && vision && !config.jev?.imagesEnabled && pageEligibleTiles.length > 0);
        const visualProgressSpan = visualDescriptionEnabled ? pageSpan * 0.18 : 0;
        const jevPageStartPercent = pageStartPercent + visualProgressSpan;
        const onJevProgress = async (progress: JevBatchProgress): Promise<void> => {
          const candidateProgress = progress.totalCandidates > 0
            ? progress.processedCandidates / progress.totalCandidates
            : 0;
          const passProgress = progress.attempt === 2
            ? 0.5 + 0.5 * candidateProgress
            : 0.5 * candidateProgress;
          const percent = Math.floor(jevPageStartPercent + passProgress * (pageSpan - visualProgressSpan));
          let stage: string;
          if (progress.phase === "skipped_no_eligible_candidates") {
            stage = `Jev não encontrou opções compatíveis na biblioteca na prancha ${page.pageNumber}`;
          } else if (progress.phase === "retry_batch_started") {
            stage = `Jev refinando a descrição e reavaliando ${progress.processedCandidates}/${progress.totalCandidates} candidato(s) na prancha ${page.pageNumber}`;
          } else if (progress.phase === "retry_batch_heartbeat") {
            stage = `Jev ainda reavaliando o lote ${progress.batchIndex} de ${progress.batchCount} · ${Math.floor((progress.elapsedMs || 0) / 1000)} s`;
          } else if (progress.phase === "retry_batch_failed") {
            stage = `Segunda tentativa falhou no lote ${progress.batchIndex} · mantida a melhor saída anterior`;
          } else if (progress.phase === "retry_batch_completed") {
            stage = `Jev concluiu a segunda avaliação · ${progress.processedCandidates}/${progress.totalCandidates} candidato(s)`;
          } else if (progress.phase === "batch_started") {
            stage = `Jev preparando lote ${progress.batchIndex} de ${progress.batchCount} · ${progress.processedCandidates}/${progress.totalCandidates} candidatos`;
          } else if (progress.phase === "batch_heartbeat") {
            stage = `Jev aguardando resposta do lote ${progress.batchIndex} de ${progress.batchCount} · ${progress.processedCandidates}/${progress.totalCandidates} candidatos · ${Math.floor((progress.elapsedMs || 0) / 1000)} s`;
          } else if (progress.phase === "batch_failed") {
            stage = `Lote ${progress.batchIndex} de ${progress.batchCount} não respondeu · ${progress.processedCandidates}/${progress.totalCandidates} candidatos processados`;
          } else {
            stage = `Jev avaliou ${progress.processedCandidates}/${progress.totalCandidates} candidatos na prancha ${page.pageNumber}`;
          }
          await updateProgress({ status: "detecting", stage, percent });
        };
        if (visualDescriptionEnabled && jev && vision) {
          if (visualProviderKey === "gemini") executionMetrics.candidatesSentToGeminiDescription! += pageEligibleTiles.length;
          else executionMetrics.candidatesSentToMuseDescription += pageEligibleTiles.length;
          await updateProgress({
            status: "detecting",
            stage: `${visualProviderLabel} descrevendo forma global, aparência e detalhes de ${pageEligibleTiles.length} candidato(s) na prancha ${page.pageNumber}`,
            percent: pageStartPercent
          });
          const descriptionStartedAt = Date.now();
          const visualProfiles = await vision.describeCandidates(modelPage, pageEligibleTiles, trace, async (progress) => {
            const stage = progress.phase === "batch_started"
              ? `${visualProviderLabel} lendo o lote ${progress.batchIndex} de ${progress.batchCount} · ${progress.processedCandidates}/${progress.totalCandidates} candidato(s)`
              : progress.phase === "batch_failed"
                ? `${visualProviderLabel} não concluiu o lote ${progress.batchIndex} · seguindo com geometria local`
                : progress.phase === "batch_heartbeat"
                  ? `${visualProviderLabel} aguardando o lote ${progress.batchIndex} de ${progress.batchCount} · ${Math.floor((progress.elapsedMs || 0) / 1000)} s`
                  : `${visualProviderLabel} descreveu ${progress.processedCandidates}/${progress.totalCandidates} candidato(s) · lote ${progress.batchIndex} de ${progress.batchCount}`;
            const descriptionProgress = progress.totalCandidates > 0
              ? progress.processedCandidates / progress.totalCandidates
              : 0;
            const percent = Math.floor(pageStartPercent + descriptionProgress * visualProgressSpan);
            await updateProgress({ status: "detecting", stage, percent });
          });
          if (visualProviderKey === "gemini") {
            executionMetrics.stageDurationsMs!.geminiVisualDescription! += Date.now() - descriptionStartedAt;
            executionMetrics.candidatesDescribedByGemini! += visualProfiles.size;
          } else {
            executionMetrics.stageDurationsMs!.museVisualDescription! += Date.now() - descriptionStartedAt;
            executionMetrics.candidatesDescribedByMuse += visualProfiles.size;
          }
          for (const tile of pageEligibleTiles) {
            const profile = visualProfiles.get(tile.id);
            if (profile) tile.visualProfile = profile;
          }
          trace.info(visualEvent("muse_visual_descriptions_completed"), {
            page: page.pageNumber,
            requested: pageEligibleTiles.length,
            described: visualProfiles.size,
            durationMs: Date.now() - descriptionStartedAt
          });
          await persistAnalysisTrace(trace, id, storage, logger);
        }
        await updateProgress({
          status: "detecting",
          stage: jev && pageEligibleTiles.length === 0
            ? `Verificando evidências da prancha ${page.pageNumber} para o Jev`
            : `${usingJev ? "Jev avaliando" : "Comparando"} prancha ${page.pageNumber} de ${planPages.length}`,
          percent: jevPageStartPercent
        });
        if (jev && pageEligibleTiles.length === 0) {
          const jevEmptyPageStartedAt = Date.now();
          await jev.detect(modelPage, decisionItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress, reviewedOccurrenceExamples, reviewedRejectionExamples);
          executionMetrics.stageDurationsMs!.jevClassification! += Date.now() - jevEmptyPageStartedAt;
          await updateProgress({ status: "detecting", stage: `Prancha ${page.pageNumber} concluída`, percent: pageDonePercent });
          continue;
        }
        if (jev) executionMetrics.candidatesSentToJev += pageEligibleTiles.length;
        else if (usingGemini) executionMetrics.candidatesSentToGeminiClassification! += modelPage.visionTiles?.length || 0;
        else executionMetrics.candidatesSentToMuseClassification += modelPage.visionTiles?.length || 0;
        if (vectorLaneEnabled) {
          executionMetrics.candidatesFallbackToImages! += (jev ? pageEligibleTiles : modelPage.visionTiles || []).filter(isVectorLegendTile).length;
        }
        if (jev) jevWasInvoked = true;
        const pageStartedAt = Date.now();
        const providerName = usingJev ? "jev" : visualProviderKey;
        trace.info(`${providerName}_page_started`, { page: page.pageNumber, tiles: modelPage.visionTiles?.length || 0 });
        await persistAnalysisTrace(trace, id, storage, logger);
        let pageFindings: VisionCandidate[] = [];
        let pageFailed = false;
        try {
          pageFindings = jev
            ? await jev.detect(modelPage, decisionItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress, reviewedOccurrenceExamples, reviewedRejectionExamples)
            : await vision!.detect(modelPage, decisionItems, references, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds);
          if (jev) executionMetrics.jevDecisionsReturned += pageFindings.length;
          else if (usingGemini) executionMetrics.geminiDecisionsReturned! += pageFindings.length;
          else executionMetrics.museDecisionsReturned += pageFindings.length;
          modelFindings.push(...pageFindings);
          trace.info(`${providerName}_page_completed`, {
            page: page.pageNumber,
            durationMs: Date.now() - pageStartedAt,
            decisions: modelFindings.filter((finding) => finding.pageNumber === page.pageNumber).length,
            classified: modelFindings.filter((finding) => finding.pageNumber === page.pageNumber && finding.itemId).length
          });
          await persistAnalysisTrace(trace, id, storage, logger);
        } catch (error) {
          pageFailed = true;
          if (jev) executionMetrics.stageFailures!.jevClassification! += 1;
          else if (usingGemini) executionMetrics.stageFailures!.geminiClassification! += 1;
          else executionMetrics.stageFailures!.museClassification! += 1;
          const message = error instanceof Error ? error.message : "erro desconhecido";
          warnings.push(`${usingJev ? "Jev" : visualProviderLabel === "Gemini" ? "Gemini Flash" : "Muse Spark 1.3"} não respondeu na prancha ${page.pageNumber}: ${message}`);
          trace.warn(`${providerName}_page_failed`, { page: page.pageNumber, message });
          await persistAnalysisTrace(trace, id, storage, logger);
        }
        const classificationDurationKey = jev ? "jevClassification" : usingGemini ? "geminiClassification" : "museClassification";
        executionMetrics.stageDurationsMs![classificationDurationKey]! += Date.now() - pageStartedAt;

        if (jev && vision) {
          const jevByCandidate = new Map(pageFindings.map((candidate) => [candidate.candidateId, candidate] as const));
          // The legacy image classifier is a safety net for candidates that
          // received no usable Jev decision, or whose new textual visual
          // profile could not be generated. Its output is retained only as
          // a review suggestion and never becomes an automatic acceptance.
          const fallbackTiles = pageEligibleTiles.filter((tile) => {
            const decision = jevByCandidate.get(tile.id);
            return !decision || (!decision.itemId && !tile.visualProfile);
          });
          if (fallbackTiles.length > 0) {
            if (visualProviderKey === "gemini") executionMetrics.candidatesSentToGeminiFallback! += fallbackTiles.length;
            else executionMetrics.candidatesSentToMuseFallback += fallbackTiles.length;
            trace.info(visualEvent("muse_legacy_fallback_started"), {
              page: page.pageNumber,
              requested: fallbackTiles.length,
              jevFailed: pageFailed,
              reason: "jev_without_usable_decision_or_missing_visual_profile"
            });
            await persistAnalysisTrace(trace, id, storage, logger);
            await updateProgress({
              status: "detecting",
              stage: `${visualProviderLabel} aplicando o classificador visual como fallback a ${fallbackTiles.length} candidato(s) sem decisão utilizável do Jev`,
              percent: Math.min(79, detectionStartPercent + Math.floor(((pageIndex + 0.9) / Math.max(1, planPages.length)) * detectionSpanPercent))
            });
            const fallbackStartedAt = Date.now();
            try {
              const fallbackPage = { ...modelPage, visionTiles: fallbackTiles };
              const legacySuggestions = await vision.detect(
                fallbackPage,
                decisionItems,
                references,
                trace,
                () => persistAnalysisTrace(trace, id, storage, logger),
                resolvedCandidateIds
              );
              const reviewOnlySuggestions = legacyVisualFallbackSuggestions(legacySuggestions);
              modelFindings.push(...reviewOnlySuggestions);
              trace.info(visualEvent("muse_legacy_fallback_completed"), {
                page: page.pageNumber,
                requested: fallbackTiles.length,
                returned: legacySuggestions.length,
                suggestionsForReview: reviewOnlySuggestions.length,
                autoApproved: 0
              });
              await persistAnalysisTrace(trace, id, storage, logger);
            } catch (fallbackError) {
              if (visualProviderKey === "gemini") executionMetrics.stageFailures!.geminiFallback! += 1;
              else executionMetrics.stageFailures!.legacyVisualFallback! += 1;
              const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : "erro desconhecido";
              warnings.push(`O fallback visual do ${visualProviderLabel} falhou na prancha ${page.pageNumber}: ${fallbackMessage}`);
              trace.warn(visualEvent("muse_legacy_fallback_failed"), { page: page.pageNumber, requested: fallbackTiles.length, message: fallbackMessage });
              await persistAnalysisTrace(trace, id, storage, logger);
            } finally {
              const fallbackDurationKey = visualProviderKey === "gemini" ? "geminiFallback" : "legacyVisualFallback";
              executionMetrics.stageDurationsMs![fallbackDurationKey]! += Date.now() - fallbackStartedAt;
            }
          }
        }
        if (jev && !pageFailed) {
          await updateProgress({
            status: "detecting",
            stage: `Prancha ${page.pageNumber} concluída com Jev`,
            percent: pageDonePercent
          });
        }
      }
      // Review-only (unclassified) vector decisions carry no class and no
      // suggestion, so deduplication would drop them; they are added after it.
      let reviewOnlyCandidates: VisionCandidate[] = [];
      const propagatedMemberKeys = new Set(clusterGroups.flatMap((group) => group.members.map((member) => `${group.pageNumber}:${member.id}`)));
      const clusterSource: VisionCandidate["source"] = usingJev ? "jev" : visualProviderKey;
      if (vectorLaneEnabled) {
        const tilesByKey = new Map(inspection.pages.flatMap((page) =>
          (page.visionTiles || []).map((tile) => [`${page.pageNumber}:${tile.id}`, tile] as const)));
        const perCandidateDecisions = withVectorTileProvenance(modelFindings, tilesByKey);
        const propagation = propagateClusterDecisions(clusterGroups, perCandidateDecisions, { source: clusterSource });
        reviewOnlyCandidates = [...(vectorLane?.reviewCandidates || []), ...propagation.reviewCandidates];
        executionMetrics.clusterGroups = clusterGroups.length;
        executionMetrics.propagatedCandidates = propagatedMemberKeys.size;
        if (clusterGroups.length > 0) {
          trace.info("vector_cluster_propagation_completed", {
            clusterGroups: clusterGroups.length,
            representatives: clusterGroups.length,
            propagated: propagatedMemberKeys.size,
            propagatedWithClass: propagation.candidates.filter((candidate) => Boolean(candidate.itemId)).length,
            propagatedWithSuggestion: propagation.candidates.filter((candidate) => !candidate.itemId).length,
            propagatedUnclassified: propagation.reviewCandidates.length
          });
        }
        // The vector lane enters before deduplication, so a physical symbol
        // seen by more than one lane is still counted once (or sent to review).
        modelCandidates = deduplicateVisionCandidates([...(vectorLane?.candidates || []), ...perCandidateDecisions, ...propagation.candidates]);
      } else {
        modelCandidates = deduplicateVisionCandidates(modelFindings);
      }
      if ((usingMuse || usingGemini) && vision) {
        for (const page of planPages) {
          // Propagated cluster members follow their representative; only the
          // representative is adjudicated.
          const conflicts = modelCandidates.filter((candidate) =>
            candidate.pageNumber === page.pageNumber && !candidate.itemId && candidate.alternatives.length > 1
            && !propagatedMemberKeys.has(`${candidate.pageNumber}:${candidate.candidateId}`)
          );
          if (conflicts.length === 0) continue;
          trace.info(visualEvent("muse_conflict_adjudication_requested"), { page: page.pageNumber, candidates: conflicts.length });
          await updateProgress({
            status: "detecting",
            stage: `${visualProviderLabel} enriquecendo as evidências de ` + conflicts.length + " candidato(s) conflitante(s) na prancha " + page.pageNumber,
            percent: 78
          });
          try {
            const adjudicated = await vision.adjudicateConflicts(
              page,
              conflicts,
              decisionItems,
              references,
              trace,
              () => persistAnalysisTrace(trace, id, storage, logger)
            );
            const byCandidateId = new Map(adjudicated.map((candidate) => [candidate.candidateId, candidate]));
            modelCandidates = modelCandidates.map((candidate) =>
              candidate.pageNumber === page.pageNumber ? byCandidateId.get(candidate.candidateId) || candidate : candidate
            );
            const adjudicatedGroups = clusterGroups.filter((group) => group.pageNumber === page.pageNumber && byCandidateId.has(group.representative.id));
            if (adjudicatedGroups.length > 0) {
              // Members inherit the representative's adjudicated outcome.
              const refreshedKeys = new Set(adjudicatedGroups.flatMap((group) => group.members.map((member) => `${group.pageNumber}:${member.id}`)));
              const refreshed = propagateClusterDecisions(adjudicatedGroups, adjudicatedGroups.map((group) => byCandidateId.get(group.representative.id)!), { source: clusterSource });
              modelCandidates = [...modelCandidates.filter((candidate) => !refreshedKeys.has(`${candidate.pageNumber}:${candidate.candidateId}`)), ...refreshed.candidates];
              reviewOnlyCandidates = [...reviewOnlyCandidates.filter((candidate) => !refreshedKeys.has(`${candidate.pageNumber}:${candidate.candidateId}`)), ...refreshed.reviewCandidates];
            }
            trace.info(visualEvent("muse_conflict_adjudication_result"), {
              page: page.pageNumber,
              requested: conflicts.length,
              resolved: adjudicated.filter((candidate) => Boolean(candidate.itemId)).length,
              remainingConflicts: adjudicated.filter((candidate) => !candidate.itemId && candidate.alternatives.length > 1).length
            });
            await persistAnalysisTrace(trace, id, storage, logger);
          } catch (error) {
            const message = error instanceof Error ? error.message : "erro desconhecido";
            warnings.push(`${visualProviderLabel} não conseguiu reavaliar ` + conflicts.length + " candidato(s) conflitante(s) na prancha " + page.pageNumber + "; eles continuam para conferência. Motivo: " + message);
            trace.warn(visualEvent("muse_conflict_adjudication_failed"), { page: page.pageNumber, candidates: conflicts.length, message });
            await persistAnalysisTrace(trace, id, storage, logger);
          }
        }
        modelCandidates = deduplicateVisionCandidates(modelCandidates);
      }
      if (reviewOnlyCandidates.length > 0) modelCandidates = withReviewOnlyCandidates(modelCandidates, reviewOnlyCandidates);
      const legendReviewOccurrences = vectorLane?.reviewCandidates.length || 0;
      if (legendReviewOccurrences > 0) {
        warnings.push(`${legendReviewOccurrences} ocorrência(s) vetorial(is) de linhas da legenda ou códigos que o Jev encaminhou para revisão humana ficaram fora do total; confira-as na planta.`);
      }
      findings = mergeFindings(findings, modelCandidates);
      findings = keepUnscopedFindingsForReview(findings, inspection.pages);
      provider = usingJev
        ? jevWasInvoked ? `baseline-vector-cv+${config.jev?.model || "jev"}` : inspection.provider || "baseline-vector-cv"
        : `baseline-vector-cv+${usingGemini ? config.gemini.model : config.muse.model}`;
      if (modelCandidates.filter((candidate) => candidate.itemId).length === 0) {
        warnings.push(usingJev
          ? jevWasInvoked
            ? "Jev não liberou ocorrências acima dos limiares automáticos após a estratégia de até duas avaliações; os candidatos continuam para revisão manual."
            : "Jev não recebeu candidatos compatíveis para classificação nesta análise. Confira a etapa local de detecção e descrição; os candidatos preservados continuam para revisão manual."
          : `A camada ${visualProviderLabel} não retornou ocorrências classificadas; o resultado depende do baseline e da revisão manual.`);
      }
    }
    await updateProgress({ status: "validating", stage: "Preparando evidências e confiança", percent: 80 });
    const candidates = applyVisionToCandidates(inspection.pages, modelCandidates, baselineFindings);
    const ambiguousCandidates = candidates.filter((candidate) => candidate.status === "ambiguous").length;
    const unclassifiedCandidates = candidates.filter((candidate) => candidate.status === "unclassified").length;
    if (ambiguousCandidates > 0) warnings.push(`${ambiguousCandidates} candidato(s) têm classificações conflitantes e não foram contabilizados automaticamente.`);
    if (unclassifiedCandidates > 0) warnings.push(`${unclassifiedCandidates} candidato(s) visuais ficaram sem classificação; confira-os na planta ampliada.`);
    trace.info("candidate_validation_completed", {
      candidates: candidates.length,
      classified: candidates.filter((candidate) => candidate.status === "classified").length,
      ambiguous: ambiguousCandidates,
      unclassified: unclassifiedCandidates,
      findings: findings.length
    });
    executionMetrics.findingsReturned = findings.length;
    executionMetrics.candidatesReturned = candidates.length;
    const completedProvenance: AnalysisProvenance = {
      ...provenance,
      ...(vectorLaneEnabled ? { pipeline: { ...provenance.pipeline, vectorLegendMatch: { enabled: inspection.vectorLegendMatchEnabled !== false } } } : {}),
      execution: executionMetrics
    };
    const output: PipelineOutput = { pages: inspection.pages, findings, candidates, activeItemIds: inspection.activeItemIds, warnings: [...new Set(warnings)], provider, provenance: completedProvenance };
    trace.info("pipeline_output_saving_started", { pages: output.pages.length, findings: output.findings.length, candidates: output.candidates?.length || 0 });
    await persistAnalysisTrace(trace, id, storage, logger);
    await repo.savePipelineOutput(id, output, executionAttempt);
    trace.info("pipeline_output_saved", { pages: output.pages.length, findings: output.findings.length, candidates: output.candidates?.length || 0 });
    await persistAnalysisTrace(trace, id, storage, logger);
    trace.info("reports_generation_started");
    await persistAnalysisTrace(trace, id, storage, logger);
    await finalizeReports(id, repo, storage, catalog);
    trace.info("reports_generated");
    trace.info("analysis_ready", { findings: findings.length, activeItems: inspection.activeItemIds.length, provider });
  } catch (error) {
    const code = error instanceof PlanvisionError ? error.code : "ANALYSIS_FAILED";
    const message = error instanceof Error ? error.message : "Falha desconhecida durante a análise";
    if (options.propagateFailures && isTransientAnalysisFailure(error)) {
      trace.warn("analysis_transient_failure_retrying", { code, message, executionAttempt });
      throw error;
    }
    const markedFailed = await repo.failAnalysis(id, code, message, executionAttempt);
    if (markedFailed) trace.error("analysis_failed", { code, message, executionAttempt });
    else trace.warn("analysis_failure_ignored_superseded_attempt", { code, executionAttempt });
    if (options.propagateFailures) throw error;
  } finally {
    await persistAnalysisTrace(trace, id, storage, logger);
  }
}
