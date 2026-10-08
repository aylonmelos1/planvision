import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { AnalysisProvenance, AnalysisRepository, BBox, CandidateAlternative, Catalog, CatalogItem, Evidence, Finding, HumanReviewedOccurrenceExample, PageRegionKind, PipelineOutput, PipelinePage, ProgressUpdate, VisionTile } from "../../domain/types";
import { AppConfig } from "../../config/index";
import { Storage } from "../../infrastructure/storage";
import { buildCsv, buildMarkdown } from "../reports";
import { hasReliablePlanRegion, isReliablePageLayout, MuseSparkProvider, museConfigurationError, ReferenceImage, VisionCandidate } from "../../adapters/ai/muse";
import { GeminiFlashProvider, geminiConfigurationError } from "../../adapters/ai/gemini";
import { jevConfigurationError, JevSystemOneProvider, type JevBatchProgress } from "../../adapters/ai/jev";
import { eligibleItemsForCandidate, matchProjectCode } from "../../adapters/ai/jev-context";
import { PlanvisionError } from "../../domain/errors";
import { AnalysisTraceLogger, LoggerLike, persistAnalysisTrace } from "../../infrastructure/logger";
import { normalizeProgressUpdate } from "./progress";
import { buildAnalysisProvenance } from "../dossier/analysis-provenance";

const execFileAsync = promisify(execFile);

type Inspection = {
  pages: PipelinePage[];
  findings: Array<Omit<Finding, "id" | "analysisId" | "sheetId" | "reviewStatus"> & { pageNumber: number }>;
  activeItemIds: string[];
  warnings: string[];
  provider: string;
};

