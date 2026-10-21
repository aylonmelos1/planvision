import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import multer from "multer";
import { cleanupStorageRetention, resolveSafeRetentionDirectory } from "../src/application/analysis/storage-retention";
import { UploadAdmission } from "../src/application/analysis/upload-admission";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { createApp } from "../src/interfaces/http/server";
import { catalog, output } from "./fixtures";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function startUploadServer(options: {
  storage: Storage;
  repository?: MemoryRepository;
  maxUploadBytes?: number;
  maxConcurrentUploadsPerUser?: number;
  maxActiveAnalysesPerUser?: number;
}) {
  const repository = options.repository || new MemoryRepository(catalog);
  const app = createApp({
    repo: repository,
    storage: options.storage,
    catalog,
    enqueue: async () => undefined,
    maxUploadBytes: options.maxUploadBytes,
    maxConcurrentUploadsPerUser: options.maxConcurrentUploadsPerUser,
    maxActiveAnalysesPerUser: options.maxActiveAnalysesPerUser,
    logger
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  return { server, repository, base: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: ReturnType<ReturnType<typeof createApp>["listen"]>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function postPdf(base: string, contents: string, filename = "planta.pdf"): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([contents], { type: "application/pdf" }), filename);
  return fetch(`${base}/api/v1/analyses`, { method: "POST", body: form });
}

function startPartialUpload(url: URL): { abort: () => void; response: Promise<number> } {
  const boundary = `----planvision-${randomUUID()}`;
  const client = request(url, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` }
  });
  client.on("error", () => undefined);
  const response = new Promise<number>((resolve) => {
    client.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode || 0));
    });
    client.on("close", () => resolve(0));
  });
  client.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="lento.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\nparte`);
  return { abort: () => client.destroy(), response };
}

async function waitForEmptyDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await readdir(directory)).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await readdir(directory)).toEqual([]);
}

