import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { AnalysisRepository, BBox, CandidateAlternative, Catalog, CatalogItem, Evidence, Finding, PipelineOutput, PipelinePage, ProgressUpdate, VisionTile } from "./types";
import { AppConfig } from "./config";
import { Storage } from "./storage";
import { buildCsv, buildMarkdown } from "./reports";
import { MuseSparkProvider, museConfigurationError, ReferenceImage, VisionCandidate } from "./muse";
import { jevConfigurationError, JevSystemOneProvider, type JevBatchProgress } from "./jev";
import { matchProjectCode } from "./jev-context";
import { PlanvisionError } from "./errors";
import { AnalysisTraceLogger, LoggerLike, persistAnalysisTrace } from "./logger";

const execFileAsync = promisify(execFile);

type Inspection = {
  pages: PipelinePage[];
  findings: Array<Omit<Finding, "id" | "analysisId" | "sheetId" | "reviewStatus"> & { pageNumber: number }>;
  activeItemIds: string[];
  warnings: string[];
  provider: string;
};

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

type PipelineCandidate = NonNullable<PipelineOutput["candidates"]>[number];

function tileBbox(tile: VisionTile): BBox {
  return tile.candidateBbox || { x: tile.x, y: tile.y, width: tile.width, height: tile.height, coordinateSpace: "normalized" };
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
  const byKey = new Map(normalizedModel.map((candidate) => [`${candidate.pageNumber}:${candidate.candidateId}`, candidate]));
  const output = base.map((candidate) => {
    const decision = byKey.get(`${candidate.pageNumber}:${candidate.candidateId}`);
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

async function runInspection(analysisId: string, inputPath: string, storage: Storage, config: AppConfig, logger: LoggerLike, flushTrace?: () => Promise<void>): Promise<Inspection> {
  const jobDir = await storage.createJobDir(analysisId);
  const outputPath = path.join(jobDir, "inspection.json");
  const previewDir = path.join(jobDir, "previews");
  const workerPath = path.resolve(process.cwd(), "python_worker/planvision_pdf.py");
  const binary = await storage.exists(config.pythonBinary) ? config.pythonBinary : choosePython(config, storage);
  const startedAt = Date.now();
  logger.info("pdf_inspection_started", { analysisId, maxPages: config.maxPages, previewDpi: config.previewDpi, visionDpi: config.visionDpi });
  await flushTrace?.();
  await execFileAsync(binary, [workerPath, "--input", inputPath, "--output", outputPath, "--preview-dir", previewDir, "--catalog", config.catalogPath, "--max-pages", String(config.maxPages), "--preview-dpi", String(config.previewDpi), "--vision-dpi", String(config.visionDpi)], {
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
    pages: inspection.pages.length,
    candidates: inspection.pages.reduce((total, page) => total + (page.visionTiles?.length || 0), 0),
    candidatesWithVisualVectors: inspection.pages.reduce((total, page) => total + (page.visionTiles || []).filter((tile) => (tile.visualMatches?.length || 0) > 0).length, 0),
    visualMatchOptions: inspection.pages.reduce((total, page) => total + (page.visionTiles || []).reduce((pageTotal, tile) => pageTotal + (tile.visualMatches?.length || 0), 0), 0),
    baselineFindings: inspection.findings.length,
    warnings: inspection.warnings.length
  });
  return inspection;
}

async function prepareIt4References(activeItemIds: string[], catalog: Catalog, storage: Storage, config: AppConfig, logger: LoggerLike, flushTrace?: () => Promise<void>): Promise<ReferenceImage[]> {
  if (!config.muse.enabled || !config.it4PdfPath || activeItemIds.length === 0 || !(await storage.exists(config.it4PdfPath))) return [];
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

export async function finalizeReports(id: string, repo: AnalysisRepository, storage: Storage, catalog: Catalog): Promise<void> {
  const analysis = await repo.getAnalysis(id);
  if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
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
  ]);
}

export async function runAnalysis(id: string, repo: AnalysisRepository, storage: Storage, catalog: Catalog, config: AppConfig, logger: LoggerLike): Promise<void> {
  const trace = new AnalysisTraceLogger(logger, id);
  try {
    const analysis = await repo.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    trace.info("analysis_started", { filename: analysis.originalFilename });
    const updateProgress = async (update: ProgressUpdate): Promise<void> => {
      await repo.updateProgress(id, update);
      trace.info("analysis_progress", update);
      await persistAnalysisTrace(trace, id, storage, logger);
    };
    const inputPath = path.join(storage.jobDir(id), "original.pdf");
    await updateProgress({ status: "inspecting", stage: "Lendo estrutura do PDF", percent: 15 });
    const inspection = await runInspection(id, inputPath, storage, config, trace, () => persistAnalysisTrace(trace, id, storage, logger));
    await persistAnalysisTrace(trace, id, storage, logger);
    const warnings = [...inspection.warnings];
    const baselineFindings = [...inspection.findings, ...projectCodeFindings(inspection.pages, catalog)];
    let findings = [...baselineFindings];
    let provider = inspection.provider || "baseline-vector-cv";
    const jevRequested = Boolean(config.jev?.enabled);
    const jevIssue = jevRequested && config.jev ? jevConfigurationError(config.jev) : undefined;
    const usingJev = jevRequested && !jevIssue && Boolean(config.jev);
    const museIssue = config.muse.enabled ? museConfigurationError(config.muse) : undefined;
    const usingMuse = !usingJev && config.muse.enabled && !museIssue;
    if (jevIssue) {
      warnings.push(`Jev não foi iniciado: ${jevIssue}.${usingMuse ? " O Muse será usado como alternativa." : " O resultado usará o baseline local para conferência."}`);
      trace.warn("jev_configuration_invalid", { reason: jevIssue });
    }
    if (museIssue && !usingJev) {
      warnings.push(`Muse Spark 1.3 não foi iniciado: ${museIssue}. O baseline local continuará disponível para conferência.`);
      trace.warn("muse_configuration_invalid", { reason: museIssue });
    }
    if (usingJev && config.muse.enabled) trace.info("jev_selected_over_muse", { jevModel: config.jev?.model });
    if (!usingJev && !usingMuse) {
      warnings.push("Nenhum provedor de decisão está ativo; o resultado usa o baseline local e deve ser tratado como uma pré-contagem para conferência.");
    }
    if (inspection.activeItemIds.length === 0) warnings.push("A legenda da planta não foi associada ao catálogo IT4.");
    if (!inspection.pages.some((page) => page.sheetType === "plan")) warnings.push("Nenhuma prancha foi identificada como planta para contagem.");
    if (inspection.activeItemIds.length > 0 && findings.length === 0) warnings.push("Nenhuma ocorrência foi confirmada automaticamente; confira a planta e adicione os itens necessários.");

    const usingAi = usingJev || usingMuse;
    await updateProgress({ status: "detecting", stage: usingJev ? "Preparando evidências para o Jev" : usingMuse ? "Comparando evidências visuais" : "Localizando símbolos visuais", percent: 45 });
    let modelCandidates: VisionCandidate[] = [];
    let jevWasInvoked = false;
    const activeItems = usingAi ? catalog.items.filter((item) => inspection.activeItemIds.includes(item.id)) : [];
    const jevItemsById = new Map(activeItems.map((item) => [item.id, item]));
    if (usingJev) {
      for (const page of inspection.pages.filter((candidate) => candidate.sheetType === "plan")) {
        for (const tile of page.visionTiles || []) {
          const code = normalizeProjectCode(tile.anchorText);
          const item = code ? projectCodeItem(code, catalog) : undefined;
          if (item) jevItemsById.set(item.id, item);
        }
      }
    }
    const decisionItems = usingJev ? [...jevItemsById.values()] : activeItems;
    if (usingAi && decisionItems.length === 0) {
      // The closed legend is the source of the countable scope. Calling a
      // AI provider without active items cannot yield a valid itemId and only
      // adds latency/cost to a result that must remain reviewable.
      warnings.push("A camada de decisão não foi chamada porque a legenda ativa não definiu itens do catálogo; os candidatos visuais ficaram para conferência manual.");
      trace.info("ai_skipped_no_active_scope", { pages: inspection.pages.filter((page) => page.sheetType === "plan").length });
    } else if (usingAi) {
      const jev = usingJev && config.jev ? new JevSystemOneProvider(config.jev) : undefined;
      const muse = usingMuse ? new MuseSparkProvider(config.muse) : undefined;
      const modelFindings: VisionCandidate[] = [];
      const references = muse ? await prepareIt4References(inspection.activeItemIds, catalog, storage, config, trace, () => persistAnalysisTrace(trace, id, storage, logger)) : [];
      const resolvedCandidateIds = new Set(findings
        .filter((finding) => !isProjectCodeFinding(finding))
        .map((finding) => finding.evidence.candidateId)
        .filter((candidateId): candidateId is string => Boolean(candidateId)));
      const planPages = inspection.pages.filter((candidate) => candidate.sheetType === "plan" && candidate.previewPath);
      for (const [pageIndex, page] of planPages.entries()) {
        const pagePercent = 45 + Math.round((pageIndex / Math.max(1, planPages.length)) * 30);
        const pageEligibleTiles = jev
          ? (page.visionTiles || []).filter((tile) =>
            !resolvedCandidateIds.has(tile.id) && tile.visualMatches && tile.visualMatches.length > 0 && tile.candidateKind !== "line_area"
          )
          : [];
        const onJevProgress = async (progress: JevBatchProgress): Promise<void> => {
          const candidateProgress = progress.totalCandidates > 0
            ? progress.processedCandidates / progress.totalCandidates
            : 0;
          const passProgress = progress.attempt === 2
            ? 0.5 + 0.5 * candidateProgress
            : 0.5 * candidateProgress;
          const pageProgress = (pageIndex + passProgress) / Math.max(1, planPages.length);
          const percent = 45 + Math.min(30, Math.floor(pageProgress * 30));
          let stage: string;
          if (progress.phase === "skipped_no_visual_vectors") {
            stage = `Jev não foi chamado na prancha ${page.pageNumber}: sem vetores visuais`;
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
        await updateProgress({
          status: "detecting",
          stage: jev && pageEligibleTiles.length === 0
            ? `Verificando evidências da prancha ${page.pageNumber} para o Jev`
            : `${usingJev ? "Jev avaliando" : "Comparando"} prancha ${page.pageNumber} de ${planPages.length}`,
          percent: pagePercent
        });
        if (jev && pageEligibleTiles.length === 0) {
          await jev.detect(page, activeItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress);
          await updateProgress({ status: "detecting", stage: `Prancha ${page.pageNumber} concluída`, percent: 45 + Math.floor(((pageIndex + 1) / Math.max(1, planPages.length)) * 30) });
          continue;
        }
        if (jev) jevWasInvoked = true;
        const pageStartedAt = Date.now();
        const providerName = usingJev ? "jev" : "muse";
        trace.info(`${providerName}_page_started`, { page: page.pageNumber, tiles: page.visionTiles?.length || 0 });
        await persistAnalysisTrace(trace, id, storage, logger);
        try {
          const pageFindings = jev
            ? await jev.detect(page, decisionItems, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds, onJevProgress)
            : await muse!.detect(page, activeItems, references, trace, () => persistAnalysisTrace(trace, id, storage, logger), resolvedCandidateIds);
          modelFindings.push(...pageFindings);
          trace.info(`${providerName}_page_completed`, {
            page: page.pageNumber,
            durationMs: Date.now() - pageStartedAt,
            decisions: modelFindings.filter((finding) => finding.pageNumber === page.pageNumber).length,
            classified: modelFindings.filter((finding) => finding.pageNumber === page.pageNumber && finding.itemId).length
          });
          await persistAnalysisTrace(trace, id, storage, logger);
          if (jev) {
            await updateProgress({
              status: "detecting",
              stage: `Prancha ${page.pageNumber} concluída com Jev`,
              percent: 45 + Math.floor(((pageIndex + 1) / Math.max(1, planPages.length)) * 30)
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "erro desconhecido";
          warnings.push(`${usingJev ? "Jev" : "Muse Spark 1.3"} não respondeu na prancha ${page.pageNumber}: ${message}`);
          trace.warn(`${providerName}_page_failed`, { page: page.pageNumber, message });
          await persistAnalysisTrace(trace, id, storage, logger);
        }
      }
      modelCandidates = deduplicateVisionCandidates(modelFindings);
      findings = mergeFindings(findings, modelCandidates);
      provider = usingJev
        ? jevWasInvoked ? `baseline-vector-cv+${config.jev?.model || "jev"}` : inspection.provider || "baseline-vector-cv"
        : `baseline-vector-cv+${config.muse.model}`;
      if (modelCandidates.filter((candidate) => candidate.itemId).length === 0) {
        warnings.push(usingJev
          ? jevWasInvoked
            ? "Jev não liberou ocorrências acima dos limiares automáticos após a estratégia de até duas avaliações; os candidatos continuam para revisão manual."
            : "Jev não foi consultado porque não havia vetores visuais para comparar. Os candidatos continuam para revisão manual."
          : "A camada Muse não retornou ocorrências classificadas; o resultado depende do baseline e da revisão manual.");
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
    const output: PipelineOutput = { pages: inspection.pages, findings, candidates, activeItemIds: inspection.activeItemIds, warnings: [...new Set(warnings)], provider };
    trace.info("pipeline_output_saving_started", { pages: output.pages.length, findings: output.findings.length, candidates: output.candidates?.length || 0 });
    await persistAnalysisTrace(trace, id, storage, logger);
    await repo.savePipelineOutput(id, output);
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
    await repo.failAnalysis(id, code, message);
    trace.error("analysis_failed", { code, message });
  } finally {
    await persistAnalysisTrace(trace, id, storage, logger);
  }
}
