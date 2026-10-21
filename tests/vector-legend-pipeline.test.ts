import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JevSystemOneProvider } from "../src/adapters/ai/jev";
import { VisionModelProvider, type MusePageLayout, type VisionCandidate } from "../src/adapters/ai/muse";
import { runAnalysis } from "../src/application/analysis/pipeline";
import type { AppConfig } from "../src/config/index";
import type { AnalysisProvenance, Catalog, LegendRow, LegendRowDecision, PipelinePage, VisionTile, VisualDescriptionProfile } from "../src/domain/types";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";

const catalog: Catalog = {
  version: "vector-legend-test",
  source: "test",
  items: [
    { id: "extintor_po_abc", name: "Extintor de pó ABC", category: "Extintores", unit: "un", measurementType: "point", aliases: [] },
    { id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] },
    { id: "iluminacao_aclaramento", name: "Iluminação de aclaramento", category: "Iluminação", unit: "un", measurementType: "point", aliases: [] },
    { id: "acionador_manual", name: "Acionador manual", category: "Alarme", unit: "un", measurementType: "point", aliases: [] },
    { id: "sinalizacao_e1", name: "Sinalização E1", category: "Sinalizações do projeto", unit: "un", measurementType: "point", aliases: ["E1"] },
    { id: "sinalizacao_s1", name: "Sinalização S1", category: "Sinalizações do projeto", unit: "un", measurementType: "point", aliases: ["S1"] },
    { id: "direcao_fluxo_rota", name: "Direção do fluxo da rota", category: "Saídas", unit: "m", measurementType: "line_area", aliases: [] }
  ]
};

function tile(id: string, x: number, y: number, extra: Partial<VisionTile> = {}): VisionTile {
  return {
    id,
    path: `/tmp/${id}.png`,
    x: x - .01,
    y: y - .01,
    width: .03,
    height: .03,
    candidateBbox: { x, y, width: .01, height: .01, coordinateSpace: "normalized" },
    candidateKind: "point",
    ...extra
  };
}
const vectorTile = (id: string, x: number, y: number, extra: Partial<VisionTile> = {}): VisionTile =>
  tile(id, x, y, { detectionMethod: "vector_legend_match", matchMethod: "vector-match", legendMatchScore: .95, layer: "INC", ...extra });
const legacyTile = (id: string, x: number, y: number): VisionTile => tile(id, x, y, { detectionMethod: "pdf_vector_geometry" });
// Like the worker: a red code without a legend row carries no link score.
const codeTile = (id: string, x: number, y: number, code: string): VisionTile =>
  vectorTile(id, x, y, { matchMethod: "red-text-code", legendMatchScore: undefined, anchorText: code, candidateFamily: code[0] as "S" | "E" });
const clusterTile = (id: string, x: number, y: number, extra: Partial<VisionTile> = {}): VisionTile =>
  vectorTile(id, x, y, { matchMethod: "layer-cluster", legendMatchScore: 0, clusterGroupId: "U1", ...extra });

function page(pageNumber: number, visionTiles: VisionTile[], extra: Partial<PipelinePage> = {}): PipelinePage {
  return {
    pageNumber,
    widthPt: 1000,
    heightPt: 700,
    rotation: 0,
    sheetType: "plan",
    name: `Prancha ${pageNumber}`,
    text: "",
    previewPath: `/tmp/preview-${pageNumber}.png`,
    excludedRegions: [],
    visionTiles,
    ...extra
  };
}
const legendRows = (...rows: Array<[string, string]>): LegendRow[] =>
  rows.map(([legendId, text], index) => ({ legendId, text, bbox: [.9, .1 + index * .02, .98, .11 + index * .02] }));
const vectorPageData = (rows: LegendRow[]): Partial<PipelinePage> => ({
  vectorLegend: { rows, regions: { legend: [.88, .08, .99, .3], excluded: [[.88, .08, .99, .3]] } },
  vectorLegendAvailable: true,
  vectorContent: { drawings: 900, textWords: 120, kind: "vector" }
});
const inspectionJson = (pages: PipelinePage[]) => ({ schema_version: "planvision.worker-output.v1", pages, findings: [], activeItemIds: [], warnings: [], provider: "fake-worker" });

