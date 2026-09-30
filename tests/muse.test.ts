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

  it("preserva candidatos omitidos pelo modelo e aceita conteúdo multimodal em partes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const firstTilePath = path.join(root, "first.png");
    const secondTilePath = path.join(root, "second.png");
    await Promise.all([writeFile(previewPath, Buffer.from("preview")), writeFile(firstTilePath, Buffer.from("first")), writeFile(secondTilePath, Buffer.from("second"))]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: [{ type: "text", text: JSON.stringify({ findings: [
        { candidateId: "p001-c001", itemId: "hidrante_simples", confidence: "media", reason: "primeiro candidato" }
      ] }) }] } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      const results = await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1.3" }).detect({
        pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath,
        visionTiles: [
          { id: "p001-c001", path: firstTilePath, x: 0, y: 0, width: .5, height: 1, candidateBbox: { x: .2, y: .4, width: .01, height: .01, coordinateSpace: "normalized" } },
          { id: "p001-c002", path: secondTilePath, x: .5, y: 0, width: .5, height: 1, candidateBbox: { x: .7, y: .4, width: .01, height: .01, coordinateSpace: "normalized" } }
        ]
      }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }]);
      expect(results).toHaveLength(2);
      expect(results.find((candidate) => candidate.candidateId === "p001-c001")).toMatchObject({ itemId: "hidrante_simples" });
      expect(results.find((candidate) => candidate.candidateId === "p001-c002")).toMatchObject({ candidateId: "p001-c002", confidence: "baixa", evidence: { source: "muse" } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("não restringe E/S a uma página IT4 presumida e envia a legenda ativa completa", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const tilePath = path.join(root, "candidate.png");
    const manualLegendPath = path.join(root, "manual-legend.png");
    const lightingLegendPath = path.join(root, "lighting-legend.png");
    await Promise.all([
      writeFile(previewPath, Buffer.from("preview")),
      writeFile(tilePath, Buffer.from("candidate")),
      writeFile(manualLegendPath, Buffer.from("manual-legend")),
      writeFile(lightingLegendPath, Buffer.from("lighting-legend"))
    ]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ findings: [
        { candidateId: "p001-c001", itemId: "acionador_manual_alarme", confidence: "media", reason: "forma" }
      ] }) } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1.3" }).detect({
        pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath,
        visionTiles: [{ id: "p001-c001", path: tilePath, x: .2, y: .2, width: .1, height: .1, candidateFamily: "E" }],
        projectLegendItems: [
          { itemId: "acionador_manual_alarme", path: manualLegendPath },
          { itemId: "iluminacao_balizamento", path: lightingLegendPath }
        ]
      }, [
        { id: "acionador_manual_alarme", name: "Acionador manual", category: "Alarme", unit: "un", measurementType: "point", aliases: [], referencePage: 11 },
        { id: "iluminacao_balizamento", name: "Iluminação de emergência (balizamento)", category: "Iluminação", unit: "un", measurementType: "point", aliases: [], referencePage: 12 }
      ], []);
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      const requestText = JSON.stringify(request.messages[0].content);
      expect(requestText).toContain("acionador_manual_alarme");
      expect(requestText).toContain("iluminacao_balizamento");
      expect(requestText).toContain("Legenda do item permitido iluminacao_balizamento");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("não consulta o Muse para candidatos já resolvidos localmente", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const tilePath = path.join(root, "candidate.png");
    await Promise.all([writeFile(previewPath, Buffer.from("preview")), writeFile(tilePath, Buffer.from("candidate"))]);
    const fetchMock = vi.fn();
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    try {
      const results = await new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1.3" }).detect({
        pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], previewPath,
        visionTiles: [{ id: "p001-c001", path: tilePath, x: .2, y: .2, width: .1, height: .1, candidateBbox: { x: .2, y: .2, width: .01, height: .01, coordinateSpace: "normalized" } }]
      }, [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] }], [], undefined, undefined, new Set(["p001-c001"]));
      expect(results).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reutiliza a decisão de um lote idêntico no cache local", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-muse-"));
    const previewPath = path.join(root, "page.png");
    const tilePath = path.join(root, "candidate.png");
    const cacheDir = path.join(root, "cache");
    await Promise.all([writeFile(previewPath, Buffer.from("preview")), writeFile(tilePath, Buffer.from("candidate"))]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ findings: [
        { candidateId: "p001-c001", itemId: "hidrante_simples", confidence: "media", reason: "forma" }
      ] }) } }] })
    });
    const originalFetch = globalThis.fetch; globalThis.fetch = fetchMock as typeof fetch;
    const page = {
      pageNumber: 1, widthPt: 10, heightPt: 10, rotation: 0, sheetType: "plan" as const, name: "P1", text: "", excludedRegions: [], previewPath,
      visionTiles: [{ id: "p001-c001", path: tilePath, x: .2, y: .2, width: .1, height: .1, candidateBbox: { x: .2, y: .2, width: .01, height: .01, coordinateSpace: "normalized" as const } }]
    };
    const item = [{ id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point" as const, aliases: [] }];
    try {
      const provider = new MuseSparkProvider({ enabled: true, baseUrl: "https://example.test/v1", apiKey: "secret", model: "muse-spark-1.3", cacheDir });
      const first = await provider.detect(page, item);
      const second = await provider.detect(page, item);
      expect(first).toMatchObject([{ candidateId: "p001-c001", itemId: "hidrante_simples" }]);
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
