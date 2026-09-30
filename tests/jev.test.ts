import { describe, expect, it, vi } from "vitest";
import { JevSystemOneProvider } from "../src/jev";
import { buildJevCandidateState, eligibleItemsForCandidate } from "../src/jev-context";
import type { CatalogItem, PipelinePage, VisionTile } from "../src/types";

const items: CatalogItem[] = [
  { id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [], visualDescription: "Abrigo de hidrante com mangueira." },
  { id: "acionador_manual_alarme", name: "Acionador manual", category: "Alarme", unit: "un", measurementType: "point", aliases: [], visualDescription: "Acionador manual vermelho." }
];

function samplePage(): PipelinePage {
  const tile: VisionTile = {
    id: "p001-c001",
    path: "/tmp/candidate.png",
    x: .4,
    y: .3,
    width: .03,
    height: .04,
    candidateKind: "point",
    anchorText: "E5",
    shapeDescription: "círculo vermelho; traço horizontal no centro",
    spatialTextRelations: [{ text: "150", position: "below", source: "vector" }],
    expandedShapeDescription: "Contornos vermelhos adicionais: um contorno triangular à esquerda do centro.",
    retrySpatialTextRelations: [{ text: "150", position: "below", source: "vector" }],
    visualMatches: [{ itemId: "hidrante_simples", similarity: .72 }]
  };
  return {
    pageNumber: 1,
    widthPt: 100,
    heightPt: 100,
    rotation: 0,
    sheetType: "plan",
    name: "Prancha 1",
    text: "",
    excludedRegions: [],
    projectLegendItems: [],
    visionTiles: [tile]
  };
}

function response(answer: Record<string, unknown>, question = "candidate_p001_c001") {
  return {
    ok: true,
    status: 200,
    json: async () => ({ answers: { [question]: answer }, usage: { input_tokens: 10, output_tokens: 4 } })
  };
}

const settings = {
  enabled: true,
  apiKey: "test-key",
  endpoint: "https://example.test/v2/process",
  model: "jev-latest",
  batchSize: 8,
  autoAcceptMinConfidence: .8,
  autoAcceptMinProbability: .75,
  timeoutMs: 1_000
};

