import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MuseSparkProvider } from "../src/muse";

describe("adaptador Muse Spark", () => {
  it("envia a prévia e aceita somente candidatos do escopo ativo", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png"); await writeFile(previewPath, Buffer.from("test-image"));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ findings: [
        { itemId: "hidrante_simples", bbox: { x: .1, y: .2, width: .03, height: .04 }, confidence: "media", reason: "símbolo" },
        { itemId: "item-fora-do-escopo", bbox: { x: .1, y: .2, width: .03, height: .04 }, confidence: "alta" }
      ] }) } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      const results = await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1-3" }).detect({ pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }]);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ itemId: "hidrante_simples", source: "muse", confidence: "media", pageNumber: 1 });
      expect(fetchMock).toHaveBeenCalledWith("https://example.test/v1/chat/completions", expect.objectContaining({ method: "POST" }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("explica falhas de conexão sem expor a credencial", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png"); await writeFile(previewPath, Buffer.from("test-image"));
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new Error("fetch failed"), {
      cause: { code: "ENOTFOUND", hostname: "api.dev.meta.ai" }
    }));
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      await expect(new MuseSparkProvider({ enabled: true, baseUrl: "https://api.dev.meta.ai/v1", apiKey: "secret", model: "muse-spark-1.3" }).detect({ pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }])).rejects.toThrow("Muse não pôde ser alcançado (ENOTFOUND / api.dev.meta.ai)");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("converte coordenadas de um recorte ampliado para a prancha inteira", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const tilePath = path.join(root, "tile.png");
    await writeFile(previewPath, Buffer.from("preview"));
    await writeFile(tilePath, Buffer.from("tile"));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ findings: [
        { itemId: "hidrante_simples", bbox: { x: .5, y: .5, width: .1, height: .1 }, confidence: "media", reason: "símbolo visível" }
      ] }) } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      const results = await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1.3" }).detect({
        pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath,
        visionTiles: [{ id: "p001-r1c1", path: tilePath, x: .25, y: .25, width: .5, height: .5 }]
      }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }]);
      expect(results[0]).toMatchObject({ bbox: { x: .5, y: .5, width: .05, height: .05 }, evidence: { tileId: "p001-r1c1" } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("mantém a posição calculada pelo candidato mesmo se o modelo retornar um bbox ruim", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const tilePath = path.join(root, "candidate.png");
    const detailPath = path.join(root, "candidate-detail.png");
    await writeFile(previewPath, Buffer.from("preview"));
    await writeFile(tilePath, Buffer.from("candidate"));
    await writeFile(detailPath, Buffer.from("candidate-detail"));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ findings: [
        { candidateId: "p001-c001", itemId: "hidrante_simples", bbox: { x: .01, y: .01, width: .8, height: .8 }, confidence: "alta", reason: "forma compatível" }
      ] }) } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      const results = await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1-3" }).detect({
        pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath,
        visionTiles: [{
          id: "p001-c001", path: tilePath, x: .2, y: .3, width: .03, height: .03,
          candidateBbox: { x: .42, y: .51, width: .006, height: .007, coordinateSpace: "normalized" },
          candidateKind: "point", anchorText: "HID-01", nearbyCodeTexts: ["HID-01"], colorSignal: "red+green", redRatio: .24, greenRatio: .15,
          detailPath
        }]
      }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }]);
      expect(results[0]).toMatchObject({
        itemId: "hidrante_simples",
        bbox: { x: .42, y: .51, width: .006, height: .007 },
        confidence: "media",
        evidence: { candidateId: "p001-c001", candidateKind: "point", anchorText: "HID-01", colorSignal: "red+green", greenRatio: .15 }
      });
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(JSON.stringify(request.messages[0].content)).toContain("Não retorne bbox");
      expect(JSON.stringify(request.messages[0].content)).toContain("aproximação do mesmo símbolo");
      expect(JSON.stringify(request.messages[0].content)).toContain("sinais de cor detectados");
      expect(request.messages[0].content.filter((block: { type?: string }) => block.type === "image_url")).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