type InspectionOptions = {
  layoutOnly?: boolean;
  pageNumbers?: number[];
  forcePlanPages?: number[];
  artifactName?: string;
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
          return (!findingAnchor || !candidateAnchor || findingAnchor === candidateAnchor) && sameCandidateLocation(finding.bbox, classifiedCandidate.bbox);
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
        && (classifiedCandidate.evidence.candidateId ? sameCandidateLocation(finding.bbox, classifiedCandidate.bbox) : samePhysicalSymbol(finding.bbox, classifiedCandidate.bbox))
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
    visualMatchMargin: tile.visualMatchMargin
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
    if (unresolvedPages.has(candidate.pageNumber)) {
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

function choosePython(config: AppConfig, storage: Storage): string {
  return config.pythonBinary && config.pythonBinary !== "python3" ? config.pythonBinary : "python3";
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
    visionDpi: config.visionDpi
  });
  await flushTrace?.();
  const args = [workerPath, "--input", inputPath, "--output", outputPath, "--preview-dir", previewDir, "--catalog", catalogPath, "--max-pages", String(config.maxPages), "--preview-dpi", String(config.previewDpi), "--vision-dpi", String(config.visionDpi)];
  if (options.layoutOnly) args.push("--layout-only");
  if (options.pageNumbers?.length) args.push("--only-pages", options.pageNumbers.join(","));
  if (options.forcePlanPages?.length) args.push("--force-plan-pages", options.forcePlanPages.join(","));
  await execFileAsync(binary, args, {
    timeout: config.analysisTimeoutMs,
    maxBuffer: 10 * 1024 * 1024
  });
  const inspection = await storage.readJson<Inspection>(outputPath);
  if (!inspection || !Array.isArray(inspection.pages) || !Array.isArray(inspection.findings)) {
    throw new PlanvisionError("INSPECTION_INVALID", "O utilitário de leitura retornou um resultado inválido", 422);
  }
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
    warnings: inspection.warnings.length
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

export async function runAnalysis(id: string, repo: AnalysisRepository, storage: Storage, catalog: Catalog, config: AppConfig, logger: LoggerLike, executionAttempt = 0): Promise<void> {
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
    const jevIssue = jevRequested && config.jev ? jevConfigurationError(config.jev) : undefined;
    const usingJev = jevRequested && !jevIssue && Boolean(config.jev);
    const museIssue = config.muse.enabled ? museConfigurationError(config.muse) : undefined;
    const geminiIssue = config.visionProvider === "gemini" ? geminiConfigurationError(config.gemini) : undefined;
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
      museAvailableForCandidateDescription: Boolean(usingJev && layoutVision && visualProviderKey === "muse"),
      geminiAvailableForCandidateDescription: Boolean(usingJev && layoutVision && visualProviderKey === "gemini")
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
        geminiFallback: 0
      },
      stageFailures: {
        pageSegmentation: 0,
        jevClassification: 0,
        museClassification: 0,
        legacyVisualFallback: 0,
        geminiClassification: 0,
        geminiFallback: 0
      }
    };
    trace.info("analysis_execution_provenance_recorded", {
      decisionProvider: provenance.models.decisionProvider,
      catalogVersion: provenance.catalog.version,
      museForPageSegmentation: provenance.models.muse.usedForPageSegmentation,
      geminiForPageSegmentation: provenance.models.gemini.usedForPageSegmentation,
      jevModel: provenance.models.jev.model,
      museModel: provenance.models.muse.model,
      geminiModel: provenance.models.gemini.model
    });
    await updateProgress({
      status: "inspecting",
      stage: layoutVision ? "Preparando páginas para identificar planta, legenda e informações" : "Lendo estrutura do PDF",
      percent: 15
    });
    const inspectionStartedAt = Date.now();
    const inspection = await runInspection(
      id,
      inputPath,
      storage,
      config,
      catalog,
      trace,
      () => persistAnalysisTrace(trace, id, storage, logger),
      { layoutOnly: Boolean(layoutVision) }
    );
    executionMetrics.stageDurationsMs!.pdfInspection! += Date.now() - inspectionStartedAt;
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
      if (targets.pageNumbers.length > 0) {
        await updateProgress({ status: "detecting", stage: `Detector local procurando símbolos em ${targets.pageNumbers.length} prancha(s) delimitada(s)`, percent: 43 });
        const localDetectionStartedAt = Date.now();
        const detected = await runInspection(
          id,
          inputPath,
          storage,
          config,
          catalog,
          trace,
          () => persistAnalysisTrace(trace, id, storage, logger),
          { pageNumbers: targets.pageNumbers, forcePlanPages: targets.forcePlanPages, artifactName: "layout-detection" }
        );
        executionMetrics.stageDurationsMs!.localDetection! += Date.now() - localDetectionStartedAt;
        const detectedPages = new Map(detected.pages.map((page) => [page.pageNumber, page]));
        for (const page of inspection.pages) {
          const detectedPage = detectedPages.get(page.pageNumber);
          if (!detectedPage) continue;
          page.previewPath = detectedPage.previewPath || page.previewPath;
          page.visionTiles = detectedPage.visionTiles || [];
          page.projectLegendPath = detectedPage.projectLegendPath;
          page.projectLegendItems = detectedPage.projectLegendItems;
          page.countRegion = detectedPage.countRegion || page.countRegion;
          page.excludedRegions = detectedPage.excludedRegions || page.excludedRegions;
          const scope = applyPageLayoutScope(page);
          trace.info("local_page_candidates_detected", {
            page: page.pageNumber,
            detectionCount: scope.before,
            candidatesInsidePlanAreas: scope.after,
            scopeApplied: scope.applied,
            forcedByVisionModel: targets.forcePlanPages.includes(page.pageNumber)
          });
        }
        inspection.findings.push(...detected.findings);
        warnings.push(...detected.warnings);
        inspection.activeItemIds = [...new Set([...inspection.activeItemIds, ...detected.activeItemIds])];
        provider = detected.provider || provider;
      }
      const layoutPages = inspection.pages.filter((page) => page.layoutPreviewPath || page.previewPath);
      executionMetrics.layoutScopesApplied = layoutPages.filter((page) => page.scopeApplied === true).length;
      for (const page of layoutPages) {
        if (page.scopeApplied !== false) continue;
        const candidateCount = page.visionTiles?.length || 0;
        executionMetrics.layoutCandidatesPreservedOnUncertainty += candidateCount;
        const reason = layoutFailureReasons.get(page.pageNumber);
        if (!targets.pageNumbers.includes(page.pageNumber)) {
          warnings.push(reason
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
      for (const [pageIndex, page] of planPages.entries()) {
        const pageSpan = 30 / Math.max(1, planPages.length);
        const pageStartPercent = 45 + pageIndex * pageSpan;
        const pageEligibleTiles = jev
          ? (page.visionTiles || []).filter((tile) =>
            !resolvedCandidateIds.has(tile.id) && eligibleItemsForCandidate(tile, decisionItems).length > 0
          )
          : [];
        const visualDescriptionEnabled = Boolean(jev && vision && pageEligibleTiles.length > 0);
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
          const visualProfiles = await vision.describeCandidates(page, pageEligibleTiles, trace, async (progress) => {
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
          await jev.detect(page, decisionItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress, reviewedOccurrenceExamples, reviewedRejectionExamples);
          executionMetrics.stageDurationsMs!.jevClassification! += Date.now() - jevEmptyPageStartedAt;
          await updateProgress({ status: "detecting", stage: `Prancha ${page.pageNumber} concluída`, percent: 45 + Math.floor(((pageIndex + 1) / Math.max(1, planPages.length)) * 30) });
          continue;
        }
        if (jev) executionMetrics.candidatesSentToJev += pageEligibleTiles.length;
        else if (usingGemini) executionMetrics.candidatesSentToGeminiClassification! += page.visionTiles?.length || 0;
        else executionMetrics.candidatesSentToMuseClassification += page.visionTiles?.length || 0;
        if (jev) jevWasInvoked = true;
        const pageStartedAt = Date.now();
        const providerName = usingJev ? "jev" : visualProviderKey;
        trace.info(`${providerName}_page_started`, { page: page.pageNumber, tiles: page.visionTiles?.length || 0 });
        await persistAnalysisTrace(trace, id, storage, logger);
        let pageFindings: VisionCandidate[] = [];
        let pageFailed = false;
        try {
          pageFindings = jev
            ? await jev.detect(page, decisionItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress, reviewedOccurrenceExamples, reviewedRejectionExamples)
            : await vision!.detect(page, decisionItems, references, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds);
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
              percent: Math.min(79, 45 + Math.floor(((pageIndex + 0.9) / Math.max(1, planPages.length)) * 30))
            });
            const fallbackStartedAt = Date.now();
            try {
              const fallbackPage = { ...page, visionTiles: fallbackTiles };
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
            percent: 45 + Math.floor(((pageIndex + 1) / Math.max(1, planPages.length)) * 30)
          });
        }
      }
      modelCandidates = deduplicateVisionCandidates(modelFindings);
      if ((usingMuse || usingGemini) && vision) {
        for (const page of planPages) {
          const conflicts = modelCandidates.filter((candidate) =>
            candidate.pageNumber === page.pageNumber && !candidate.itemId && candidate.alternatives.length > 1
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
    const completedProvenance: AnalysisProvenance = { ...provenance, execution: executionMetrics };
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
    const markedFailed = await repo.failAnalysis(id, code, message, executionAttempt);
    if (markedFailed) trace.error("analysis_failed", { code, message, executionAttempt });
    else trace.warn("analysis_failure_ignored_superseded_attempt", { code, executionAttempt });
  } finally {
    await persistAnalysisTrace(trace, id, storage, logger);
  }
}