function decision(overrides: Partial<LegendRowDecision>): LegendRowDecision {
  return { itemId: undefined, confidence: 0, probability: 0, autoAccepted: false, alternatives: [], reason: "decisão de teste", outcome: "failed", ...overrides };
}
const legendDecisions: Record<string, LegendRowDecision> = {
  L1: decision({ itemId: "extintor_po_abc", confidence: .93, probability: .9, autoAccepted: true, outcome: "classified", alternatives: [{ itemId: "hidrante_simples", probability: .05 }] }),
  L2: decision({ itemId: "hidrante_simples", confidence: .9, probability: .88, autoAccepted: true, outcome: "classified" }),
  L3: decision({ confidence: .95, outcome: "manual_review", reason: "Jev encaminhou a linha para manual_review" }),
  L4: decision({ outcome: "failed", reason: "Falha ao consultar o Jev para a legenda (HTTP 503); requer revisão humana." }),
  L5: decision({ itemId: "iluminacao_aclaramento", confidence: .9, probability: .6, autoAccepted: false, outcome: "classified" }),
  "code:S1": decision({ itemId: "sinalizacao_s1", confidence: .95, probability: .92, autoAccepted: true, outcome: "classified" })
};

function jevDecision(pageNumber: number, value: VisionTile, itemId: string, source: VisionCandidate["source"] = "jev", confidence: VisionCandidate["confidence"] = "alta"): VisionCandidate {
  return {
    pageNumber,
    candidateId: value.id,
    itemId,
    alternatives: [],
    bbox: value.candidateBbox!,
    contextBbox: { x: value.x, y: value.y, width: value.width, height: value.height, coordinateSpace: "normalized" },
    source,
    confidence,
    evidence: { source, reason: `Decisão de teste: ${itemId}`, candidateId: value.id, tileId: value.id, confidenceScore: .8, modelConfidence: .9, jevChoice: itemId }
  };
}

type Harness = {
  root: string;
  storage: Storage;
  repository: MemoryRepository;
  id: string;
  binary: string;
  workerCalls: () => Promise<string[][]>;
};

async function harness(outputs: { layout?: unknown; candidates: unknown }): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), "planvision-vector-legend-"));
  const storage = new Storage(path.join(root, "data"));
  await storage.init();
  const repository = new MemoryRepository(catalog);
  const id = randomUUID();
  await repository.createAnalysis({ id, name: "Trilha vetorial", originalFilename: "planta.pdf", inputSha256: "sha-vector", catalogVersion: catalog.version });
  const fixturePath = path.join(root, "fake-worker-fixture.json");
  const callsPath = path.join(root, "fake-worker-calls.jsonl");
  await writeFile(fixturePath, JSON.stringify(outputs));
  const binary = path.join(root, "fake-worker.cjs");
  // Stands in for python_worker/planvision_pdf.py: records argv and writes the
  // synthetic inspection for the requested mode.
  await writeFile(binary, [
    "#!/usr/bin/env node",
    "const fs = require(\"node:fs\");",
    "const path = require(\"node:path\");",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");`,
    `const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, "utf8"));`,
    "const output = args[args.indexOf(\"--output\") + 1];",
    "fs.mkdirSync(path.dirname(output), { recursive: true });",
    "fs.writeFileSync(output, JSON.stringify(args.includes(\"--layout-only\") ? fixture.layout : fixture.candidates));",
    ""
  ].join("\n"));
  await chmod(binary, 0o755);
  return {
    root,
    storage,
    repository,
    id,
    binary,
    workerCalls: async () => (await readFile(callsPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[])
  };
}

