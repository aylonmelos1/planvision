import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JevConfig } from "../src/adapters/ai/jev";
import { MuseConfig } from "../src/adapters/ai/muse";
import { Catalog, CatalogItem } from "../src/domain/types";
import { compareTextCandidate, listLibrary } from "../src/interfaces/mcp/jev-comparison";
import { describeImageWithMuse } from "../src/interfaces/mcp/muse-description";
import { candidateComparisonInputSchema, libraryListInputSchema, museImageInputSchema } from "../src/interfaces/mcp/schemas";

const item: CatalogItem = {
  id: "hidrante_simples",
  name: "Hidrante simples",
  category: "Hidrantes",
  unit: "un",
  measurementType: "point",
  aliases: ["hidrante"],
  description: "Abrigo com mangueira.",
  visualDescription: "Caixa retangular com mangueira enrolada.",
  referenceImages: [{ id: "ref-secret", filename: "local.png", mediaType: "image/png", dataBase64: "must-not-leak" }]
};

const catalog: Catalog = { version: "test-v1", source: "test", items: [item] };

const jevSettings: JevConfig = {
  enabled: true,
  apiKey: "test-secret-not-for-output",
  endpoint: "https://typesafe.example.test/v1/systemone",
  model: "jev-latest",
  batchSize: 1,
  autoAcceptMinConfidence: 0.75,
  autoAcceptMinProbability: 0.75,
  timeoutMs: 1_000
};

