import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { JevSystemOneProvider, jevConfigurationError } from "../src/adapters/ai/jev";
import { buildJevCandidateState, eligibleItemsForCandidate } from "../src/adapters/ai/jev-context";
import type { CatalogItem, HumanReviewedRejectionExample, LegendRow, PipelinePage, VisionTile } from "../src/domain/types";
import { runtimeSettingDefinitions, validateRuntimeSettingValue } from "../src/application/settings/runtime-settings";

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
  autoAcceptMinConfidence: .75,
  autoAcceptMinProbability: .75,
  timeoutMs: 1_000
};

describe("Jev com uma segunda avaliação limitada", () => {
  it("prepara o envio experimental de imagens e valida a configuração booleana", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "planvision-jev-image-test-"));
    const originalFetch = globalThis.fetch;
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return response({
        type: "choice",
        choice: "hidrante_simples",
        confidence: .9,
        probabilities: { hidrante_simples: .86, acionador_manual_alarme: .1, manual_review: .04 }
      }) as unknown as Response;
    });
    try {
      const sourcePath = path.join(directory, "candidate.png");
      const detailPath = path.join(directory, "candidate-detail.png");
      await sharp({ create: { width: 2_200, height: 120, channels: 3, background: "#d21f2b" } }).png().toFile(sourcePath);
      await sharp({ create: { width: 100, height: 100, channels: 3, background: "#ffffff" } }).png().toFile(detailPath);
      const page = samplePage();
      page.visionTiles![0].path = sourcePath;
      page.visionTiles![0].detailPath = detailPath;
      page.projectLegendItems = [{ itemId: "hidrante_simples", path: detailPath, labelText: "HIDRANTE" }];
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const result = await new JevSystemOneProvider({ ...settings, imagesEnabled: true }).detect(page, items);

      expect(result[0]?.itemId).toBe("hidrante_simples");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = new Headers(capturedInit?.headers);
      expect(headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
      expect(headers.get("Content-Type")).toBeNull();
      expect(capturedInit?.body).toBeInstanceOf(FormData);
      const form = capturedInit?.body as FormData;
      const partNames = Array.from(form.keys());
      expect(partNames[0]).toBe("request");

      const requestPart = form.get("request") as Blob;
      const body = JSON.parse(await requestPart.text()) as {
        state: { schemaVersion: string; imagePayloadIncluded: boolean; candidateImages: Array<{ candidateId: string; context: string; detail?: string }> };
        questions: Record<string, { instructions: { visualEvidence: string }; criteria: Record<string, unknown> }>;
        assets: Record<string, { type: string; format: string; part: string }>;
      };
      expect(body.state).toMatchObject({ schemaVersion: "planvision.jev-state.v10", imagePayloadIncluded: true });
      expect(body.state.candidateImages).toHaveLength(1);
      expect(body.state.candidateImages[0].candidateId).toBe("p001-c001");
      expect(body.state.candidateImages[0]).toHaveProperty("detail");
      expect(body.questions.candidate_p001_c001.instructions.visualEvidence).toContain("candidateImages[0].context");
      expect(body.questions.candidate_p001_c001.instructions.visualEvidence).toContain("candidateImages[0].detail");
      const legendCriterion = body.questions.candidate_p001_c001.criteria.hidrante_simples as { description: string; examples: string[] };
      expect(legendCriterion.description).toBe("Hidrante simples");
      expect(legendCriterion.examples).toHaveLength(1);
      expect(Object.keys(body.assets)).toHaveLength(3);

      const reference = body.state.candidateImages[0].context;
      const asset = body.assets[reference];
      expect(asset).toMatchObject({ type: "image", format: "png" });
      expect(partNames).toContain(asset.part);
      const imagePart = form.get(asset.part) as Blob;
      const dimensions = await sharp(Buffer.from(await imagePart.arrayBuffer())).metadata();
      expect(dimensions.width).toBeLessThanOrEqual(1_568);
      expect(dimensions.height).toBeGreaterThanOrEqual(256);
      expect((dimensions.width || 0) * (dimensions.height || 0)).toBeGreaterThanOrEqual(78_400);

      const detailReference = body.state.candidateImages[0].detail;
      expect(detailReference).toBeTruthy();
      const detailAsset = body.assets[detailReference as string];
      const detailPart = form.get(detailAsset.part) as Blob;
      const detailDimensions = await sharp(Buffer.from(await detailPart.arrayBuffer())).metadata();
      expect(detailDimensions.width).toBeGreaterThanOrEqual(256);
      expect(detailDimensions.height).toBeGreaterThanOrEqual(256);
      const legendAsset = body.assets[legendCriterion.examples[0]];
      const legendPart = form.get(legendAsset.part) as Blob;
      const legendDimensions = await sharp(Buffer.from(await legendPart.arrayBuffer())).metadata();
      expect(legendDimensions.width).toBeGreaterThanOrEqual(256);

      expect(runtimeSettingDefinitions.find((setting) => setting.key === "JEV_IMAGES_ENABLED")).toMatchObject({ group: "jev", kind: "boolean" });
      expect(runtimeSettingDefinitions.find((setting) => setting.key === "JEV_MODEL")).toMatchObject({
        options: ["jev-latest"], allowCustom: true
      });
      expect(runtimeSettingDefinitions.find((setting) => setting.key === "JEV_MODEL")?.description).toContain("alias móvel");
      expect(validateRuntimeSettingValue("JEV_IMAGES_ENABLED", true)).toBe(true);
      expect(() => validateRuntimeSettingValue("JEV_IMAGES_ENABLED", "true")).toThrow();
      expect(jevConfigurationError({ ...settings, imagesEnabled: true, model: "jev-1.12.0" })).toContain("Jev 1.13 ou posterior");
      expect(jevConfigurationError({ ...settings, endpoint: "http://localhost:4020/v2/process" })).toBeUndefined();
      expect(jevConfigurationError({ ...settings, endpoint: "http://localhost:4020/v2/process" }, true)).toContain("HTTPS em produção");
    } finally {
      globalThis.fetch = originalFetch;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("envia contraexemplos humanos só para motivos explícitos e deixa motivos ambíguos fora", async () => {
    const page = samplePage();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => response({
      type: "choice",
      choice: items[0].id,
      confidence: .8,
      probabilities: { [items[0].id]: .8, manual_review: .2 }
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const examples: HumanReviewedRejectionExample[] = [
      { reason: "outside_plan_area", description: "retângulo junto ao carimbo" },
      { reason: "detection_artifact", description: "traços de hachura sem símbolo fechado" },
      { reason: "uncertain", description: "rótulo incerto" } as unknown as HumanReviewedRejectionExample
    ];
    try {
      await new JevSystemOneProvider(settings).detect(page, items, undefined, undefined, new Set(), undefined, [], examples);
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
        state: { schemaVersion: string; humanReviewedRejectionExamples: Array<{ reason: string }> };
      };
      expect(requestBody.state.schemaVersion).toBe("planvision.jev-state.v9");
      expect(requestBody.state.humanReviewedRejectionExamples.map((example) => example.reason).sort()).toEqual(["detection_artifact", "outside_plan_area"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("classifica sem vetor visual e inclui candidatos lineares/área", async () => {
    const lineItem: CatalogItem = {
      id: "direcao_fluxo_rota",
      name: "Direção do fluxo da rota de desocupação",
      category: "Saídas de emergência",
      unit: "n/a",
      measurementType: "line_area",
      aliases: [],
      visualDescription: "Linha de blocos preenchidos com indicação do sentido do percurso."
    };
    const tile: VisionTile = {
      ...samplePage().visionTiles![0],
      candidateKind: "line_area",
      anchorText: undefined,
      visualMatches: undefined,
      shapeDescription: "linha horizontal de blocos vermelhos com ponta de seta central"
    };
    const page = { ...samplePage(), visionTiles: [tile] };
    const fetchMock = vi.fn().mockResolvedValue(response({
      type: "choice",
      choice: lineItem.id,
      confidence: .94,
      probabilities: { [lineItem.id]: .91, manual_review: .08 }
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(page, [...items, lineItem]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result[0]).toMatchObject({ itemId: lineItem.id, confidence: "alta" });
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(lineItem.visualDescription);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("divide lotes pelo tamanho real do payload, mantendo cada requisição abaixo do limite", async () => {
    const largeCatalog: CatalogItem[] = Array.from({ length: 55 }, (_, index) => ({
      id: `item_${index}`,
      name: `Item de segurança ${index}`,
      category: "Sinalizações",
      unit: "un",
      measurementType: "point",
      aliases: [],
      description: `Significado cadastrado do item ${index}. ${"descrição técnica detalhada ".repeat(30)}`
    }));
    const tiles: VisionTile[] = Array.from({ length: 7 }, (_, index) => ({
      id: `p001-c${String(index + 1).padStart(3, "0")}`,
      path: "/tmp/candidate.png",
      x: .1 + index * .05,
      y: .3,
      width: .02,
      height: .02,
      candidateKind: "point",
      shapeDescription: `círculo vermelho com traço horizontal ${"geometria detalhada observada ".repeat(300)}`
    }));
    const page = { ...samplePage(), visionTiles: tiles };
    const firstId = largeCatalog[0].id;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const requestBody = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const answers = Object.fromEntries(Object.keys(requestBody.questions).map((id) => [id, {
        type: "choice",
        choice: firstId,
        confidence: .99,
        probabilities: { [firstId]: .99, manual_review: .01 }
      }]));
      return { ok: true, status: 200, json: async () => ({ answers }) } as Response;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(page, largeCatalog);
      const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
      const sizes = requests.map((request) => Buffer.byteLength(JSON.stringify(request), "utf8"));
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(85_000);
      expect(result).toHaveLength(tiles.length);
      expect(result.every((candidate) => candidate.itemId === firstId)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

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

    // The divider is visible in many drawings but can be missed by the local
    // raster detector at small scale. The exact embedded code, red circular
    // marker and associated vector dimension still identify the project row.
    const missedDivider = buildJevCandidateState(page, {
      ...tile,
      shapeDescription: "círculo vermelho"
    }, activeItems);
    expect(missedDivider.candidate.projectCodeMatch).toMatchObject({ association: "direct", code: "S2" });
    expect(missedDivider.options.map((item) => item.itemId)).toEqual(["sinalizacao_s2"]);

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

  it("combina no segundo passe o código associado ao candidato e a dimensão lida no recorte ampliado", () => {
    const projectSigns: CatalogItem[] = ["e1", "e2", "e9"].map((code) => ({
      id: `sinalizacao_${code}`,
      name: `Sinalização ${code.toUpperCase()}`,
      category: "Sinalizações do projeto",
      unit: "un",
      measurementType: "point",
      aliases: [code.toUpperCase()]
    }));
    const tile: VisionTile = {
      id: "p001-c037",
      path: "/tmp/candidate.png",
      x: .4,
      y: .3,
      width: .03,
      height: .04,
      candidateKind: "point",
      candidateFamily: "E",
      anchorText: "E9",
      nearbyCodeTexts: ["E9", "E2", "E1"],
      shapeDescription: "círculo vermelho; traço vertical no centro",
      spatialTextRelations: [{ text: "E9", position: "below", source: "vector" }],
      retrySpatialTextRelations: [{ text: "200/200", position: "below", source: "vector" }]
    };
    const allItems = [...items, ...projectSigns];
    const firstPass = buildJevCandidateState(samplePage(), tile, allItems);
    const secondPass = buildJevCandidateState(samplePage(), tile, allItems, {
      attempt: 2,
      previousChoice: "manual_review",
      previousSuggestedItemId: "sinalizacao_e9",
      previousConfidence: .67,
      previousProbability: .75,
      previousAlternatives: []
    });

    expect(firstPass.candidate.projectCodeMatch).toMatchObject({ association: "partial", code: "E9" });
    expect(firstPass.options.map((option) => option.itemId)).toEqual(expect.arrayContaining(["sinalizacao_e1", "sinalizacao_e2", "sinalizacao_e9"]));
    expect(secondPass.candidate.projectCodeMatch).toMatchObject({ association: "direct", code: "E9" });
    expect(secondPass.options.map((option) => option.itemId)).toEqual(["sinalizacao_e9"]);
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

  it("separa confiança em pedir revisão do apoio real à classe IT4", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({
      type: "choice",
      choice: "manual_review",
      confidence: .97,
      probabilities: { manual_review: .9, hidrante_simples: .05, acionador_manual_alarme: .05 }
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(samplePage(), items);
      expect(result[0]).toMatchObject({
        itemId: undefined,
        confidence: "baixa",
        evidence: {
          jevChoice: "manual_review",
          modelConfidence: .97,
          confidenceScore: .05,
          reason: expect.stringContaining("na decisão manual_review")
        }
      });
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(requestBody.questions.candidate_p001_c001.instructions.safeguards.join(" "))
        .toContain("essa confiança mede apenas a decisão de pedir revisão");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("envia o perfil visual estruturado ao Jev como evidência textual", async () => {
    const profile = {
      schemaVersion: "planvision.visual-description.v1" as const,
      source: "muse_generated" as const,
      globalForm: { silhouette: "círculo vermelho", composition: ["traço horizontal central"] },
      appearance: { colors: ["vermelho"], fillAndTexture: [], lineStyle: "linha contínua" },
      specificFeatures: ["texto S2 acima do traço"],
      notObserved: ["textura"]
    };
    const page = samplePage();
    page.visionTiles![0].visualProfile = profile;
    const catalogWithProfile = items.map((item) => item.id === "hidrante_simples" ? { ...item, visualProfile: profile } : item);
    const fetchMock = vi.fn().mockResolvedValue(response({
      type: "choice", choice: "hidrante_simples", confidence: .9,
      probabilities: { hidrante_simples: .86, acionador_manual_alarme: .1, manual_review: .04 }
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(page, catalogWithProfile);
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      const requestText = JSON.stringify(requestBody);

      expect(result[0]?.evidence.visualProfile).toEqual(profile);
      expect(requestBody.state.imagePayloadIncluded).toBe(false);
      expect(requestBody.state.candidates[0].visualProfile).toEqual(profile);
      expect(requestText).toContain("Grandes formas: círculo vermelho; traço horizontal central");
      expect(requestText).toContain("Cores e texturas: cor vermelho; linha contínua");
      expect(requestText).not.toContain("/tmp/candidate.png");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("usa apoio da classe, e não confidence geral, quando o Jev sugere abaixo do limiar", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ type: "choice", choice: "hidrante_simples", confidence: .91, probabilities: { hidrante_simples: .72, acionador_manual_alarme: .2, manual_review: .08 } }))
      .mockResolvedValueOnce(response({ type: "choice", choice: "manual_review", confidence: .95, probabilities: { manual_review: .7, hidrante_simples: .2, acionador_manual_alarme: .1 } }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await new JevSystemOneProvider(settings).detect(samplePage(), items);
      expect(result[0]).toMatchObject({
        confidence: "media",
        evidence: { jevChoice: "hidrante_simples", confidenceScore: .72, jevSelectedAttempt: 1 }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Jev classificando linhas da legenda da planta", () => {
  const legendItems: CatalogItem[] = [
    { id: "extintor_portatil_po_abc", name: "Extintor portátil de pó ABC", category: "Extintores", unit: "un", measurementType: "point", aliases: ["extintor po abc"], origin: "it4", description: "Extintor portátil com carga de pó químico ABC." },
    { id: "iluminacao_aclaramento", name: "Iluminação de emergência (aclaramento)", category: "Iluminação de emergência", unit: "un", measurementType: "point", aliases: ["iluminacao de emergencia"], origin: "it4" },
    { id: "sinalizacao_s1", name: "Sinalização S1", category: "Sinalizações do projeto", unit: "un", measurementType: "point", aliases: ["S1", "sinalizacao S1"] }
  ];
  const rows: LegendRow[] = [
    { legendId: "L1", text: "EXTINTOR PÓ QUÍMICO SECO 4 KG – 2A:20B:C", bbox: [0, 0, 10, 2] },
    { legendId: "L2", text: "LUMINÁRIA DE EMERGÊNCIA", bbox: [0, 3, 10, 5], layer: "ILUM" },
    { legendId: "L3", text: "ROTA DE FUGA", bbox: [0, 6, 10, 8] },
    { legendId: "L4", text: "PLACA DE SINALIZAÇÃO S1", code: "S1", bbox: [0, 9, 10, 11] }
  ];
  const legendPage = (): PipelinePage => ({ ...samplePage(), sheetType: "plan", visionTiles: [] });
  const choice = (selected: string, confidence: number, probabilities: Record<string, number>) => ({ type: "choice", choice: selected, confidence, probabilities });

  it("envia uma pergunta choice por linha, só texto, com catálogo + manual_review e estado próprio", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [id, choice("manual_review", .9, { manual_review: .9 })]));
      return { ok: true, status: 200, json: async () => ({ answers }) } as Response;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const page = legendPage();
      page.visionTiles = samplePage().visionTiles;
      const decisions = await new JevSystemOneProvider({ ...settings, imagesEnabled: true }).classifyLegendRows(page, rows, legendItems);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedInit?.body).not.toBeInstanceOf(FormData);
      const headers = new Headers(capturedInit?.headers);
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(headers.get("TypeSafe-Danger-Zone-Images")).toBeNull();
      const body = JSON.parse(String(capturedInit?.body)) as {
        state: { schemaVersion: string; imagePayloadIncluded: boolean; page: { sheetType: string }; rows: Array<{ legendId: string; text: string; projectCodeMatch?: { itemId: string } }>; catalog: Array<{ itemId: string; description?: string }> };
        questions: Record<string, { type: string; instructions: { legend_id: string; legendText: string }; criteria: Record<string, unknown> }>;
        assets?: unknown;
      };
      expect(body.state).toMatchObject({ schemaVersion: "planvision.jev-legend-state.v1", imagePayloadIncluded: false, page: { sheetType: "plan" } });
      expect(body.assets).toBeUndefined();
      expect(body.state.rows.map((row) => row.legendId)).toEqual(["L1", "L2", "L3", "L4"]);
      expect(body.state.rows[3].projectCodeMatch?.itemId).toBe("sinalizacao_s1");
      expect(body.state.catalog.find((option) => option.itemId === "extintor_portatil_po_abc")?.description).toContain("pó químico ABC");
      const questions = Object.values(body.questions);
      expect(questions).toHaveLength(rows.length);
      expect(questions.map((question) => question.instructions.legend_id)).toEqual(["L1", "L2", "L3", "L4"]);
      for (const [index, question] of questions.entries()) {
        expect(question.type).toBe("choice");
        const eligible = index === 3 ? legendItems.map((item) => item.id) : legendItems.filter((item) => item.category !== "Sinalizações do projeto").map((item) => item.id);
        expect(Object.keys(question.criteria).sort()).toEqual([...eligible, "manual_review"].sort());
      }
      expect(JSON.stringify(body)).not.toContain("/tmp/candidate.png");
      expect(decisions.size).toBe(rows.length);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aceita resposta confiante, mantém sugestão abaixo do limiar e trata manual_review sem item", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, { instructions: { legend_id: string } }> };
      const byLegend: Record<string, unknown> = {
        L1: choice("extintor_portatil_po_abc", .93, { extintor_portatil_po_abc: .9, iluminacao_aclaramento: .02, sinalizacao_s1: .03, manual_review: .05 }),
        L2: choice("iluminacao_aclaramento", .9, { iluminacao_aclaramento: .6, extintor_portatil_po_abc: .1, manual_review: .3 }),
        L3: choice("manual_review", .95, { manual_review: .95, iluminacao_aclaramento: .05 }),
        L4: { type: "text", value: "?" }
      };
      const answers = Object.fromEntries(Object.entries(body.questions).map(([id, question]) => [id, byLegend[question.instructions.legend_id]]));
      return { ok: true, status: 200, json: async () => ({ answers }) } as Response;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const decisions = await new JevSystemOneProvider(settings).classifyLegendRows(legendPage(), rows, legendItems);
      expect(decisions.get("L1")).toMatchObject({ itemId: "extintor_portatil_po_abc", autoAccepted: true, confidence: .93, probability: .9, outcome: "classified" });
      expect(decisions.get("L1")?.alternatives.map((alternative) => alternative.itemId)).toEqual(["sinalizacao_s1", "iluminacao_aclaramento"]);
      expect(decisions.get("L2")).toMatchObject({ itemId: "iluminacao_aclaramento", autoAccepted: false, probability: .6, outcome: "classified" });
      expect(decisions.get("L2")?.reason).toContain("limiares");
      expect(decisions.get("L3")).toMatchObject({ itemId: undefined, autoAccepted: false, confidence: .95, outcome: "manual_review" });
      expect(decisions.get("L3")?.reason).toContain("manual_review");
      expect(decisions.get("L4")).toMatchObject({ itemId: undefined, autoAccepted: false, outcome: "failed" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("não lança em HTTP 400 e registra status e código do erro sem segredos", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 400,
      headers: new Headers(),
      json: async () => ({ error: { code: "invalid_request", message: "criteria too large" } })
    }) as unknown as Response);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const flushTrace = vi.fn(async () => undefined);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const decisions = await new JevSystemOneProvider(settings).classifyLegendRows(legendPage(), rows, legendItems, logger, flushTrace);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(decisions.size).toBe(rows.length);
      for (const decision of decisions.values()) {
        expect(decision).toMatchObject({ itemId: undefined, autoAccepted: false, confidence: 0, probability: 0, outcome: "failed" });
        expect(decision.reason).toContain("HTTP 400");
      }
      const failure = logger.warn.mock.calls.find(([event]) => event === "jev_legend_batch_failed");
      expect(failure?.[1]).toMatchObject({ status: 400, errorCode: "invalid_request", rows: rows.length });
      expect(String((failure?.[1] as { message: string }).message)).toContain("HTTP 400");
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("test-key");
      expect(logger.info.mock.calls.some(([event]) => event === "jev_legend_rows_classified")).toBe(true);
      expect(flushTrace).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("marca como failed resposta fora do catálogo, escolha ausente e linha sem texto", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, { instructions: { legend_id: string } }> };
      const byLegend: Record<string, unknown> = {
        L1: choice("item_inexistente", .9, { item_inexistente: .9 }),
        L2: { type: "choice", confidence: .9, probabilities: { iluminacao_aclaramento: .9 } },
        L4: choice("sinalizacao_s1", .5, { sinalizacao_s1: .5, manual_review: .5 })
      };
      const answers = Object.fromEntries(Object.entries(body.questions).map(([id, question]) => [id, byLegend[question.instructions.legend_id]]));
      return { ok: true, status: 200, json: async () => ({ answers }) } as Response;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const decisions = await new JevSystemOneProvider(settings).classifyLegendRows(legendPage(), [
        rows[0], rows[1], { ...rows[2], text: "   " }, rows[3]
      ], legendItems);
      expect(decisions.get("L1")).toMatchObject({ itemId: undefined, outcome: "failed" });
      expect(decisions.get("L2")).toMatchObject({ itemId: undefined, outcome: "failed" });
      expect(decisions.get("L3")).toMatchObject({ itemId: undefined, outcome: "failed", confidence: 0, probability: 0 });
      expect(decisions.get("L4")).toMatchObject({ itemId: "sinalizacao_s1", autoAccepted: false, outcome: "classified" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