function testConfig(context: Harness, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    postgresAdminDatabase: "postgres",
    queueMaxAttempts: 3,
    queueBackoffMs: 5_000,
    storageRoot: path.join(context.root, "data"),
    maxConcurrentUploadsPerUser: 2,
    maxActiveAnalysesPerUser: 5,
    cacheTtlDays: 30,
    catalogPath: path.join(context.root, "catalog.json"),
    it4PdfPath: path.join(context.root, "it4-ausente.pdf"),
    maxUploadBytes: 1_000_000,
    maxPages: 10,
    analysisTimeoutMs: 60_000,
    previewDpi: 72,
    visionDpi: 72,
    pythonBinary: context.binary,
    adminUsername: "admin",
    runEmbeddedWorker: false,
    visionProvider: "muse",
    muse: { enabled: false, baseUrl: "https://muse.example.test", model: "muse-test", layoutRetries: 0 },
    gemini: { model: "gemini-test", layoutRetries: 0 },
    jev: {
      enabled: true, imagesEnabled: false, apiKey: "jev-test-key", endpoint: "https://jev.example.test/v2/process", model: "jev-latest",
      batchSize: 8, useHumanReviewedExamples: false, autoAcceptMinConfidence: .75, autoAcceptMinProbability: .75, timeoutMs: 1_000
    },
    vectorLegendMatchEnabled: true,
    ...overrides
  };
}

const silentLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

type LegendCall = { page: number; rows: LegendRow[]; itemIds: string[] };
type DetectCall = { page: number; tiles: string[] };

function spyOnJev(answers: Record<string, string>) {
  const legendCalls: LegendCall[] = [];
  const detectCalls: DetectCall[] = [];
  vi.spyOn(JevSystemOneProvider.prototype, "classifyLegendRows").mockImplementation(async (legendPage, rows, items, logger, flushTrace) => {
    legendCalls.push({ page: legendPage.pageNumber, rows, itemIds: items.map((item) => item.id) });
    // Same trace contract as the real provider; the pipeline maps it to progress.
    logger?.info("jev_legend_batch_started", { page: legendPage.pageNumber, batchIndex: 1, batchCount: 1, rows: rows.length });
    await flushTrace?.();
    logger?.info("jev_legend_rows_classified", { page: legendPage.pageNumber, rows: rows.length, classified: rows.filter((row) => legendDecisions[row.legendId]?.itemId).length });
    await flushTrace?.();
    return new Map(rows.map((row) => [row.legendId, legendDecisions[row.legendId] || decision({ outcome: "failed" })]));
  });
  vi.spyOn(JevSystemOneProvider.prototype, "detect").mockImplementation(async (detectPage) => {
    const tiles = detectPage.visionTiles || [];
    detectCalls.push({ page: detectPage.pageNumber, tiles: tiles.map((value) => value.id) });
    return tiles.flatMap((value) => answers[value.id] ? [jevDecision(detectPage.pageNumber, value, answers[value.id])] : []);
  });
  return { legendCalls, detectCalls };
}