describe("Jev com uma segunda avaliação limitada", () => {
  it("entrega código de sinalização mapeado, formato unido e opções sem distrações", async () => {
    const projectSigns: CatalogItem[] = ["s1", "s2"].map((code) => ({
      id: `sinalizacao_${code}`,
      name: `Sinalização ${code.toUpperCase()}`,
      category: "Sinalizações do projeto",
      unit: "un",
      measurementType: "point",
      aliases: [code.toUpperCase()]
    }));
    const tile: VisionTile = {
      id: "p001-c007",
      path: "/tmp/candidate.png",
      x: .4,
      y: .3,
      width: .03,
      height: .04,
      candidateKind: "point",
      candidateFamily: "S",
      anchorText: "S2",
      nearbyCodeTexts: ["S2"],
      shapeDescription: "círculo vermelho; traço horizontal no centro",
      colorSignal: "red",
      spatialTextRelations: [
        { text: "S2", position: "above", source: "vector" },
        { text: "252/126", position: "below", source: "vector" }
      ],
      visualMatches: [{ itemId: "hidrante_simples", similarity: .9 }]
    };
    const page = { ...samplePage(), visionTiles: [tile] };
    const activeItems = [...items, ...projectSigns];
    const state = buildJevCandidateState(page, tile, activeItems);
    expect(state.candidate).toMatchObject({
      observedFormat: expect.stringContaining("círculo vermelho"),
      projectCodeMatch: {
        code: "S2",
        itemId: "sinalizacao_s2",
        association: "direct"
      }
    });
    expect(state.options.map((item) => item.itemId)).toEqual(["sinalizacao_s2"]);
    expect(state.visualEvidence.rankedMatches).toEqual([]);

    const fetchMock = vi.fn().mockResolvedValue(response({
      type: "choice",
      choice: "sinalizacao_s2",
      confidence: .96,
      probabilities: { sinalizacao_s2: .95, manual_review: .05 }
    }, "candidate_p001_c007"));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(page, activeItems);
      expect(result[0]).toMatchObject({ itemId: "sinalizacao_s2", confidence: "alta" });
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      const safeguards = requestBody.questions.candidate_p001_c007.instructions.safeguards.join(" ");
      expect(safeguards).toContain("Correspondência direta de código");
      expect(safeguards).toContain("Sinalização S2");
      expect(safeguards).not.toContain("não determinam sozinhos");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("oferece códigos S/E da mesma família ao Jev sem misturá-los com outros candidatos", () => {
    const projectSigns: CatalogItem[] = ["s1", "s2", "e1"].map((code) => ({
      id: `sinalizacao_${code}`,
      name: `Sinalização ${code.toUpperCase()}`,
      category: "Sinalizações do projeto",
      unit: "un",
      measurementType: "point",
      aliases: [code.toUpperCase()]
    }));
    const tile: VisionTile = { ...samplePage().visionTiles![0], anchorText: "S1" };
    const options = eligibleItemsForCandidate(tile, [...items, ...projectSigns]);
    expect(options.map((item) => item.id)).toEqual(expect.arrayContaining(["sinalizacao_s1", "sinalizacao_s2"]));
    expect(options.map((item) => item.id)).not.toContain("sinalizacao_e1");

    const unrelatedTile = { ...tile, anchorText: undefined };
    expect(eligibleItemsForCandidate(unrelatedTile, [...items, ...projectSigns]).map((item) => item.id))
      .not.toContain("sinalizacao_s1");
  });

  it("reenvia evidência ampliada uma vez e aceita a segunda resposta quando cruza os limiares", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ type: "choice", choice: "manual_review", confidence: .92, probabilities: { manual_review: .55, hidrante_simples: .4, acionador_manual_alarme: .05 } }))
      .mockResolvedValueOnce(response({ type: "choice", choice: "hidrante_simples", confidence: .94, probabilities: { hidrante_simples: .91, manual_review: .08, acionador_manual_alarme: .01 } }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(samplePage(), items);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result[0]).toMatchObject({
        itemId: "hidrante_simples",
        evidence: { jevSelectedAttempt: 2, jevAttempts: [{ attempt: 1 }, { attempt: 2, autoAccepted: true }] }
      });
      const firstRequest = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      const secondRequest = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
      expect(firstRequest.state.candidates[0].expandedEvidence).toBeUndefined();
      expect(secondRequest.state.imagePayloadIncluded).toBe(false);
      expect(JSON.stringify(secondRequest.state)).not.toContain("/tmp/candidate.png");
      expect(secondRequest.state.candidates[0]).toMatchObject({
        expandedEvidence: { geometryDescription: expect.stringContaining("triangular") },
        retry: { attempt: 2, previousChoice: "manual_review" }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("mantém a melhor resposta anterior quando a segunda não pontua melhor e não faz terceira chamada", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ type: "choice", choice: "hidrante_simples", confidence: .8, probabilities: { hidrante_simples: .65, acionador_manual_alarme: .25, manual_review: .1 } }))
      .mockResolvedValueOnce(response({ type: "choice", choice: "acionador_manual_alarme", confidence: .5, probabilities: { acionador_manual_alarme: .6, hidrante_simples: .3, manual_review: .1 } }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(samplePage(), items);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result[0]).toMatchObject({
        itemId: undefined,
        alternatives: expect.arrayContaining([expect.objectContaining({ itemId: "hidrante_simples" })]),
        evidence: { jevSelectedAttempt: 1, jevAttempts: [{ attempt: 1 }, { attempt: 2 }] }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aceita uma decisão com alta e nota mínima de 7/10 sem repetir a chamada", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ type: "choice", choice: "hidrante_simples", confidence: .8, probabilities: { hidrante_simples: .75, acionador_manual_alarme: .15, manual_review: .1 } }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(samplePage(), items);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result[0]).toMatchObject({ itemId: "hidrante_simples", confidence: "alta", evidence: { confidenceScore: .75, jevSelectedAttempt: 1, jevAttempts: [{ attempt: 1, autoAccepted: true }] } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
