import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAnalysis } from "../src/application/analysis/pipeline";
import type { AppConfig } from "../src/config/index";
import { PlanvisionError, isTransientAnalysisFailure } from "../src/domain/errors";
import { catalog } from "./fixtures";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { analysisQueueJobOptions, queueProcessingError, queueRetryDelay, shouldRetryQueueFailure } from "../src/infrastructure/queue";
import { findOrphanedAnalyses } from "../src/infrastructure/queue-recovery";
import { UnrecoverableError } from "bullmq";

type WorkerResult = Record<string, unknown>;

const emptyInspection: WorkerResult = {
  schema_version: "planvision.worker-output.v1",
  pages: [{ pageNumber: 1, widthPt: 1000, heightPt: 700, rotation: 0, sheetType: "plan", name: "Prancha 1", text: "", excludedRegions: [] }],
  findings: [],
  activeItemIds: [],
  warnings: [],
  provider: "fake-worker"
};

function testConfig(root: string, pythonBinary: string, vectorLegendMatchEnabled = false): AppConfig {
  return {
    port: 3000,
    host: "127.0.0.1",
    postgresAdminDatabase: "postgres",
    queueMaxAttempts: 3,
    queueBackoffMs: 250,
    storageRoot: path.join(root, "data"),
    maxConcurrentUploadsPerUser: 2,
    maxActiveAnalysesPerUser: 5,
    cacheTtlDays: 30,
    catalogPath: path.join(root, "catalog.json"),
    it4PdfPath: path.join(root, "it4.pdf"),
    maxUploadBytes: 1_000_000,
    maxPages: 10,
    analysisTimeoutMs: 5_000,
    previewDpi: 72,
    visionDpi: 72,
    pythonBinary,
    adminUsername: "admin",
    runEmbeddedWorker: false,
    visionProvider: "muse",
    muse: { enabled: false, baseUrl: "https://muse.example.test", model: "muse-test", layoutRetries: 0 },
    gemini: { model: "gemini-test", layoutRetries: 0 },
    jev: { enabled: false, imagesEnabled: false, endpoint: "https://jev.example.test/v2/process", model: "jev-test", batchSize: 8, autoAcceptMinConfidence: .75, autoAcceptMinProbability: .75, timeoutMs: 1_000 },
    vectorLegendMatchEnabled
  };
}

async function writeFakeWorker(root: string, response: WorkerResult, options: { failVectorFlag?: WorkerResult } = {}): Promise<string> {
  const filename = path.join(root, "fake-python-worker.cjs");
  const source = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "const output = args[args.indexOf('--output') + 1];",
    "fs.mkdirSync(path.dirname(output), { recursive: true });",
    options.failVectorFlag
      ? `if (args.includes('--vector-legend-match')) { fs.writeFileSync(output, JSON.stringify(${JSON.stringify(options.failVectorFlag)})); process.exit(1); }`
      : "",
    `fs.writeFileSync(output, JSON.stringify(${JSON.stringify(response)}));`
  ].filter(Boolean).join("\n");
  await writeFile(filename, source);
  await chmod(filename, 0o755);
  return filename;
}

async function harness(response: WorkerResult, options: { failVectorFlag?: WorkerResult } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "planvision-worker-reliability-"));
  const storage = new Storage(path.join(root, "data"));
  await storage.init();
  const repository = new MemoryRepository(catalog);
  const id = randomUUID();
  await repository.createAnalysis({ id, name: "Teste worker", originalFilename: "planta.pdf", inputSha256: "sha-worker", catalogVersion: catalog.version });
  const pythonBinary = await writeFakeWorker(root, response, options);
  return { root, storage, repository, id, pythonBinary };
}

const silentLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("confiabilidade do contrato e das retentativas do worker", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("marca WORKER_CONTRACT_INVALID quando a versão do resultado é desconhecida", async () => {
    const context = await harness({ ...emptyInspection, schema_version: "planvision.worker-output.v9" });
    roots.push(context.root);
    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context.root, context.pythonBinary), silentLogger());
    expect(await context.repository.getAnalysis(context.id)).toMatchObject({
      status: "failed",
      errorCode: "WORKER_CONTRACT_INVALID",
      errorMessage: expect.stringContaining("schema_version=planvision.worker-output.v9")
    });
  });

  it("rejeita campos obrigatórios ausentes no resultado do worker", async () => {
    const context = await harness({ ...emptyInspection, pages: [{}] });
    roots.push(context.root);
    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context.root, context.pythonBinary), silentLogger());
    expect(await context.repository.getAnalysis(context.id)).toMatchObject({
      status: "failed",
      errorCode: "WORKER_CONTRACT_INVALID",
      errorMessage: expect.stringContaining("pages.0.pageNumber")
    });
  });

  it("mapeia e persiste o erro estruturado PDF_ENCRYPTED com mensagem em português", async () => {
    const context = await harness({
      schema_version: "planvision.worker-output.v1",
      error: { code: "PDF_ENCRYPTED", message: "O PDF está protegido por senha.", detail: "Encrypted: yes" }
    });
    roots.push(context.root);
    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context.root, context.pythonBinary), silentLogger());
    expect(await context.repository.getAnalysis(context.id)).toMatchObject({
      status: "failed",
      errorCode: "PDF_ENCRYPTED",
      errorMessage: "O PDF está protegido por senha e não pode ser analisado."
    });
    expect((await context.repository.listAnalysisDossierEvents(context.id)).some((event) => event.eventType === "analysis_failed")).toBe(true);
  });

  it("repete sem a flag vetorial e salva o aviso no resultado e na trilha", async () => {
    const context = await harness(emptyInspection, {
      failVectorFlag: {
        schema_version: "planvision.worker-output.v1",
        error: { code: "INTERNAL", message: "Falha da trilha vetorial", detail: "vector_legend_match indisponível" }
      }
    });
    roots.push(context.root);
    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context.root, context.pythonBinary, true), silentLogger());
    const analysis = await context.repository.getAnalysis(context.id);
    expect(analysis?.status).toBe("ready_for_review");
    expect(analysis?.summary.warnings.some((warning) => warning.includes("código INTERNAL"))).toBe(true);
    const trace = await context.storage.readJobText(context.id, "artifacts/analysis-trace.jsonl");
    expect(trace).toContain("vector_legend_worker_retry_without_flag");
    expect(trace).toContain("vector_legend_fallback_completed");
  });

  it("não repete o worker vetorial depois de consumir o tempo limite", async () => {
    const context = await harness(emptyInspection, {
      failVectorFlag: {
        schema_version: "planvision.worker-output.v1",
        error: { code: "TIMEOUT", message: "A leitura excedeu o prazo", detail: "timeout" }
      }
    });
    roots.push(context.root);
    await runAnalysis(context.id, context.repository, context.storage, catalog, testConfig(context.root, context.pythonBinary, true), silentLogger());
    expect(await context.repository.getAnalysis(context.id)).toMatchObject({ status: "failed", errorCode: "WORKER_TIMEOUT" });
    const trace = await context.storage.readJobText(context.id, "artifacts/analysis-trace.jsonl");
    expect(trace).not.toContain("vector_legend_worker_retry_without_flag");
  });

  it("define backoff exponencial e não tenta novamente falhas determinísticas", () => {
    const transient = new PlanvisionError("WORKER_TIMEOUT", "timeout", 503, { retryable: true });
    const providerNetwork = new PlanvisionError("AI_PROVIDER_NETWORK_ERROR", "HTTP 503", 503);
    const deterministic = new PlanvisionError("PDF_ENCRYPTED", "protegido", 422);
    expect(analysisQueueJobOptions({ queueMaxAttempts: 4, queueBackoffMs: 700 })).toMatchObject({
      attempts: 4,
      backoff: { type: "exponential", delay: 700 }
    });
    expect(isTransientAnalysisFailure(transient)).toBe(true);
    expect(isTransientAnalysisFailure(providerNetwork)).toBe(true);
    expect(isTransientAnalysisFailure(deterministic)).toBe(false);
    expect(isTransientAnalysisFailure(new PlanvisionError("WORKER_TIMEOUT", "tempo limite", 503))).toBe(true);
    expect(isTransientAnalysisFailure(new Error("timeout while processing PDF"))).toBe(false);
    expect(isTransientAnalysisFailure(new Error("provedor respondeu HTTP 429"))).toBe(true);
    expect(isTransientAnalysisFailure(new PlanvisionError("PDF_INVALID", "provedor respondeu HTTP 503", 422))).toBe(false);
    expect(isTransientAnalysisFailure(new Error("job stalled more than allowable limit"))).toBe(false);
    expect(shouldRetryQueueFailure(transient, 1, 3)).toBe(true);
    expect(shouldRetryQueueFailure(transient, 3, 3)).toBe(false);
    expect(shouldRetryQueueFailure(deterministic, 1, 3)).toBe(false);
    expect(queueRetryDelay(700, 2)).toBe(1_400);
    expect(queueProcessingError(transient)).toBe(transient);
    expect(queueProcessingError(deterministic)).toBeInstanceOf(UnrecoverableError);
  });

  it("localiza análises em execução sem job ativo usando os repositórios existentes", async () => {
    const repository = new MemoryRepository(catalog);
    const orphanId = randomUUID();
    const activeId = randomUUID();
    await repository.createAnalysis({ id: orphanId, name: "Órfã", originalFilename: "a.pdf", inputSha256: "a", catalogVersion: catalog.version });
    await repository.createAnalysis({ id: activeId, name: "Ativa", originalFilename: "b.pdf", inputSha256: "b", catalogVersion: catalog.version });
    await repository.updateProgress(orphanId, { status: "detecting", stage: "Lendo prancha", percent: 42 });
    await repository.updateProgress(activeId, { status: "inspecting", stage: "Inspetando", percent: 20 });

    const found = await findOrphanedAnalyses(repository, async (analysis) => analysis.id === activeId);
    expect(found.map((analysis) => analysis.id)).toEqual([orphanId]);
  });
});