describe("admissão de uploads", () => {
  it("limita uploads simultâneos e libera as reservas após sucesso, erro e cancelamento", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-upload-admission-"));
    const storage = new Storage(root);
    await storage.init();
    const { server, base } = await startUploadServer({ storage, maxConcurrentUploadsPerUser: 1, maxActiveAnalysesPerUser: 5 });
    try {
      const partial = startPartialUpload(new URL(`${base}/api/v1/analyses`));
      for (let attempt = 0; attempt < 50 && (await readdir(storage.uploadTempDirectory())).length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const rejectedConcurrent = await postPdf(base, "%PDF-1.4\n");
      expect(rejectedConcurrent.status).toBe(429);
      expect(await rejectedConcurrent.json()).toMatchObject({ error: { code: "UPLOAD_CONCURRENCY_LIMIT", message: expect.stringContaining("uploads em andamento") } });

      partial.abort();
      await partial.response;
      await waitForEmptyDirectory(storage.uploadTempDirectory());

      const afterCancel = await postPdf(base, "%PDF-1.4\n");
      expect(afterCancel.status).toBe(202);
      const created = await afterCancel.json() as { analysis: { id: string } };
      expect(await storage.exists(path.join(storage.jobDir(created.analysis.id), "original.pdf"))).toBe(true);
      await waitForEmptyDirectory(storage.uploadTempDirectory());

      const invalid = await postPdf(base, "não é PDF");
      expect(invalid.status).toBe(400);
      await waitForEmptyDirectory(storage.uploadTempDirectory());
      const afterError = await postPdf(base, "%PDF-1.4\n");
      expect(afterError.status).toBe(202);
      await waitForEmptyDirectory(storage.uploadTempDirectory());
    } finally {
      await closeServer(server);
    }
  });

  it("rejeita arquivo acima do limite e conteúdo que não seja PDF sem deixar temporários", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-upload-size-"));
    const storage = new Storage(root);
    await storage.init();
    const { server, base } = await startUploadServer({ storage, maxUploadBytes: 16, maxConcurrentUploadsPerUser: 1 });
    try {
      const invalid = await postPdf(base, "conteúdo inválido");
      expect(invalid.status).toBe(400);
      await waitForEmptyDirectory(storage.uploadTempDirectory());

      const tooLarge = await postPdf(base, `%PDF-1.4\n${"x".repeat(40)}`);
      expect(tooLarge.status).toBe(400);
      await expect(tooLarge.json()).resolves.toMatchObject({ error: { code: "LIMIT_FILE_SIZE" } });
      await waitForEmptyDirectory(storage.uploadTempDirectory());
      const afterRejectedSize = await postPdf(base, "%PDF-1.4\n");
      expect(afterRejectedSize.status).toBe(202);
      await waitForEmptyDirectory(storage.uploadTempDirectory());
    } finally {
      await closeServer(server);
    }
  });

  it("libera reserva e temporário quando Multer lança sincronamente", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-upload-sync-error-"));
    const storage = new Storage(root);
    await storage.init();
    const { server, base } = await startUploadServer({ storage, maxConcurrentUploadsPerUser: 1 });
    const diskStorageSpy = vi.spyOn(multer, "diskStorage").mockImplementationOnce(() => {
      throw new Error("Falha síncrona simulada ao criar armazenamento Multer");
    });
    try {
      const failed = await postPdf(base, "%PDF-1.4\n");
      expect(failed.status).toBe(500);
      await waitForEmptyDirectory(storage.uploadTempDirectory());

      const nextUpload = await postPdf(base, "%PDF-1.4\n");
      expect(nextUpload.status).toBe(202);
      await waitForEmptyDirectory(storage.uploadTempDirectory());
    } finally {
      diskStorageSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("rejeita novos uploads quando o limite de análises abertas é atingido", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-active-analysis-limit-"));
    const storage = new Storage(root);
    await storage.init();
    const repository = new MemoryRepository(catalog);
    const activeIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const id = randomUUID();
      activeIds.push(id);
      await repository.createAnalysis({ id, name: `Aberta ${index}`, originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    }
    const { server, base } = await startUploadServer({ storage, repository, maxConcurrentUploadsPerUser: 1, maxActiveAnalysesPerUser: 5 });
    try {
      const response = await postPdf(base, "%PDF-1.4\n");
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "ACTIVE_ANALYSIS_LIMIT", message: expect.stringContaining("análises abertas") } });
      await waitForEmptyDirectory(storage.uploadTempDirectory());
      await repository.failAnalysis(activeIds[0], "TEST_FAILURE", "Análise encerrada");
      const afterLimitClears = await postPdf(base, "%PDF-1.4\n");
      expect(afterLimitClears.status).toBe(202);
    } finally {
      await closeServer(server);
    }
  });
});

