import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AnalysisTraceLogger } from "../src/infrastructure/logger";
import { Storage } from "../src/infrastructure/storage";

describe("trilha operacional", () => {
  it("mantém eventos úteis sem guardar prompt ou segredo", () => {
    const trace = new AnalysisTraceLogger({ info: () => undefined, warn: () => undefined, error: () => undefined }, "analysis-1");
    trace.info("muse_batch_completed", { page: 1, candidates: 4, prompt: "texto confidencial", apiKey: "secret" });
    const output = trace.toJsonl();
    expect(output).toContain("muse_batch_completed");
    expect(output).toContain('"candidates":4');
    expect(output).not.toContain("texto confidencial");
    expect(output).not.toContain("secret");
  });

  it("anexa somente os eventos novos quando a análise ainda está rodando", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-trace-"));
    const storage = new Storage(root);
    await storage.init();
    const analysisId = randomUUID();
    const trace = new AnalysisTraceLogger({ info: () => undefined, warn: () => undefined, error: () => undefined }, analysisId);
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    trace.info("muse_batch_started", { page: 1, batch: 1 });
    await trace.flush(analysisId, storage, logger);
    trace.info("muse_batch_heartbeat", { page: 1, elapsedMs: 15000 });
    await trace.flush(analysisId, storage, logger);
    const lines = (await storage.readJobText(analysisId, "artifacts/analysis-trace.jsonl")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("muse_batch_started");
    expect(lines[1]).toContain("muse_batch_heartbeat");
  });
});
