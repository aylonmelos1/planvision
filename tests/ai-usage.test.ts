import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { JevSystemOneProvider } from "../src/adapters/ai/jev";
import { GeminiFlashProvider, MuseSparkProvider } from "../src/adapters/ai/muse";
import type { AnalysisAiUsageInput, AnalysisRepository, CatalogItem, PipelinePage } from "../src/domain/types";
import { makeAiUsageInput, summarizeAiUsage } from "../src/infrastructure/ai-usage";
import { runWithObservabilityContext } from "../src/infrastructure/observability-context";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

const item: CatalogItem = {
  id: "hidrante", name: "Hidrante", category: "Hidrantes", unit: "un", measurementType: "point", aliases: []
};

function fakeRepository(rows: AnalysisAiUsageInput[]) {
  return {
    recordAnalysisAiUsage: async (_analysisId: string, usage: AnalysisAiUsageInput) => { rows.push(usage); }
  } as unknown as AnalysisRepository;
}

afterEach(() => vi.unstubAllGlobals());

describe("uso de IA", () => {
  it("persiste uso e custo retornados pelo Jev", async () => {
    const rows: AnalysisAiUsageInput[] = [];
    const repository = fakeRepository(rows);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      model: "jev-2026-10",
      answers: { candidate_p001_c001: { type: "choice", choice: item.id, confidence: 0.99, probabilities: { [item.id]: 0.99 } } },
      usage: { input_tokens: 14, output_tokens: 8 }
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const page: PipelinePage = {
      pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [],
      visionTiles: [{ id: "p001-c001", path: "/tmp/candidate.png", x: 0.2, y: 0.2, width: 0.05, height: 0.05, candidateKind: "point" }]
    };
    try {
      await runWithObservabilityContext({
        analysisId: "analysis-jev", executionAttempt: 1, repository, aiUsagePricing: JSON.stringify({ "jev:jev-2026-10": { inputUsdPerMillion: 0.4, outputUsdPerMillion: 1.2 } })
      }, () => new JevSystemOneProvider({
        enabled: true, apiKey: "test-key", endpoint: "https://provider.example.test", model: "jev-latest", batchSize: 4,
        autoAcceptMinConfidence: 0.75, autoAcceptMinProbability: 0.75, timeoutMs: 1_000
      }).detect(page, [item]));

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "jev", model: "jev-2026-10", inputTokens: 14, outputTokens: 8,
        success: true, fromCache: false, costStatus: "estimated"
      });
      expect(rows[0].estimatedCostUsd).toBeCloseTo(0.0000152, 12);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("conta chamadas Muse/Gemini, lê usage e marca cache como custo zero", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-ai-usage-muse-"));
    const imagePath = path.join(root, "page.png");
    await writeFile(imagePath, Buffer.from("fake-image-data"));
    const rows: AnalysisAiUsageInput[] = [];
    const repository = fakeRepository(rows);
    const layout = {
      pageType: "mixed", confidence: 0.96,
      regions: [{ kind: "building_plan", bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, confidence: 0.95, reason: "Ambientes e paredes." }]
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(layout) } }],
      usage: { prompt_tokens: 40, completion_tokens: 10 }
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", fetchMock);
    const provider = new MuseSparkProvider({
      enabled: true, baseUrl: "https://provider.example.test/v1", apiKey: "test-key", model: "muse-test", cacheDir: root
    });
    const page: PipelinePage = {
      pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "unknown", name: "P1", text: "", excludedRegions: [], layoutPreviewPath: imagePath
    };
    try {
      await runWithObservabilityContext({
        analysisId: "analysis-muse", executionAttempt: 1, repository, aiUsagePricing: JSON.stringify({ "muse:muse-test": { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } })
      }, async () => {
        await provider.analyzePageLayout(page);
        await provider.analyzePageLayout(page);
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ provider: "muse", model: "muse-test", inputTokens: 40, outputTokens: 10, costStatus: "estimated", estimatedCostUsd: 0.00003, fromCache: false });
      expect(rows[1]).toMatchObject({ provider: "muse", model: "muse-test", inputTokens: 0, outputTokens: 0, costStatus: "cache_zero", estimatedCostUsd: 0, fromCache: true });
    } finally {
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("persiste os tokens informados pelo Gemini", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-ai-usage-gemini-"));
    const imagePath = path.join(root, "page.png");
    await writeFile(imagePath, Buffer.from("fake-image-data"));
    const rows: AnalysisAiUsageInput[] = [];
    const repository = fakeRepository(rows);
    const layout = {
      pageType: "plan", confidence: 0.95,
      regions: [{ kind: "building_plan", bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, confidence: 0.94, reason: "Ambientes e paredes." }]
    };
    const provider = new GeminiFlashProvider({ enabled: true, apiKey: "test-key", model: "gemini-test", cacheDir: root });
    const generateContent = vi.fn(async () => ({
      text: JSON.stringify(layout), usageMetadata: {
        promptTokenCount: 24, toolUsePromptTokenCount: 2,
        candidatesTokenCount: 9, thoughtsTokenCount: 4
      }
    }));
    (provider as unknown as { geminiClient: { models: { generateContent: typeof generateContent } } }).geminiClient = {
      models: { generateContent }
    };
    const page: PipelinePage = {
      pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "unknown", name: "P1", text: "", excludedRegions: [], layoutPreviewPath: imagePath
    };
    try {
      await runWithObservabilityContext({ analysisId: "analysis-gemini", repository }, () => provider.analyzePageLayout(page));
      expect(generateContent).toHaveBeenCalledOnce();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: "gemini", model: "gemini-test", inputTokens: 26, outputTokens: 13, success: true, fromCache: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marca tokens indisponíveis como desconhecidos e não inventa custo", () => {
    expect(makeAiUsageInput({ provider: "gemini", model: "gemini-test", latencyMs: 50, success: true })).toMatchObject({
      inputTokens: null, outputTokens: null, estimatedCostUsd: null, costStatus: "not_configured"
    });
  });

  it("mantém registros e totais equivalentes no repositório em memória", async () => {
    const repository = new MemoryRepository(catalog);
    const analysisId = "efbf8a9d-0788-4662-8482-d15e2f941392";
    await repository.createAnalysis({ id: analysisId, name: "Métrica", originalFilename: "planta.pdf", inputSha256: "sha", catalogVersion: catalog.version });
    await repository.recordAnalysisAiUsage(analysisId, {
      provider: "gemini", model: "gemini-test", inputTokens: 18, outputTokens: 7,
      latencyMs: 1_200, success: true, fromCache: false, estimatedCostUsd: null, costStatus: "not_configured"
    });
    await repository.recordAnalysisAiUsage(analysisId, {
      provider: "gemini", model: "gemini-test", inputTokens: 0, outputTokens: 0,
      latencyMs: 0, success: true, fromCache: true, estimatedCostUsd: 0, costStatus: "cache_zero"
    });
    const usage = await repository.listAnalysisAiUsage(analysisId);
    expect(summarizeAiUsage(usage)).toMatchObject({
      calls: 2, successes: 2, cacheHits: 1, inputTokens: 18, outputTokens: 7, latencyMs: 1_200,
      estimatedCostUsd: null, costStatus: "not_configured"
    });
    expect(await repository.listAnalysisAiUsageBetween("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).toHaveLength(2);

    await repository.failAnalysis(analysisId, "TEST_FAILURE", "Fim da análise de teste", 0);
    await repository.deleteAnalysis(analysisId);
    expect(await repository.listAnalysisAiUsageBetween("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).toHaveLength(0);
  });

  it("agrega o resumo por período no repositório em memória", async () => {
    const repository = new MemoryRepository(catalog);
    const firstId = "0f889976-276a-4272-841b-207c57f15037";
    const secondId = "af56af31-f004-4e5c-9a88-58459e179e5e";
    for (const [id, name] of [[firstId, "Primeira"], [secondId, "Segunda"]]) {
      await repository.createAnalysis({ id, name, originalFilename: "planta.pdf", inputSha256: id, catalogVersion: catalog.version });
    }
    const successful = {
      provider: "jev", model: "jev-test", inputTokens: 10, outputTokens: 5,
      latencyMs: 100, success: true, fromCache: false, estimatedCostUsd: 0.00001, costStatus: "estimated" as const
    };
    await repository.recordAnalysisAiUsage(firstId, successful);
    await repository.recordAnalysisAiUsage(firstId, { ...successful, inputTokens: 8, outputTokens: 2, latencyMs: 200, estimatedCostUsd: 0.00002 });
    await repository.recordAnalysisAiUsage(secondId, {
      provider: "jev", model: "jev-test", inputTokens: null, outputTokens: null,
      latencyMs: 300, success: false, fromCache: false, estimatedCostUsd: null, costStatus: "tokens_unknown"
    });
    const summary = await repository.summarizeAnalysisAiUsageBetween(
      new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString()
    );
    expect(summary.analyses).toBe(2);
    expect(summary.groups).toHaveLength(2);
    const successfulGroup = summary.groups.find((group) => group.status === "success");
    expect(successfulGroup).toMatchObject({
      provider: "jev", model: "jev-test", calls: 2, analyses: 1,
      inputTokens: 18, outputTokens: 7, latencyMs: 300
    });
    expect(successfulGroup?.estimatedCostUsd).toBeCloseTo(0.00003, 10);
    expect(summary.groups).toContainEqual(expect.objectContaining({
      status: "failure", calls: 1, analyses: 1, inputTokens: null, outputTokens: null,
      unknownTokenCalls: 1, estimatedCostUsd: null
    }));
  });

  it("agrega o resumo por período em SQL por provedor, modelo e status", async () => {
    const query = vi.fn(async (sql: string) => {
      void sql;
      return { rows: [{
        period_analyses: 2, provider: "jev", model: "jev-test", success: true, from_cache: false,
        cost_status: "estimated", calls: 3, group_analyses: 2, input_tokens: "18", output_tokens: "7",
        unknown_token_calls: 0, latency_ms: "300", estimated_cost_usd: "0.00003"
      }] };
    });
    const repository = new PostgresRepository({ query } as unknown as Pool, catalog);
    const summary = await repository.summarizeAnalysisAiUsageBetween("2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z");
    expect(query).toHaveBeenCalledOnce();
    expect(String(query.mock.calls[0][0])).toContain("GROUP BY provider,model,success,from_cache,cost_status");
    expect(summary).toEqual({ analyses: 2, groups: [{
      provider: "jev", model: "jev-test", status: "success", fromCache: false, costStatus: "estimated",
      calls: 3, analyses: 2, inputTokens: 18, outputTokens: 7, unknownTokenCalls: 0, latencyMs: 300, estimatedCostUsd: 0.00003
    }] });
  });
});