describe("retenção de arquivos", () => {
  it("remove temporários e cache vencidos e mantém relatório, PDF e revisão de análise existente", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-storage-retention-"));
    const storage = new Storage(path.join(root, "storage"));
    await storage.init();
    const cache = path.join(root, "cache");
    const oldTemp = path.join(storage.uploadTempDirectory(), "old.upload");
    const freshTemp = path.join(storage.uploadTempDirectory(), "fresh.upload");
    const oldCache = path.join(cache, "nested", "old.json");
    const freshCache = path.join(cache, "fresh.json");
    await mkdir(path.dirname(oldCache), { recursive: true });
    await writeFile(oldTemp, "old upload");
    await writeFile(freshTemp, "active upload");
    await writeFile(oldCache, "expired cache");
    await writeFile(freshCache, "fresh cache");
    const now = Date.now();
    await utimes(oldTemp, new Date(now - 2 * 60 * 60 * 1_000), new Date(now - 2 * 60 * 60 * 1_000));
    await utimes(freshTemp, new Date(now), new Date(now));
    await utimes(oldCache, new Date(now - 31 * 24 * 60 * 60 * 1_000), new Date(now - 31 * 24 * 60 * 60 * 1_000));

    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Relatório preservado", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, output);
    await storage.saveUpload(analysisId, "planta.pdf", Buffer.from("%PDF-1.4\n"));

    const summary = await cleanupStorageRetention({
      storage,
      cacheDirectories: [cache],
      cacheTtlDays: 30,
      repo: repository,
      logger,
      now: () => now
    });
    expect((await resolveSafeRetentionDirectory(storage.uploadTempDirectory(), "upload_temp", storage)).directory).toBe(storage.uploadTempDirectory());
    expect((await resolveSafeRetentionDirectory(cache, "cache", storage)).directory).toBe(cache);
    expect(summary).toMatchObject({ temporaryFiles: 1, cacheFiles: 1, analyses: 0 });
    expect(await storage.exists(oldTemp)).toBe(false);
    expect(await storage.exists(freshTemp)).toBe(true);
    expect(await storage.exists(oldCache)).toBe(false);
    expect(await storage.exists(freshCache)).toBe(true);
    expect(await storage.exists(path.join(storage.jobDir(analysisId), "original.pdf"))).toBe(true);
    expect(await repository.listAnalysisDossierEvents(analysisId)).not.toHaveLength(0);

    const { server, base } = await startUploadServer({ storage, repository });
    try {
      const findings = await fetch(`${base}/api/v1/analyses/${analysisId}/findings`);
      expect(findings.status).toBe(200);
      expect(await findings.json()).toMatchObject({ findings: expect.arrayContaining([expect.objectContaining({ itemId: "hidrante_simples" })]) });
      const finding = (await repository.listFindings(analysisId))[0];
      await repository.updateFinding(analysisId, finding.id, { action: "accept" });
      const approval = await fetch(`${base}/api/v1/analyses/${analysisId}/approve`, { method: "POST" });
      expect(approval.status).toBe(200);
      const reportResponse = await fetch(`${base}/api/v1/analyses/${analysisId}/artifacts/csv`);
      expect(reportResponse.status).toBe(200);
      expect(await reportResponse.text()).toContain("hidrante_simples");
    } finally {
      await closeServer(server);
    }
  });

  it("só exclui análises antigas quando ANALYSIS_RETENTION_DAYS está definido", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-analysis-retention-"));
    const storage = new Storage(path.join(root, "storage"));
    await storage.init();
    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Retida explicitamente", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.failAnalysis(analysisId, "TEST_FAILURE", "Análise de teste encerrada");
    const processingId = randomUUID();
    await repository.createAnalysis({ id: processingId, name: "Em processamento", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await storage.saveUpload(analysisId, "planta.pdf", Buffer.from("%PDF-1.4\n"));
    const now = Date.now() + 2 * 24 * 60 * 60 * 1_000;
    const loggerForRetention = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await cleanupStorageRetention({ storage, cacheDirectories: [], cacheTtlDays: 30, repo: repository, logger: loggerForRetention, now: () => now });
    expect(await repository.getAnalysis(analysisId)).toBeDefined();

    const summary = await cleanupStorageRetention({
      storage, cacheDirectories: [], cacheTtlDays: 30, analysisRetentionDays: 1, repo: repository, logger: loggerForRetention, now: () => now
    });
    expect(summary.analyses).toBe(1);
    expect(await repository.getAnalysis(analysisId)).toBeUndefined();
    expect(await repository.getAnalysis(processingId)).toBeDefined();
    expect(await storage.exists(storage.jobDir(analysisId))).toBe(false);
  });

  it.each(["raiz do sistema", "ponto", "pasta pessoal", "STORAGE_ROOT", "ancestral de STORAGE_ROOT/jobs", "STORAGE_ROOT/jobs", "profundidade insuficiente"])(
    "recusa cache em %s",
    async (caseName) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "planvision-retention-safety-"));
      const storage = new Storage(path.join(root, "storage"));
      await storage.init();
      const nestedJob = path.join(storage.rootDirectory(), "jobs", "analysis");
      await mkdir(nestedJob, { recursive: true });
      const candidates: Record<string, string> = {
        "raiz do sistema": path.parse(root).root,
        ponto: ".",
        "pasta pessoal": os.homedir(),
        "STORAGE_ROOT": storage.rootDirectory(),
        "ancestral de STORAGE_ROOT/jobs": path.dirname(storage.rootDirectory()),
        "STORAGE_ROOT/jobs": path.join(storage.rootDirectory(), "jobs"),
        "profundidade insuficiente": path.parse(root).root === "/" ? "/tmp" : path.parse(root).root
      };

      const result = await resolveSafeRetentionDirectory(candidates[caseName], "cache", storage);
      expect(result.directory).toBeUndefined();
      expect(result.reason).toBeTruthy();
    }
  );

  it("não remove PDFs em STORAGE_ROOT/jobs quando cache aponta para storage ou seu ancestral", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-retention-protected-jobs-"));
    const storage = new Storage(path.join(root, "storage"));
    await storage.init();
    const originalPdf = path.join(storage.rootDirectory(), "jobs", "analysis", "original.pdf");
    await mkdir(path.dirname(originalPdf), { recursive: true });
    await writeFile(originalPdf, "%PDF-1.4\noriginal");
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000);
    await utimes(originalPdf, old, old);

    const loggerForProtectedCache = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await cleanupStorageRetention({
      storage,
      cacheDirectories: [storage.rootDirectory(), path.dirname(storage.rootDirectory()), path.join(storage.rootDirectory(), "jobs")],
      cacheTtlDays: 30,
      logger: loggerForProtectedCache
    });

    expect(result.cacheFiles).toBe(0);
    expect(await storage.exists(originalPdf)).toBe(true);
    expect(loggerForProtectedCache.warn).toHaveBeenCalledWith(
      "storage_retention_directory_rejected",
      expect.objectContaining({ kind: "cache", reason: expect.any(String) })
    );
  });

  it("recusa temporários quando STORAGE_ROOT é amplo e quando o caminho temporário é redirecionado", async () => {
    for (const unsafeRoot of [path.parse(process.cwd()).root, os.homedir(), process.cwd(), path.parse(process.cwd()).root === "/" ? "/tmp" : path.parse(process.cwd()).root]) {
      const unsafeStorage = new Storage(unsafeRoot);
      const result = await resolveSafeRetentionDirectory(unsafeStorage.uploadTempDirectory(), "upload_temp", unsafeStorage);
      expect(result.directory).toBeUndefined();
      expect(result.reason).toBeTruthy();
    }

    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-retention-temp-symlink-"));
    const storage = new Storage(path.join(root, "storage"));
    await storage.init();
    const outsideTemp = path.join(root, "outside");
    const target = path.join(outsideTemp, "stale.upload");
    await mkdir(outsideTemp);
    await writeFile(target, "not an upload temp");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await utimes(target, old, old);
    await rm(storage.uploadTempDirectory(), { recursive: true, force: true });
    await symlink(outsideTemp, storage.uploadTempDirectory());

    const loggerForSymlink = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await cleanupStorageRetention({ storage, cacheDirectories: [], cacheTtlDays: 30, logger: loggerForSymlink });
    expect(result.temporaryFiles).toBe(0);
    expect(await storage.exists(target)).toBe(true);
    expect(loggerForSymlink.warn).toHaveBeenCalledWith("storage_retention_directory_rejected", expect.objectContaining({ kind: "upload_temp" }));
  });
});

describe("UploadAdmission", () => {
  it("serializa reservas por usuário e libera os dois limites de forma idempotente", async () => {
    const admission = new UploadAdmission();
    const countActive = vi.fn(async () => 0);
    const results = await Promise.allSettled([
      admission.reserve("user-1", { concurrentUploads: 2, activeAnalyses: 1 }, countActive),
      admission.reserve("user-1", { concurrentUploads: 2, activeAnalyses: 1 }, countActive)
    ]);
    const admitted = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<UploadAdmission["reserve"]>>> => result.status === "fulfilled");
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: "ACTIVE_ANALYSIS_LIMIT", status: 429 });
    admitted[0].value.release();
    admitted[0].value.release();
    const afterRelease = await admission.reserve("user-1", { concurrentUploads: 1, activeAnalyses: 1 }, countActive);
    afterRelease.release();

    const createdAnalysisLease = await admission.reserve("user-2", { concurrentUploads: 1, activeAnalyses: 2 }, countActive);
    createdAnalysisLease.releaseUpload();
    createdAnalysisLease.releaseActiveAnalysis();
    const whileWorkerRuns = await admission.reserve("user-2", { concurrentUploads: 1, activeAnalyses: 2 }, async () => 1);
    whileWorkerRuns.release();
  });
});
