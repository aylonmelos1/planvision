import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { Catalog, CatalogItem, AnalysisRepository, PipelineOutput, Finding, PipelinePage } from "./types";
import { AppConfig } from "./config";
import { Storage } from "./storage";
import { buildCsv, buildMarkdown } from "./reports";
import { MuseSparkProvider, ReferenceImage, VisionCandidate } from "./muse";
import { PlanvisionError } from "./errors";

const execFileAsync = promisify(execFile);

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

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

function sameVisionCandidate(left: VisionCandidate, right: VisionCandidate): boolean {
  const leftId = left.evidence.candidateId;
  const rightId = right.evidence.candidateId;
  if (leftId || rightId) return Boolean(leftId && rightId && leftId === rightId);
  return samePhysicalSymbol(left.bbox, right.bbox);
}

function confidenceRank(value: Finding["confidence"]): number {
  return value === "alta" ? 3 : value === "media" ? 2 : 1;
}

function deduplicateVisionCandidates(candidates: VisionCandidate[]): VisionCandidate[] {
  const clusters: VisionCandidate[][] = [];
  for (const candidate of candidates) {
    const cluster = clusters.find((values) => values.some((value) =>
      value.pageNumber === candidate.pageNumber
      && value.evidence.tileId !== candidate.evidence.tileId
      && sameVisionCandidate(value, candidate)
    ));
    if (cluster) cluster.push(candidate);
    else clusters.push([candidate]);
  }

  return clusters.flatMap((cluster) => {
    const byItem = new Map<string, VisionCandidate[]>();
    for (const candidate of cluster) byItem.set(candidate.itemId, [...(byItem.get(candidate.itemId) || []), candidate]);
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

function mergeFindings(
  baseline: Inspection["findings"],
  model: VisionCandidate[]
): Inspection["findings"] {
  const result = [...baseline];
  for (const candidate of model) {
      const duplicate = result.find((finding) => {
        if (finding.pageNumber !== candidate.pageNumber || finding.itemId !== candidate.itemId) return false;
        if (candidate.evidence.candidateId) {
          return finding.evidence.candidateId === candidate.evidence.candidateId || sameCandidateLocation(finding.bbox, candidate.bbox);
        }
        return closeEnough(finding.bbox, candidate.bbox);
      });
      if (duplicate) {
      duplicate.evidence = {
        ...duplicate.evidence,
        reason: `${duplicate.evidence.reason || "Evidência visual"}; confirmado por segunda fonte visual`,
        source: "muse",
        rawScore: candidate.evidence.rawScore ?? duplicate.evidence.rawScore
      };
      duplicate.confidence = duplicate.confidence === "media" || candidate.confidence === "media" ? "media" : "alta";
        continue;
      }
      // A deterministic vector/OCR label is stronger than a conflicting
      // visual guess at the exact same point. Do not add a second item there.
      const strongerEvidence = result.find((finding) =>
        finding.pageNumber === candidate.pageNumber
        && finding.source !== "muse"
        && (candidate.evidence.candidateId ? sameCandidateLocation(finding.bbox, candidate.bbox) : samePhysicalSymbol(finding.bbox, candidate.bbox))
      );
      if (strongerEvidence) continue;
      result.push(candidate);
  }
  return result;
}

function choosePython(config: AppConfig, storage: Storage): string {
  return config.pythonBinary && config.pythonBinary !== "python3" ? config.pythonBinary : "python3";
}

async function runInspection(analysisId: string, inputPath: string, repo: AnalysisRepository, storage: Storage, config: AppConfig): Promise<Inspection> {
  const jobDir = await storage.createJobDir(analysisId);
  const outputPath = path.join(jobDir, "inspection.json");
  const previewDir = path.join(jobDir, "previews");
  const workerPath = path.resolve(process.cwd(), "python_worker/planvision_pdf.py");
  const binary = await storage.exists(config.pythonBinary) ? config.pythonBinary : choosePython(config, storage);
  await execFileAsync(binary, [workerPath, "--input", inputPath, "--output", outputPath, "--preview-dir", previewDir, "--catalog", config.catalogPath, "--max-pages", String(config.maxPages), "--preview-dpi", String(config.previewDpi), "--vision-dpi", String(config.visionDpi)], {
    timeout: config.analysisTimeoutMs,
    maxBuffer: 10 * 1024 * 1024
  });
  const inspection = await storage.readJson<Inspection>(outputPath);
  if (!inspection || !Array.isArray(inspection.pages) || !Array.isArray(inspection.findings)) {
    throw new PlanvisionError("INSPECTION_INVALID", "O utilitário de leitura retornou um resultado inválido", 422);
  }
  return inspection;
}

async function prepareIt4References(activeItemIds: string[], catalog: Catalog, storage: Storage, config: AppConfig, logger: LoggerLike): Promise<ReferenceImage[]> {
  if (!config.muse.enabled || !config.it4PdfPath || activeItemIds.length === 0 || !(await storage.exists(config.it4PdfPath))) return [];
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
  return references;
}

export async function finalizeReports(id: string, repo: AnalysisRepository, storage: Storage, catalog: Catalog): Promise<void> {
  const analysis = await repo.getAnalysis(id);
  if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
  const sheets = await repo.listSheets(id);
  const findings = await repo.listFindings(id);
  const activeItemIds = await repo.getActiveItemIds(id);
  const input = { analysis, activeItemIds, sheets, findings, catalog, provider: analysis.provider || "baseline-vector-cv" };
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
  try {
    const analysis = await repo.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const inputPath = path.join(storage.jobDir(id), "original.pdf");
    await repo.updateProgress(id, { status: "inspecting", stage: "Lendo estrutura do PDF", percent: 15 });
    const inspection = await runInspection(id, inputPath, repo, storage, config);
    const warnings = [...inspection.warnings];
    let findings = inspection.findings;
    let provider = inspection.provider || "baseline-vector-cv";
    if (!config.muse.enabled) warnings.push("Muse Spark 1.3 está desativado; o resultado usa o baseline local e deve ser tratado como uma pré-contagem para conferência.");
    if (inspection.activeItemIds.length === 0) warnings.push("A legenda da planta não foi associada ao catálogo IT4.");
    if (!inspection.pages.some((page) => page.sheetType === "plan")) warnings.push("Nenhuma prancha foi identificada como planta para contagem.");
    if (inspection.activeItemIds.length > 0 && findings.length === 0) warnings.push("Nenhuma ocorrência foi confirmada automaticamente; confira a planta e adicione os itens necessários.");

    await repo.updateProgress(id, { status: "detecting", stage: config.muse.enabled ? "Comparando evidências visuais" : "Localizando símbolos visuais", percent: 45 });
    if (config.muse.enabled) {
      const activeItems = catalog.items.filter((item) => inspection.activeItemIds.includes(item.id));
      const muse = new MuseSparkProvider(config.muse);
      const modelFindings: VisionCandidate[] = [];
      const references = await prepareIt4References(inspection.activeItemIds, catalog, storage, config, logger);
      for (const page of inspection.pages.filter((candidate) => candidate.sheetType === "plan" && candidate.previewPath)) {
        try {
          modelFindings.push(...await muse.detect(page, activeItems, references));
        } catch (error) {
          const message = error instanceof Error ? error.message : "erro desconhecido";
          warnings.push(`Muse Spark 1.3 não respondeu na prancha ${page.pageNumber}: ${message}`);
          logger.warn("muse_page_failed", { analysisId: id, page: page.pageNumber, message });
        }
      }
      findings = mergeFindings(findings, deduplicateVisionCandidates(modelFindings));
      provider = `baseline-vector-cv+${config.muse.model}`;
      if (modelFindings.length === 0) warnings.push("A camada Muse não retornou ocorrências utilizáveis; o resultado depende do baseline e da revisão manual.");
    }
    await repo.updateProgress(id, { status: "validating", stage: "Preparando evidências e confiança", percent: 80 });
    const output: PipelineOutput = { pages: inspection.pages, findings, activeItemIds: inspection.activeItemIds, warnings: [...new Set(warnings)], provider };
    await repo.savePipelineOutput(id, output);
    await finalizeReports(id, repo, storage, catalog);
    logger.info("analysis_ready", { analysisId: id, findings: findings.length, activeItems: inspection.activeItemIds.length, provider });
  } catch (error) {
    const code = error instanceof PlanvisionError ? error.code : "ANALYSIS_FAILED";
    const message = error instanceof Error ? error.message : "Falha desconhecida durante a análise";
    await repo.failAnalysis(id, code, message);
    logger.error("analysis_failed", { analysisId: id, code, message });
  }
}
