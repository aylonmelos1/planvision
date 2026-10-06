import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { retryPendingAnalysisStorageCleanup, cleanupDeletedAnalysisStorage } from "../src/application/analysis/analysis-storage-cleanup";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { catalog, output } from "./fixtures";

describe("limpeza recuperável dos arquivos de análises excluídas", () => {
  it("mantém a tarefa pendente quando o disco falha e a conclui na tentativa seguinte", async () => {
    const analysisId = randomUUID();
    const repository = new MemoryRepository(catalog);
    const storage = new Storage(await mkdtemp(path.join(os.tmpdir(), "planvision-storage-cleanup-")));
    await storage.init();
    await repository.createAnalysis({ id: analysisId, name: "Teste", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, output);
    await storage.saveUpload(analysisId, "planta.pdf", Buffer.from("%PDF-1.4"));
    await repository.deleteAnalysis(analysisId);

    const deleteDirectory = vi.spyOn(storage, "deleteJobDir").mockRejectedValueOnce(new Error("disk unavailable"));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(await cleanupDeletedAnalysisStorage(analysisId, { repo: repository, storage, logger })).toBe(false);
    expect(await repository.listPendingAnalysisStorageCleanup()).toEqual([analysisId]);
    expect(await storage.exists(path.join(storage.jobDir(analysisId), "original.pdf"))).toBe(true);

    await retryPendingAnalysisStorageCleanup({ repo: repository, storage, logger });
    expect(await repository.listPendingAnalysisStorageCleanup()).toEqual([]);
    expect(await storage.exists(storage.jobDir(analysisId))).toBe(false);
    expect(deleteDirectory).toHaveBeenCalledTimes(2);
  });

  it("não agenda limpeza se uma análise ainda estiver em processamento", async () => {
    const analysisId = randomUUID();
    const repository = new MemoryRepository(catalog);
    await repository.createAnalysis({ id: analysisId, name: "Em andamento", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });

    await expect(repository.deleteAnalysis(analysisId)).rejects.toMatchObject({ code: "ANALYSIS_IN_PROGRESS" });
    expect(await repository.listPendingAnalysisStorageCleanup()).toEqual([]);
  });
});