const museSettings: MuseConfig = {
  enabled: true,
  apiKey: "muse-secret-not-for-output",
  baseUrl: "https://muse.example.test/v1",
  model: "muse-spark-1.3"
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP local do PlanVision", () => {
  it("valida entrada estrita, rejeita caminhos e limita a imagem em memória", () => {
    expect(candidateComparisonInputSchema.safeParse({ candidateKind: "point", candidateFamily: "HID" }).success).toBe(false);
    expect(candidateComparisonInputSchema.safeParse({
      shapeDescription: "círculo vermelho",
      path: "/etc/passwd"
    }).success).toBe(false);
    expect(libraryListInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(museImageInputSchema.safeParse({ imageBase64: "data:image/png;base64,AAAA", mediaType: "image/png" }).success).toBe(false);
    expect(museImageInputSchema.safeParse({ imageBase64: "AAAA", mediaType: "image/png", path: "/tmp/x.png" }).success).toBe(false);
    expect(museImageInputSchema.safeParse({
      imageBase64: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64"),
      mediaType: "image/png"
    }).success).toBe(false);
  });

  it("lista só metadados do catálogo, sem referência binária", () => {
    const result = listLibrary(catalog, libraryListInputSchema.parse({ limit: 10 }));
    const serialized = JSON.stringify(result);
    expect(result.items.map(({ id }) => id)).toEqual([item.id]);
    expect(serialized).not.toContain("must-not-leak");
    expect(serialized).not.toContain("local.png");
  });

  it("compara evidência textual via Jev e sempre exige revisão humana", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const questionId = Object.keys(request.questions)[0];
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: {
          [questionId]: {
            type: "choice",
            choice: item.id,
            confidence: 0.84,
            probabilities: { [item.id]: 0.81, manual_review: 0.19 }
          }
        } })
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const input = candidateComparisonInputSchema.parse({
      candidateKind: "point",
      candidateFamily: "HID",
      shapeDescription: "caixa retangular com mangueira enrolada",
      spatialTextRelations: [{ text: "H1", position: "below", source: "vector" }]
    });
    const result = await compareTextCandidate(catalog, input, jevSettings);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

    expect(result).toMatchObject({
      decision: "suggestion",
      item: { id: item.id },
      score: 0.81,
      confidence: 0.84,
      manual_review: true,
      abstained: false
    });
    expect(JSON.stringify(requestBody)).not.toContain("path");
    expect(JSON.stringify(requestBody)).not.toContain(jevSettings.apiKey);
    expect(JSON.stringify(result)).not.toContain(jevSettings.apiKey);
  });

  it("representa abstinência do Jev sem inventar uma classe", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const questionId = Object.keys(request.questions)[0];
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: {
          [questionId]: {
            type: "choice",
            choice: "manual_review",
            confidence: 0.92,
            probabilities: { [item.id]: 0.31, manual_review: 0.69 }
          }
        } })
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await compareTextCandidate(catalog, candidateComparisonInputSchema.parse({
      shapeDescription: "contorno fragmentado sem forma identificável"
    }), jevSettings);

    expect(result).toMatchObject({ decision: "abstain", item: null, modelChoice: "manual_review", score: null, confidence: 0.92, manual_review: true, abstained: true });
  });

  it("descreve imagem em memória pelo Muse e mantém a confiança como observação visual", async () => {
    const imageBase64 = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from("tiny-image-bytes-for-test")
    ]).toString("base64");
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }> };
      expect(request.messages[0].content[1].image_url?.url).toContain(imageBase64);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({
          visualProfile: {
            schemaVersion: "planvision.visual-description.v1",
            globalForm: { silhouette: "círculo", composition: ["traço central"] },
            appearance: { colors: ["vermelho"], fillAndTexture: [], lineStyle: "contorno" },
            specificFeatures: [],
            notObserved: ["detalhe interno"],
            observationConfidence: { globalForm: 0.8, appearance: 0.7, specificFeatures: 0.2 }
          }
        }) } }] })
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const parsedInput = museImageInputSchema.parse({ imageBase64, mediaType: "image/png" });
    const result = await describeImageWithMuse(museSettings, parsedInput);

    expect(result.source).toBe("muse_generated");
    expect(result.observationConfidence?.globalForm).toBe(0.8);
    expect(JSON.stringify(result)).not.toContain(museSettings.apiKey);
  });

  it("serve MCP por stdio e responde a initialize, tools/list e tools/call", async () => {
    const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const entry = path.resolve(process.cwd(), "src/runtime/mcp-server.ts");
    const child = spawn(process.execPath, [tsxCli, entry], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: "", JEV_ENABLED: "false", MUSE_ENABLED: "false" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const output: Record<string, unknown>[] = [];
    const errors: string[] = [];
    let outputBuffer = "";
    let responseReady: (() => void) | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      outputBuffer += chunk;
      const lines = outputBuffer.split("\n");
      outputBuffer = lines.pop() || "";
      for (const line of lines) if (line.trim()) output.push(JSON.parse(line) as Record<string, unknown>);
      if (output.length >= 3) responseReady?.();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => errors.push(chunk));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mcp-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "planvision_list_library", arguments: { limit: 1 } } }
    ];
    const responsesArrived = new Promise<void>((resolve) => { responseReady = resolve; });
    child.stdin.write(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);
    await responsesArrived;
    child.stdin.end();
    const exit = await closed;
    clearTimeout(timeout);

    expect(exit).toMatchObject({ code: 0, signal: null });
    expect(errors.join("")).not.toContain("TYPESAFE_API_KEY");
    expect(output.map((response) => response.id)).toEqual([1, 2, 3]);
    const toolList = output[1].result as { tools: Array<{ name: string }> };
    expect(toolList.tools.map(({ name }) => name)).toContain("planvision_compare_candidate");
    const toolCall = output[2].result as { structuredContent: { items: LibraryItemSummary[] } };
    expect(toolCall.structuredContent.items).toHaveLength(1);
  }, 20_000);

  it("responde ao lifecycle MCP moderno atual por server/discover", async () => {
    const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const entry = path.resolve(process.cwd(), "src/runtime/mcp-server.ts");
    const child = spawn(process.execPath, [tsxCli, entry], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: "", JEV_ENABLED: "false", MUSE_ENABLED: "false" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const output: Record<string, unknown>[] = [];
    let outputBuffer = "";
    let responseReady: (() => void) | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      outputBuffer += chunk;
      const lines = outputBuffer.split("\n");
      outputBuffer = lines.pop() || "";
      for (const line of lines) if (line.trim()) output.push(JSON.parse(line) as Record<string, unknown>);
      if (output.length >= 3) responseReady?.();
    });
    const errors: string[] = [];
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => errors.push(chunk));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "mcp-test-modern", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {}
    };
    const requests = [
      { jsonrpc: "2.0", id: "discover", method: "server/discover", params: { _meta: meta } },
      { jsonrpc: "2.0", id: "tools", method: "tools/list", params: { _meta: meta } },
      { jsonrpc: "2.0", id: "library", method: "tools/call", params: { name: "planvision_list_library", arguments: { limit: 1 }, _meta: meta } }
    ];
    const responsesArrived = new Promise<void>((resolve) => { responseReady = resolve; });
    child.stdin.write(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);
    await responsesArrived;
    child.stdin.end();
    const exit = await closed;
    clearTimeout(timeout);

    expect(exit).toMatchObject({ code: 0, signal: null });
    expect(errors.join("")).not.toContain("TYPESAFE_API_KEY");
    expect(output.map((response) => response.id)).toEqual(["discover", "tools", "library"]);
    const discovery = output[0].result as { supportedVersions: string[]; capabilities: { tools?: object } };
    expect(discovery.supportedVersions).toContain("2026-07-28");
    expect(discovery.capabilities.tools).toBeDefined();
    const modernToolCall = output[2].result as { structuredContent: { items: unknown[] } };
    expect(modernToolCall.structuredContent.items).toHaveLength(1);
  }, 20_000);
});

type LibraryItemSummary = { id: string };
