import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import type { AppConfig } from "../src/config";
import { createDispatcher, type AnalysisDispatcher } from "../src/infrastructure/queue";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { catalog } from "./fixtures";

const fakeQueueState = vi.hoisted(() => ({
  jobs: new Map<string, any>(),
  failedJobs: [] as any[],
  added: [] as any[],
  workers: [] as any[],
  counters: new Map<string, number>()
}));

vi.mock("bullmq", () => {
  class FakeQueue {
    async getJobs(types: string[]) {
      return types.includes("failed") ? fakeQueueState.failedJobs : [];
    }
    async getJob(id: string) { return fakeQueueState.jobs.get(id); }
    async add(name: string, data: unknown, options: Record<string, unknown>) {
      const job = {
        id: String(options.jobId), data, opts: options, attemptsMade: 0, failedReason: "",
        getState: async () => "waiting",
        remove: async () => { fakeQueueState.jobs.delete(String(options.jobId)); }
      };
      fakeQueueState.added.push({ name, data, options });
      fakeQueueState.jobs.set(job.id, job);
      return job;
    }
    async getJobCounts() { return {}; }
    async getWorkersCount() { return fakeQueueState.workers.length; }
    async close() {}
  }
  class FakeWorker {
    private readonly handlers = new Map<string, (...args: any[]) => void>();
    constructor(_name: string, _processor: unknown, _options: unknown) { fakeQueueState.workers.push(this); }
    on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler); return this; }
    emit(event: string, ...args: any[]) { this.handlers.get(event)?.(...args); }
    async close() { fakeQueueState.workers = fakeQueueState.workers.filter((worker) => worker !== this); }
  }
  class FakeUnrecoverableError extends Error {}
  return { Queue: FakeQueue, Worker: FakeWorker, UnrecoverableError: FakeUnrecoverableError };
});

vi.mock("ioredis", () => ({
  default: class FakeRedis {
    async set() { return "OK"; }
    async eval() { return 1; }
    async incr(key: string) {
      const next = (fakeQueueState.counters.get(key) || 0) + 1;
      fakeQueueState.counters.set(key, next);
      return next;
    }
    async expire() { return 1; }
    async ping() { return "PONG"; }
    async quit() {}
  }
}));

const roots: string[] = [];
const dispatchers: AnalysisDispatcher[] = [];

afterEach(async () => {
  await Promise.all(dispatchers.splice(0).map((dispatcher) => dispatcher.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  fakeQueueState.jobs.clear();
  fakeQueueState.failedJobs.length = 0;
  fakeQueueState.added.length = 0;
  fakeQueueState.workers.length = 0;
  fakeQueueState.counters.clear();
});

async function harness() {
  const root = await mkdtemp(path.join(os.tmpdir(), "planvision-queue-recovery-"));
  roots.push(root);
  const storage = new Storage(path.join(root, "data"));
  await storage.init();
  return {
    root,
    storage,
    repository: new MemoryRepository(catalog),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };
}

function dispatcherConfig(root: string, runEmbeddedWorker: boolean): AppConfig {
  return {
    ...config,
    databaseUrl: "postgres://test:test@localhost/planvision_test",
    redisUrl: "redis://localhost:6379",
    storageRoot: path.join(root, "data"),
    runEmbeddedWorker,
    queueMaxAttempts: 3,
    queueBackoffMs: 100
  };
}

async function waitForFailedAnalysis(repository: MemoryRepository, analysisId: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const analysis = await repository.getAnalysis(analysisId);
    if (analysis?.status === "failed") return analysis;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return repository.getAnalysis(analysisId);
}

describe("reconciliação do dispatcher", () => {
  it("falha análise quando BullMQ encerra job travado acima do limite", async () => {
    const context = await harness();
    const analysisId = randomUUID();
    await context.repository.createAnalysis({ id: analysisId, name: "Travada", originalFilename: "planta.pdf", inputSha256: "sha-stalled", catalogVersion: catalog.version });
    await context.repository.updateProgress(analysisId, { status: "detecting", stage: "Lendo PDF", percent: 30 });
    let state = "active";
    const job = {
      id: `${analysisId}-attempt-0`,
      data: { analysisId, executionAttempt: 0 },
      failedReason: "job stalled more than allowable limit",
      attemptsMade: 1,
      opts: { attempts: 3 },
      getState: async () => state,
      remove: vi.fn()
    };
    fakeQueueState.jobs.set(job.id, job);

    const dispatcher = await createDispatcher(
      context.repository,
      context.storage,
      catalog,
      dispatcherConfig(context.root, true),
      context.logger
    );
    dispatchers.push(dispatcher);
    state = "failed";
    fakeQueueState.workers[0].emit("failed", job, new Error(job.failedReason));

    const failed = await waitForFailedAnalysis(context.repository, analysisId);
    expect(failed).toMatchObject({ status: "failed", errorCode: "ORPHANED_AFTER_RESTART" });
    expect(fakeQueueState.added).toHaveLength(0);
    expect((await context.repository.listAnalysisDossierEvents(analysisId)).some((event) => event.eventType === "analysis_failed")).toBe(true);
  });

  it("reenfileira uma análise em execução sem job ativo durante a varredura", async () => {
    const context = await harness();
    const analysisId = randomUUID();
    await context.repository.createAnalysis({ id: analysisId, name: "Órfã", originalFilename: "planta.pdf", inputSha256: "sha-orphan", catalogVersion: catalog.version });
    await context.repository.updateProgress(analysisId, { status: "inspecting", stage: "Inspecionando", percent: 12 });

    const dispatcher = await createDispatcher(
      context.repository,
      context.storage,
      catalog,
      dispatcherConfig(context.root, false),
      context.logger
    );
    dispatchers.push(dispatcher);

    expect(fakeQueueState.added).toHaveLength(1);
    expect(fakeQueueState.added[0]).toMatchObject({
      name: "inspect",
      data: { analysisId, executionAttempt: 0 },
      options: { jobId: `${analysisId}-attempt-0`, attempts: 3, backoff: { type: "exponential", delay: 100 } }
    });
    expect(await context.storage.readJobText(analysisId, "artifacts/analysis-trace.jsonl")).toContain("analysis_queue_recovered");
  });
});