async function traceEvents(context: Harness): Promise<Array<Record<string, unknown>>> {
  const text = await context.storage.readJobText(context.id, "artifacts/analysis-trace.jsonl");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function recordedProvenance(context: Harness): Promise<AnalysisProvenance> {
  const events = await context.repository.listAnalysisDossierEvents(context.id);
  const output = events.find((event) => event.eventType === "pipeline_result_recorded");
  return output?.payload.provenance as AnalysisProvenance;
}

async function expectReady(context: Harness): Promise<void> {
  const analysis = await context.repository.getAnalysis(context.id);
  expect(analysis?.errorMessage).toBeUndefined();
  expect(analysis?.status).toBe("ready_for_review");
}

/** Plan page with every outcome, a code group, a cluster group, a singleton and a legacy tile. */
function noLayoutFixture() {
  const page1Tiles = [
    vectorTile("p1-l1-a", .10, .30, { legendId: "L1" }),
    vectorTile("p1-l1-b", .15, .30, { legendId: "L1" }),
    vectorTile("p1-l2-e1", .20, .30, { legendId: "L2", anchorText: "E1", candidateFamily: "E" }),
    vectorTile("p1-l3-a", .25, .30, { legendId: "L3" }),
    vectorTile("p1-l4-a", .30, .30, { legendId: "L4" }),
    vectorTile("p1-l5-a", .35, .30, { legendId: "L5" }),
    codeTile("p1-s1-a", .40, .30, "S1"),
    codeTile("p1-s1-b", .45, .30, "S1"),
    codeTile("p1-s1-c", .50, .30, "S1"),
    clusterTile("p1-u1-a", .60, .60),
    clusterTile("p1-u1-b", .70, .60),
    clusterTile("p1-u1-c", .80, .60),
    clusterTile("p1-single", .615, .615, { clusterGroupId: "S", singleton: true }),
    legacyTile("p1-legacy-1", .40, .70)
  ];
  const pages = [
    page(1, page1Tiles, vectorPageData(legendRows(["L1", "EXTINTOR PÓ ABC 4 KG"], ["L2", "HIDRANTE SIMPLES"], ["L3", "ROTA DE FUGA"], ["L4", "ACIONADOR MANUAL"], ["L5", "LUMINÁRIA DE EMERGÊNCIA"]))),
    page(2, [vectorTile("p2-l1-a", .20, .20, { legendId: "L1" })], vectorPageData(legendRows(["L1", "EXTINTOR"]))),
    page(3, [legacyTile("p3-legacy-3", .30, .30)], { vectorLegendAvailable: false, vectorContent: { drawings: 0, textWords: 0, kind: "raster" } })
  ];
  return inspectionJson(pages);
}

const perCandidateAnswers = {
  "p1-l4-a": "acionador_manual",
  "p1-u1-b": "iluminacao_aclaramento",
  "p1-single": "hidrante_simples",
  "p1-legacy-1": "acionador_manual",
  "p3-legacy-3": "hidrante_simples"
};

describe("pipeline com a trilha vetorial guiada pela legenda", () => {
  const roots: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("falha a análise com mensagem clara quando Jev está ligado sem chave", async () => {
    const context = await harness({ candidates: inspectionJson([]) });
    roots.push(context.root);

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context, {
      jev: { ...testConfig(context).jev!, apiKey: undefined }
    }), silentLogger());

    const analysis = await context.repository.getAnalysis(context.id);
    expect(analysis?.status).toBe("failed");
    expect(analysis?.errorCode).toBe("AI_PROVIDER_CONFIGURATION_INVALID");
    expect(analysis?.errorMessage).toContain("TYPESAFE_API_KEY não configurada");
    await expect(context.workerCalls()).rejects.toThrow("ENOENT");
  });

  it("classifica cada linha uma vez por página vetorial, sem provedor visual, e só o resto segue por candidato", async () => {
    const context = await harness({ candidates: noLayoutFixture() });
    roots.push(context.root);
    const { legendCalls, detectCalls } = spyOnJev(perCandidateAnswers);

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context), silentLogger());
    await expectReady(context);

    const workerCalls = await context.workerCalls();
    expect(workerCalls).toHaveLength(1);
    expect(workerCalls[0]).toContain("--vector-legend-match");
    expect(workerCalls[0]).not.toContain("--layout-only");

    // One call per vector page, with the code pseudo-row in the same call and
    // only countable point items as options.
    expect(legendCalls.map((call) => call.page)).toEqual([1, 2]);
    expect(legendCalls[0].rows.map((row) => row.legendId)).toEqual(["L1", "L2", "L3", "L4", "L5", "code:S1"]);
    expect(legendCalls[0].rows[5]).toMatchObject({ kind: "code", code: "S1", text: "Código de projeto S1 marcado na planta" });
    expect(legendCalls[0].itemIds).not.toContain("direcao_fluxo_rota");
    expect(legendCalls[1].rows.map((row) => row.legendId)).toEqual(["L1"]);

    // Handled occurrences never reach the per-candidate path; failed rows,
    // the cluster representative, singletons and legacy tiles do.
    expect(detectCalls).toEqual([
      { page: 1, tiles: ["p1-l4-a", "p1-u1-b", "p1-single", "p1-legacy-1"] },
      { page: 3, tiles: ["p3-legacy-3"] }
    ]);

    const findings = await context.repository.listFindings(context.id);
    const byCandidate = new Map(findings.map((finding) => [finding.evidence.candidateId, finding]));
    for (const candidateId of ["p1-l1-a", "p1-l1-b", "p2-l1-a"]) {
      expect(byCandidate.get(candidateId)).toMatchObject({
        itemId: "extintor_po_abc",
        source: "vector-legend",
        confidence: "alta",
        reviewStatus: "accepted",
        evidence: { legendId: "L1", legendClassSource: "jev", detectionMethod: "vector_legend_match" }
      });
    }
    for (const candidateId of ["p1-s1-a", "p1-s1-b", "p1-s1-c"]) {
      expect(byCandidate.get(candidateId)).toMatchObject({
        itemId: "sinalizacao_s1",
        source: "vector-legend",
        confidence: "alta",
        reviewStatus: "accepted",
        evidence: { legendId: "code:S1", confidenceScore: .92 }
      });
    }
    expect(byCandidate.get("p1-l4-a")).toMatchObject({ itemId: "acionador_manual", source: "jev", evidence: { legendId: "L4", detectionMethod: "vector_legend_match" } });
    expect(byCandidate.get("p1-u1-b")).toMatchObject({ itemId: "iluminacao_aclaramento", source: "jev" });
    for (const candidateId of ["p1-u1-a", "p1-u1-c"]) {
      expect(byCandidate.get(candidateId)).toMatchObject({
        itemId: "iluminacao_aclaramento",
        confidence: "media",
        evidence: { clusterGroupId: "U1", propagatedFromCandidateId: "p1-u1-b", reason: expect.stringContaining("Classe propagada do representante do grupo U1") }
      });
    }
    for (const candidateId of ["p1-l2-e1", "p1-l3-a", "p1-l5-a"]) expect(byCandidate.has(candidateId)).toBe(false);
    expect(findings).toHaveLength(13);

    const candidates = new Map((await context.repository.listCandidates(context.id)).map((candidate) => [candidate.candidateId, candidate]));
    expect(candidates.size).toBe(16);
    expect(candidates.get("p1-l2-e1")).toMatchObject({ status: "ambiguous", evidence: { reason: expect.stringContaining("Divergência: código vetorial E1") } });
    expect(candidates.get("p1-l3-a")).toMatchObject({ status: "unclassified", evidence: { legendId: "L3", reason: expect.stringContaining("manual_review") } });
    expect(candidates.get("p1-l5-a")).toMatchObject({ status: "ambiguous", alternatives: [expect.objectContaining({ itemId: "iluminacao_aclaramento" })] });

    const provenance = await recordedProvenance(context);
    expect(provenance.pipeline.vectorLegendMatch).toEqual({ enabled: true });
    expect(provenance.execution).toMatchObject({
      legendRowsDetected: 6,
      legendRowsClassified: 4,
      vectorCandidates: 14,
      candidatesFallbackToImages: 3,
      vectorPages: 2,
      nonVectorPages: 1,
      clusterGroups: 1,
      propagatedCandidates: 2,
      candidatesSentToJev: 5
    });
    expect(provenance.execution?.stageDurationsMs?.legendClassification).toEqual(expect.any(Number));

    const events = await traceEvents(context);
    expect(events.some((event) => event.event === "analysis_progress" && event.stage === "Jev classificando o lote 1 de 1 da legenda da prancha 1 · 6 linhas")).toBe(true);
    expect(events.find((event) => event.event === "vector_legend_classification_completed" && event.page === 1)).toMatchObject({
      legendRows: 5,
      legendRowsClassified: 3,
      legendRowsManualReview: 1,
      legendRowsFailed: 1,
      codeRows: 1,
      codeRowsClassified: 1,
      candidatesInherited: 5,
      candidatesWithSuggestion: 2,
      candidatesForReview: 1,
      // p1-l4-a (failed row) plus the U1 group and the singleton, which have no row.
      candidatesBackToPerCandidatePath: 5
    });
    expect(events.find((event) => event.event === "vector_cluster_propagation_completed")).toMatchObject({ clusterGroups: 1, propagated: 2, propagatedWithClass: 2 });
    expect(JSON.stringify(events)).not.toContain("EXTINTOR PÓ ABC");
    expect(JSON.stringify(events)).not.toContain("jev-test-key");
  });

  it("com a flag desligada não chama a legenda nem passa a flag ao worker", async () => {
    const context = await harness({ candidates: noLayoutFixture() });
    roots.push(context.root);
    const { legendCalls, detectCalls } = spyOnJev(perCandidateAnswers);

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context, { vectorLegendMatchEnabled: false }), silentLogger());
    await expectReady(context);

    const workerCalls = await context.workerCalls();
    expect(workerCalls).toHaveLength(1);
    expect(workerCalls[0]).not.toContain("--vector-legend-match");
    expect(legendCalls).toEqual([]);
    expect(detectCalls.map((call) => [call.page, call.tiles.length])).toEqual([[1, 14], [2, 1], [3, 1]]);
    const provenance = await recordedProvenance(context);
    expect(provenance.pipeline.vectorLegendMatch).toEqual({ enabled: false });
    expect(provenance.execution).not.toHaveProperty("legendRowsDetected");
    expect(provenance.execution).not.toHaveProperty("clusterGroups");
    expect(provenance.execution?.stageDurationsMs).not.toHaveProperty("legendClassification");
    const findings = await context.repository.listFindings(context.id);
    expect(findings.every((finding) => finding.source === "jev")).toBe(true);
  });

  it("devolve ao fluxo por candidato todas as ocorrências quando a classificação da legenda lança erro", async () => {
    const context = await harness({ candidates: noLayoutFixture() });
    roots.push(context.root);
    const { detectCalls } = spyOnJev(perCandidateAnswers);
    vi.mocked(JevSystemOneProvider.prototype.classifyLegendRows).mockRejectedValue(new Error("TYPESAFE_API_KEY não configurada"));

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context), silentLogger());
    await expectReady(context);

    // Only the cluster members are still kept out: their representative decides for them.
    expect(detectCalls.find((call) => call.page === 1)?.tiles).toEqual([
      "p1-l1-a", "p1-l1-b", "p1-l2-e1", "p1-l3-a", "p1-l4-a", "p1-l5-a", "p1-s1-a", "p1-s1-b", "p1-s1-c", "p1-u1-b", "p1-single", "p1-legacy-1"
    ]);
    expect(detectCalls.find((call) => call.page === 2)?.tiles).toEqual(["p2-l1-a"]);
    const events = await context.repository.listAnalysisDossierEvents(context.id);
    const warnings = events.find((event) => event.eventType === "pipeline_result_recorded")?.payload.warnings as string[];
    expect(warnings.some((warning) => warning.includes("Jev não classificou a legenda da prancha 1"))).toBe(true);
    const provenance = await recordedProvenance(context);
    expect(provenance.execution).toMatchObject({ legendRowsClassified: 0, candidatesFallbackToImages: 12, clusterGroups: 1, propagatedCandidates: 2 });
  });

  it("com o Muse delimitando a planta, o casamento vetorial roda em todas as páginas e não é descartado pelo escopo", async () => {
    const layout = inspectionJson([
      { ...page(1, []), layoutPreviewPath: "/tmp/layout-1.png", previewPath: undefined },
      { ...page(2, [], { sheetType: "unknown" }), layoutPreviewPath: "/tmp/layout-2.png", previewPath: undefined }
    ]);
    const candidates = inspectionJson([
      page(1, [
        vectorTile("p1-l1-in", .20, .30, { legendId: "L1" }),
        vectorTile("p1-l1-out", .80, .30, { legendId: "L1" }),
        vectorTile("p1-l4-a", .30, .30, { legendId: "L4" }),
        legacyTile("p1-legacy-1", .40, .50),
        legacyTile("p1-legacy-out", .90, .50)
      ], vectorPageData(legendRows(["L1", "EXTINTOR"], ["L4", "ACIONADOR MANUAL"]))),
      page(2, [vectorTile("p2-l1-a", .50, .50, { legendId: "L1" })], { ...vectorPageData(legendRows(["L1", "EXTINTOR"])), sheetType: "unknown" })
    ]);
    const context = await harness({ layout, candidates });
    roots.push(context.root);
    const { legendCalls, detectCalls } = spyOnJev({ "p1-l4-a": "acionador_manual" });
    const layouts: Record<number, MusePageLayout> = {
      1: { pageType: "mixed", confidence: .95, regions: [{ kind: "building_plan", bbox: { x: 0, y: 0, width: .5, height: 1, coordinateSpace: "normalized" }, confidence: .95 }] },
      2: { pageType: "informational", confidence: .95, regions: [{ kind: "legend", bbox: { x: 0, y: 0, width: 1, height: 1, coordinateSpace: "normalized" }, confidence: .95 }] }
    };
    vi.spyOn(VisionModelProvider.prototype, "analyzePageLayout").mockImplementation(async (layoutPage) => layouts[layoutPage.pageNumber]);
    const describeCalls: string[][] = [];
    const profile = { schemaVersion: "planvision.visual-description.v1", globalForm: { silhouette: "círculo", composition: [] }, appearance: { colors: ["vermelho"], fillAndTexture: [], lineStyle: "contínuo" }, specificFeatures: [], notObserved: [] } as VisualDescriptionProfile;
    vi.spyOn(VisionModelProvider.prototype, "describeCandidates").mockImplementation(async (_page, tiles) => {
      describeCalls.push(tiles.map((value) => value.id));
      return new Map(tiles.map((value) => [value.id, profile]));
    });
    const fallbackCalls: string[][] = [];
    vi.spyOn(VisionModelProvider.prototype, "detect").mockImplementation(async (fallbackPage) => {
      const tiles = fallbackPage.visionTiles || [];
      fallbackCalls.push(tiles.map((value) => value.id));
      return tiles.map((value) => jevDecision(fallbackPage.pageNumber, value, "hidrante_simples", "muse", "media"));
    });

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context, {
      muse: { enabled: true, apiKey: "muse-test-key", baseUrl: "https://muse.example.test", model: "muse-test", layoutRetries: 0 }
    }), silentLogger());
    await expectReady(context);

    const workerCalls = await context.workerCalls();
    expect(workerCalls).toHaveLength(2);
    expect(workerCalls[0]).toContain("--layout-only");
    expect(workerCalls[0]).not.toContain("--vector-legend-match");
    expect(workerCalls[1]).toContain("--vector-legend-match");
    expect(workerCalls[1][workerCalls[1].indexOf("--only-pages") + 1]).toBe("1,2");
    expect(workerCalls[1][workerCalls[1].indexOf("--force-plan-pages") + 1]).toBe("1");

    expect(legendCalls.map((call) => call.page)).toEqual([1]);
    expect(describeCalls).toEqual([["p1-l4-a", "p1-legacy-1"]]);
    expect(detectCalls).toEqual([{ page: 1, tiles: ["p1-l4-a", "p1-legacy-1"] }]);
    expect(fallbackCalls).toEqual([["p1-legacy-1"]]);

    const findings = await context.repository.listFindings(context.id);
    const byCandidate = new Map(findings.map((finding) => [finding.evidence.candidateId, finding]));
    for (const candidateId of ["p1-l1-in", "p1-l1-out"]) {
      expect(byCandidate.get(candidateId)).toMatchObject({ itemId: "extintor_po_abc", source: "vector-legend", reviewStatus: "accepted" });
    }
    expect(byCandidate.get("p2-l1-a")).toMatchObject({ itemId: "extintor_po_abc", source: "vector-legend", confidence: "media", reviewStatus: "suggested", evidence: { autoApproved: false } });
    expect(byCandidate.get("p1-l4-a")).toMatchObject({ itemId: "acionador_manual", source: "jev" });
    const candidateIds = (await context.repository.listCandidates(context.id)).map((candidate) => candidate.candidateId);
    expect(candidateIds).not.toContain("p1-legacy-out");
    expect(candidateIds).toEqual(expect.arrayContaining(["p1-l1-out", "p2-l1-a", "p1-legacy-1"]));

    const events = await traceEvents(context);
    const bypass = events.filter((event) => event.event === "vector_legend_scope_bypassed");
    expect(bypass.find((event) => event.page === 1)).toMatchObject({ legacyDetectorRan: true, vectorCandidates: 3, candidatesOutsideLayoutScope: 1 });
    expect(bypass.find((event) => event.page === 2)).toMatchObject({ legacyDetectorRan: false, vectorCandidates: 1, candidatesOutsideLayoutScope: 1 });
    const provenance = await recordedProvenance(context);
    expect(provenance.execution).toMatchObject({ candidatesSentToMuseDescription: 2, candidatesSentToMuseFallback: 1, candidatesFallbackToImages: 1, vectorPages: 2 });
  });

  it("sem Jev, só o representante do grupo vai ao Muse e à adjudicação; os membros herdam o resultado final", async () => {
    const layout = inspectionJson([{ ...page(1, []), layoutPreviewPath: "/tmp/layout-1.png", previewPath: undefined }]);
    const candidates = inspectionJson([page(1, [
      clusterTile("p1-u1-a", .10, .60),
      clusterTile("p1-u1-b", .20, .60),
      clusterTile("p1-u1-c", .30, .60),
      vectorTile("p1-l1-a", .40, .30, { legendId: "L1" }),
      legacyTile("p1-legacy-1", .50, .50)
    ], vectorPageData(legendRows(["L1", "EXTINTOR"])))]);
    const context = await harness({ layout, candidates });
    roots.push(context.root);
    const legendSpy = vi.spyOn(JevSystemOneProvider.prototype, "classifyLegendRows");
    vi.spyOn(VisionModelProvider.prototype, "analyzePageLayout").mockResolvedValue({
      pageType: "plan", confidence: .95, regions: [{ kind: "building_plan", bbox: { x: 0, y: 0, width: 1, height: 1, coordinateSpace: "normalized" }, confidence: .95 }]
    });
    const visionCalls: string[][] = [];
    vi.spyOn(VisionModelProvider.prototype, "detect").mockImplementation(async (detectPage) => {
      const tiles = detectPage.visionTiles || [];
      visionCalls.push(tiles.map((value) => value.id));
      return tiles.map((value) => value.id === "p1-u1-a"
        ? {
          ...jevDecision(1, value, "iluminacao_aclaramento", "muse", "media"),
          itemId: undefined,
          alternatives: [
            { itemId: "iluminacao_aclaramento", confidence: "media" as const, reason: "forma de luminária" },
            { itemId: "extintor_po_abc", confidence: "media" as const, reason: "também possível" }
          ]
        }
        : jevDecision(1, value, value.id === "p1-l1-a" ? "extintor_po_abc" : "hidrante_simples", "muse", "alta"));
    });
    const adjudicationCalls: string[][] = [];
    vi.spyOn(VisionModelProvider.prototype, "adjudicateConflicts").mockImplementation(async (_page, conflicts) => {
      adjudicationCalls.push(conflicts.map((conflict) => conflict.candidateId));
      return conflicts.map((conflict) => ({ ...conflict, itemId: "iluminacao_aclaramento", alternatives: [], confidence: "alta" as const }));
    });

    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context, {
      muse: { enabled: true, apiKey: "muse-test-key", baseUrl: "https://muse.example.test", model: "muse-test", layoutRetries: 0 },
      jev: { ...testConfig(context).jev!, enabled: false }
    }), silentLogger());
    await expectReady(context);

    expect(legendSpy).not.toHaveBeenCalled();
    expect(visionCalls).toEqual([["p1-u1-a", "p1-l1-a", "p1-legacy-1"]]);
    expect(adjudicationCalls).toEqual([["p1-u1-a"]]);
    const findings = new Map((await context.repository.listFindings(context.id)).map((finding) => [finding.evidence.candidateId, finding]));
    for (const candidateId of ["p1-u1-a", "p1-u1-b", "p1-u1-c"]) expect(findings.get(candidateId)?.itemId).toBe("iluminacao_aclaramento");
    expect(findings.get("p1-u1-b")).toMatchObject({ evidence: { propagatedFromCandidateId: "p1-u1-a", clusterGroupId: "U1" } });
    expect(findings.get("p1-l1-a")).toMatchObject({ itemId: "extintor_po_abc", source: "muse", evidence: { legendId: "L1" } });
    const events = await context.repository.listAnalysisDossierEvents(context.id);
    const warnings = events.find((event) => event.eventType === "pipeline_result_recorded")?.payload.warnings as string[];
    expect(warnings.some((warning) => warning.includes("o Jev não está ativo"))).toBe(true);
    const provenance = await recordedProvenance(context);
    expect(provenance.execution).toMatchObject({ clusterGroups: 1, propagatedCandidates: 2, candidatesSentToMuseClassification: 3, legendRowsClassified: 0 });
  });
});
