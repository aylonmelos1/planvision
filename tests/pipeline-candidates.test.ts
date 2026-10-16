import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  applyLegendDecisionsToTiles,
  applyPageLayoutScope,
  applyVisionToCandidates,
  buildCodePseudoRows,
  deduplicateVisionCandidates,
  legacyVisualFallbackSuggestions,
  legendRowIdForTile,
  mergeFindings,
  planClusterRepresentatives,
  planDetectionTargets,
  projectCodeFindings,
  propagateClusterDecisions
} from "../src/application/analysis/pipeline";
import { VisionCandidate } from "../src/adapters/ai/muse";
import type { CatalogItem, LegendRow, LegendRowDecision, PipelinePage, VisionTile } from "../src/domain/types";

const bbox = (x: number, y: number) => ({ x, y, width: .01, height: .01, coordinateSpace: "normalized" as const });

function candidate(candidateId: string, itemId: string | undefined, anchorText: string, x: number, reason = "classificação") : VisionCandidate {
  return {
    pageNumber: 1,
    candidateId,
    itemId,
    alternatives: [],
    bbox: bbox(x, .3),
    contextBbox: { x: Math.max(0, x - .04), y: .25, width: .09, height: .1, coordinateSpace: "normalized" },
    source: "muse",
    confidence: "media",
    evidence: { source: "muse", reason, candidateId, tileId: candidateId, anchorText }
  };
}

describe("resolução de candidatos visuais", () => {
  it("manda plantas reconhecidas pelo Muse ao detector e mantém fallback sem posição fixa", () => {
    const pages = [
      {
        pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "detail" as const,
        name: "Planta deslocada", text: "", excludedRegions: [], layoutPageType: "mixed" as const,
        layoutConfidence: .96,
        scopeRegions: [{ kind: "building_plan" as const, bbox: { x: .65, y: .2, width: .3, height: .5, coordinateSpace: "normalized" as const }, confidence: .96 }]
      },
      {
        pageNumber: 2, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan" as const,
        name: "Informativa", text: "", excludedRegions: [], layoutPageType: "informational" as const,
        layoutConfidence: .98, scopeRegions: []
      },
      {
        pageNumber: 3, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan" as const,
        name: "Muse incerto", text: "", excludedRegions: [], layoutPageType: "unknown" as const,
        layoutConfidence: .4, scopeRegions: []
      }
    ];

    expect(planDetectionTargets(pages, new Map([[1, "detail"], [2, "plan"], [3, "plan"]]))).toEqual({
      pageNumbers: [1, 3],
      forcePlanPages: [1]
    });
  });

  it("mantém candidatos dentro da planta reconhecida onde quer que ela esteja na folha", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "Prancha mista",
      text: "",
      excludedRegions: [],
      layoutPageType: "mixed" as const,
      layoutConfidence: .96,
      scopeRegions: [
        { kind: "building_plan" as const, bbox: { x: .64, y: .18, width: .31, height: .42, coordinateSpace: "normalized" as const }, confidence: .95 },
        { kind: "legend" as const, bbox: { x: .02, y: .76, width: .4, height: .18, coordinateSpace: "normalized" as const }, confidence: .98 }
      ],
      visionTiles: [
        { id: "plan-symbol", path: "/tmp/plan.png", x: .72, y: .3, width: .02, height: .02 },
        { id: "legend-symbol", path: "/tmp/legend.png", x: .15, y: .82, width: .02, height: .02 }
      ]
    };
    expect(applyPageLayoutScope(page)).toEqual({ applied: true, before: 2, after: 1 });
    expect(page.visionTiles?.map((tile) => tile.id)).toEqual(["plan-symbol"]);
  });

  it("preserva detecções quando o Muse não consegue delimitar planta com confiança", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      layoutPageType: "unknown" as const,
      layoutConfidence: .42,
      scopeRegions: [],
      visionTiles: [{ id: "possible-symbol", path: "/tmp/candidate.png", x: .4, y: .4, width: .03, height: .03 }]
    };
    expect(applyPageLayoutScope(page)).toEqual({ applied: false, before: 1, after: 1 });
    expect(page.visionTiles).toHaveLength(1);
  });

  it("não contabiliza duas classificações conflitantes do mesmo candidato físico", () => {
    const result = deduplicateVisionCandidates([
      candidate("p001-c001", "acionador_manual_alarme", "E1", .4),
      candidate("p001-c001", "iluminacao_aclaramento", "E1", .4, "outro palpite")
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].itemId).toBeUndefined();
    expect(result[0].alternatives.map((item) => item.itemId)).toEqual(expect.arrayContaining(["acionador_manual_alarme", "iluminacao_aclaramento"]));
  });

  it("preserva códigos diferentes mesmo quando os contextos ficam sobrepostos", () => {
    const result = deduplicateVisionCandidates([
      candidate("p001-c001", "iluminacao_aclaramento", "E1", .4),
      candidate("p001-c002", "iluminacao_balizamento", "E2", .405)
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((item) => item.evidence.anchorText)).toEqual(["E1", "E2"]);
  });

  it("mantém uma ficha para revisão quando o Muse retorna apenas alternativas", () => {
    const basePage = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c001",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        anchorText: "E1"
      }]
    };
    const decision = candidate("p001-c001", undefined, "E1", .4);
    decision.alternatives = [
      { itemId: "acionador_manual_alarme", confidence: "media", reason: "forma parecida" },
      { itemId: "iluminacao_aclaramento", confidence: "media", reason: "também possível" }
    ];
    const result = applyVisionToCandidates([basePage], [decision]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ candidateId: "p001-c001", status: "ambiguous" });
    expect(result[0].selectedItemId).toBeUndefined();
  });

  it("não perde as alternativas quando a deduplicação recebe uma resposta sem item principal", () => {
    const decision = candidate("p001-c004", undefined, "S1", .5);
    decision.alternatives = [
      { itemId: "acionador_manual_alarme", confidence: "media", reason: "forma próxima" },
      { itemId: "iluminacao_balizamento", confidence: "baixa", reason: "também possível" }
    ];
    const result = deduplicateVisionCandidates([decision]);
    expect(result).toHaveLength(1);
    expect(result[0].itemId).toBeUndefined();
    expect(result[0].alternatives.map((item) => item.itemId)).toEqual([
      "acionador_manual_alarme",
      "iluminacao_balizamento"
    ]);
  });

  it("mantém o classificador visual antigo apenas como sugestão revisável", () => {
    const legacy = candidate("p001-c008", "iluminacao_aclaramento", "", .6, "correspondência visual antiga");
    legacy.confidence = "media";
    const fallback = legacyVisualFallbackSuggestions([legacy, candidate("p001-c009", undefined, "", .7)]);

    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({
      itemId: undefined,
      confidence: "baixa",
      alternatives: [expect.objectContaining({ itemId: "iluminacao_aclaramento", confidence: "media" })],
      evidence: { autoApproved: false, confidenceScore: undefined, reason: expect.stringContaining("sem aprovação automática") }
    });
    expect(mergeFindings([], fallback)).toEqual([]);
    expect(applyVisionToCandidates([{
      pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan" as const,
      name: "P1", text: "", excludedRegions: [], visionTiles: [{
        id: "p001-c008", path: "/tmp/candidate.png", x: .55, y: .3, width: .1, height: .1
      }]
    }], fallback)[0]).toMatchObject({ status: "ambiguous", selectedItemId: undefined });
  });

  it("usa o código vetorial do projeto e não deixa o Muse rebaixá-lo para ambíguo", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c001",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        candidateKind: "point" as const,
        anchorText: "E1"
      }]
    };
    const catalog = {
      version: "test",
      source: "test",
      items: [{
        id: "sinalizacao_e1",
        name: "Sinalização E1",
        category: "Sinalizações do projeto",
        unit: "un",
        measurementType: "point" as const,
        aliases: ["E1"]
      }]
    };
    const findings = projectCodeFindings([page], catalog);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ itemId: "sinalizacao_e1", source: "vector", confidence: "media", evidence: { candidateId: "p001-c001" } });

    const museGuess = candidate("p001-c001", undefined, "E1", .4);
    museGuess.alternatives = [{ itemId: "acionador_manual_alarme", confidence: "media", reason: "forma parecida" }];
    const result = applyVisionToCandidates([page], [museGuess], findings);
    expect(result[0]).toMatchObject({ status: "classified", selectedItemId: "sinalizacao_e1", evidence: { source: "vector" } });
  });

  it("mantém confiança média quando o código está mapeado, mas a associação espacial está incompleta", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c001",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        candidateKind: "point" as const,
        candidateFamily: "S" as const,
        anchorText: "S1",
        nearbyCodeTexts: ["S1"],
        shapeDescription: "círculo vermelho; traço horizontal no centro",
        colorSignal: "red" as const,
        spatialTextRelations: [{ text: "S1", position: "above" as const, source: "vector" as const }]
      }]
    };
    const catalog = {
      version: "test",
      source: "test",
      items: [{
        id: "sinalizacao_s1",
        name: "Sinalização S1",
        category: "Sinalizações do projeto",
        unit: "un",
        measurementType: "point" as const,
        aliases: ["S1"]
      }]
    };
    expect(projectCodeFindings([page], catalog)[0]).toMatchObject({
      confidence: "media",
      evidence: { confidenceScore: 0.65, reason: expect.stringContaining("faltam evidências") }
    });

    page.visionTiles[0].nearbyCodeTexts = ["S1", "S2"];
    expect(projectCodeFindings([page], catalog)[0]).toMatchObject({ confidence: "media", evidence: { confidenceScore: 0.65 } });
  });

  it("eleva a 9/10 um código vetorial exato com geometria e dimensão alinhadas", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c007",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        candidateKind: "point" as const,
        candidateFamily: "S" as const,
        anchorText: "S2",
        nearbyCodeTexts: ["S2"],
        shapeDescription: "círculo vermelho; traço horizontal no centro",
        colorSignal: "red" as const,
        spatialTextRelations: [
          { text: "S2", position: "above" as const, source: "vector" as const },
          { text: "252/126", position: "below" as const, source: "vector" as const }
        ]
      }]
    };
    const catalog = {
      version: "test",
      source: "test",
      items: [{
        id: "sinalizacao_s2",
        name: "Sinalização S2",
        category: "Sinalizações do projeto",
        unit: "un",
        measurementType: "point" as const,
        aliases: ["S2"]
      }]
    };
    expect(projectCodeFindings([page], catalog)[0]).toMatchObject({
      itemId: "sinalizacao_s2",
      confidence: "alta",
      evidence: {
        confidenceScore: 0.9,
        reason: expect.stringContaining("Correspondência direta: código vetorial S2")
      }
    });
  });

  it("Jev confirma um código vetorial e aumenta a confiança da ocorrência", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c001",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        candidateKind: "point" as const,
        candidateFamily: "S" as const,
        anchorText: "S1"
      }]
    };
    const catalog = {
      version: "test",
      source: "test",
      items: [{
        id: "sinalizacao_s1",
        name: "Sinalização S1",
        category: "Sinalizações do projeto",
        unit: "un",
        measurementType: "point" as const,
        aliases: ["S1"]
      }]
    };
    const baseline = projectCodeFindings([page], catalog);
    const agreement = candidate("p001-c001", "sinalizacao_s1", "S1", .4);
    agreement.source = "jev";
    agreement.confidence = "alta";
    agreement.evidence.source = "jev";
    agreement.evidence.confidenceScore = 0.85;

    expect(mergeFindings(baseline, [agreement])[0]).toMatchObject({
      source: "jev",
      confidence: "alta",
      evidence: { confidenceScore: 0.85, reason: expect.stringContaining("Jev confirmou") }
    });
  });

  it("manda divergência Jev entre códigos S para revisão e não soma a sinalização", () => {
    const page = {
      pageNumber: 1,
      widthPt: 100,
      heightPt: 100,
      rotation: 0,
      sheetType: "plan" as const,
      name: "P1",
      text: "",
      excludedRegions: [],
      visionTiles: [{
        id: "p001-c001",
        path: "/tmp/candidate.png",
        x: .35,
        y: .25,
        width: .1,
        height: .1,
        candidateBbox: bbox(.4, .3),
        candidateKind: "point" as const,
        candidateFamily: "S" as const,
        anchorText: "S1"
      }]
    };
    const catalog = {
      version: "test",
      source: "test",
      items: ["s1", "s2"].map((suffix) => ({
        id: `sinalizacao_${suffix}`,
        name: `Sinalização ${suffix.toUpperCase()}`,
        category: "Sinalizações do projeto",
        unit: "un",
        measurementType: "point" as const,
        aliases: [suffix.toUpperCase()]
      }))
    };
    const baseline = projectCodeFindings([page], catalog);
    const disagreement = candidate("p001-c001", "sinalizacao_s2", "S1", .4);
    disagreement.source = "jev";
    disagreement.confidence = "alta";
    disagreement.evidence.source = "jev";

    expect(mergeFindings(baseline, [disagreement])).toEqual([]);
    expect(applyVisionToCandidates([page], [disagreement], baseline)[0]).toMatchObject({
      status: "ambiguous",
      alternatives: expect.arrayContaining([
        expect.objectContaining({ itemId: "sinalizacao_s1" }),
        expect.objectContaining({ itemId: "sinalizacao_s2" })
      ])
    });
  });
});

describe("trilha vetorial guiada pela legenda", () => {
  it("preserva as detecções L10 distintas da fixture real", () => {
    const fixture = JSON.parse(readFileSync(path.join(process.cwd(), "tests/fixtures/vector-legend-planta-exemplo.json"), "utf8")) as { visionTiles: VisionTile[] };
    const tiles = fixture.visionTiles.filter((tile) => tile.legendId === "L10");
    expect(tiles.length).toBeGreaterThanOrEqual(3);
    const candidates: VisionCandidate[] = tiles.map((tile) => ({
      pageNumber: 1, candidateId: tile.id, itemId: "acionador_manual", alternatives: [], bbox: tile.candidateBbox!,
      source: "jev", confidence: "alta", evidence: { source: "jev", reason: "fixture", candidateId: tile.id, detectionMethod: tile.detectionMethod }
    }));
    expect(deduplicateVisionCandidates(candidates)).toHaveLength(tiles.length);
  });
  const legendItems: CatalogItem[] = [
    { id: "extintor_po_abc", name: "Extintor de pó ABC", category: "Extintores", unit: "un", measurementType: "point", aliases: [] },
    { id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] },
    { id: "iluminacao_aclaramento", name: "Iluminação de aclaramento", category: "Iluminação", unit: "un", measurementType: "point", aliases: [] },
    { id: "sinalizacao_e1", name: "Sinalização E1", category: "Sinalizações do projeto", unit: "un", measurementType: "point", aliases: ["E1"] },
    { id: "sinalizacao_s1", name: "Sinalização S1", category: "Sinalizações do projeto", unit: "un", measurementType: "point", aliases: ["S1"] }
  ];
  const rows: LegendRow[] = [
    { legendId: "L1", text: "EXTINTOR PÓ ABC 4 KG", bbox: [.9, .1, .95, .11] },
    { legendId: "L2", text: "HIDRANTE SIMPLES", bbox: [.9, .12, .95, .13] },
    { legendId: "L3", text: "ROTA DE FUGA", bbox: [.9, .14, .95, .15] },
    { legendId: "L4", text: "ACIONADOR MANUAL", bbox: [.9, .16, .95, .17] },
    { legendId: "L5", text: "LUMINÁRIA DE EMERGÊNCIA", bbox: [.9, .18, .95, .19] }
  ];
  const vectorTile = (id: string, x: number, extra: Partial<VisionTile> = {}): VisionTile => ({
    id,
    path: `/tmp/${id}.png`,
    x: x - .01,
    y: .29,
    width: .03,
    height: .03,
    candidateBbox: bbox(x, .3),
    candidateKind: "point",
    detectionMethod: "vector_legend_match",
    matchMethod: "vector-match",
    legendMatchScore: .95,
    ...extra
  });
  const decision = (overrides: Partial<LegendRowDecision>): LegendRowDecision => ({
    itemId: undefined,
    confidence: 0,
    probability: 0,
    autoAccepted: false,
    alternatives: [],
    reason: "decisão de teste",
    outcome: "failed",
    ...overrides
  });
  const decisions = new Map<string, LegendRowDecision>([
    ["L1", decision({ itemId: "extintor_po_abc", confidence: .93, probability: .9, autoAccepted: true, outcome: "classified", alternatives: [{ itemId: "hidrante_simples", probability: .05 }] })],
    ["L2", decision({ itemId: "hidrante_simples", confidence: .9, probability: .88, autoAccepted: true, outcome: "classified" })],
    ["L3", decision({ confidence: .95, outcome: "manual_review", reason: "Jev encaminhou a linha para manual_review" })],
    ["L4", decision({ outcome: "failed", reason: "Falha ao consultar o Jev (HTTP 503)" })],
    ["L5", decision({ itemId: "iluminacao_aclaramento", confidence: .9, probability: .6, autoAccepted: false, outcome: "classified", alternatives: [{ itemId: "extintor_po_abc", probability: .2 }] })],
    ["code:S1", decision({ itemId: "sinalizacao_s1", confidence: .95, probability: .92, autoAccepted: true, outcome: "classified" })]
  ]);
  const page = { pageNumber: 1 };

  it("herda a classe, sugere, manda para revisão ou devolve ao fluxo por candidato conforme o resultado da linha", () => {
    const tiles = [
      vectorTile("v-l1", .1, { legendId: "L1" }),
      vectorTile("v-l1-weak", .15, { legendId: "L1", legendMatchScore: .6 }),
      vectorTile("v-l3", .2, { legendId: "L3" }),
      vectorTile("v-l4", .25, { legendId: "L4" }),
      vectorTile("v-l5", .3, { legendId: "L5" }),
      vectorTile("v-cluster", .35, { matchMethod: "layer-cluster", legendMatchScore: 0, clusterGroupId: "U1" }),
      vectorTile("v-missing", .4, { legendId: "L9" })
    ];
    const result = applyLegendDecisionsToTiles(page, tiles, decisions, { catalogItems: legendItems, rows });

    expect(result.remainingTiles.map((tile) => tile.id)).toEqual(["v-l4", "v-cluster", "v-missing"]);
    const inherited = result.candidates.find((candidate) => candidate.candidateId === "v-l1");
    expect(inherited).toMatchObject({
      itemId: "extintor_po_abc",
      source: "vector-legend",
      confidence: "alta",
      alternatives: [expect.objectContaining({ itemId: "hidrante_simples", confidence: "baixa" })],
      evidence: {
        source: "vector-legend",
        detectionMethod: "vector_legend_match",
        legendId: "L1",
        legendText: "EXTINTOR PÓ ABC 4 KG",
        legendMatchScore: .95,
        legendClassSource: "jev",
        confidenceScore: .9,
        reason: expect.stringContaining("Classe herdada da linha da legenda")
      }
    });
    // A weak geometric match keeps the class but lowers the score/band, so it is
    // counted only after human confirmation.
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-l1-weak")).toMatchObject({
      itemId: "extintor_po_abc",
      confidence: "media",
      evidence: { confidenceScore: .6 }
    });
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-l5")).toMatchObject({
      itemId: undefined,
      confidence: "baixa",
      alternatives: [expect.objectContaining({ itemId: "iluminacao_aclaramento", confidence: "media" }), expect.objectContaining({ itemId: "extintor_po_abc" })],
      evidence: { autoApproved: false, legendId: "L5", reason: expect.stringContaining("abaixo dos limiares") }
    });
    expect(result.reviewCandidates).toHaveLength(1);
    expect(result.reviewCandidates[0]).toMatchObject({
      candidateId: "v-l3",
      itemId: undefined,
      alternatives: [],
      source: "vector-legend",
      evidence: { jevChoice: "manual_review", legendId: "L3", autoApproved: false, reason: expect.stringContaining("manual_review") }
    });

    const base: PipelinePage = { pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], visionTiles: tiles };
    const output = applyVisionToCandidates([base], [...result.candidates, ...result.reviewCandidates]);
    expect(output.find((candidate) => candidate.candidateId === "v-l1")).toMatchObject({ status: "classified", selectedItemId: "extintor_po_abc" });
    expect(output.find((candidate) => candidate.candidateId === "v-l5")).toMatchObject({ status: "ambiguous", selectedItemId: undefined });
    expect(output.find((candidate) => candidate.candidateId === "v-l3")).toMatchObject({ status: "unclassified", evidence: { reason: expect.stringContaining("manual_review") } });
    expect(output.find((candidate) => candidate.candidateId === "v-l4")).toMatchObject({ status: "unclassified", evidence: { legendId: "L4", detectionMethod: "vector_legend_match" } });
    const findings = mergeFindings([], deduplicateVisionCandidates([...result.candidates]));
    expect(findings.map((finding) => finding.evidence.candidateId).sort()).toEqual(["v-l1", "v-l1-weak"]);
  });

  it("marca como ambígua a ocorrência cujo código vermelho contradiz a classe da linha", () => {
    const contradicted = vectorTile("v-l2-e1", .5, { legendId: "L2", anchorText: "E1", candidateFamily: "E" });
    const agreeing = vectorTile("v-s1", .55, { matchMethod: "red-text-code", legendMatchScore: 1, anchorText: "S1" });
    // The worker reports no link score for a code without a legend row; the
    // pseudo-row link is exact by construction.
    const unscored = vectorTile("v-s1-unscored", .6, { matchMethod: "red-text-code", legendMatchScore: undefined, anchorText: "S1" });
    const weaklyLinked = vectorTile("v-l2-prefix", .65, { matchMethod: "red-text-code", legendId: "L2", legendMatchScore: .7, anchorText: "HID-19" });
    const result = applyLegendDecisionsToTiles(page, [contradicted, agreeing, unscored, weaklyLinked], decisions, { catalogItems: legendItems, rows });
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-s1-unscored")).toMatchObject({
      itemId: "sinalizacao_s1",
      confidence: "alta",
      evidence: { legendId: "code:S1", confidenceScore: .92, reason: expect.stringContaining("vínculo exato pelo código") }
    });
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-s1-unscored")?.evidence).not.toHaveProperty("legendMatchScore");
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-l2-prefix")).toMatchObject({
      itemId: "hidrante_simples",
      confidence: "media",
      evidence: { legendId: "L2", legendMatchScore: .7, confidenceScore: .7 }
    });

    expect(result.candidates.find((candidate) => candidate.candidateId === "v-l2-e1")).toMatchObject({
      itemId: undefined,
      alternatives: expect.arrayContaining([
        expect.objectContaining({ itemId: "sinalizacao_e1" }),
        expect.objectContaining({ itemId: "hidrante_simples" })
      ]),
      evidence: { autoApproved: false, reason: expect.stringContaining("Divergência: código vetorial E1") }
    });
    expect(result.candidates.find((candidate) => candidate.candidateId === "v-s1")).toMatchObject({
      itemId: "sinalizacao_s1",
      confidence: "alta",
      evidence: { legendId: "code:S1", confidenceScore: .92 }
    });
  });

  it("agrupa códigos vermelhos sem linha em uma pseudo-linha por código", () => {
    const tiles = [
      vectorTile("c1", .1, { matchMethod: "red-text-code", anchorText: "S1" }),
      vectorTile("c2", .2, { matchMethod: "red-text-code", anchorText: "s 1", codeDescription: "  placa   de saída " }),
      vectorTile("c3", .3, { matchMethod: "red-text-code", anchorText: "HID-19" }),
      vectorTile("c4", .4, { matchMethod: "red-text-code", anchorText: "E5", legendId: "L1" }),
      { ...vectorTile("legacy", .5, { anchorText: "S1" }), detectionMethod: "project_code" as const },
      vectorTile("c5", .6, { matchMethod: "red-text-code", anchorText: "E9" })
    ];
    const pseudoRows = buildCodePseudoRows(tiles, ["code:E9"]);

    expect(pseudoRows.map(({ bbox: _bbox, ...row }) => row)).toEqual([
      { legendId: "code:S1", text: "Código de projeto S1 marcado na planta: placa de saída", code: "S1", kind: "code" },
      { legendId: "code:HID19", text: "Código de projeto HID-19 marcado na planta", code: "HID-19", kind: "code" }
    ]);
    // bbox = first occurrence, as [x0, y0, x1, y1].
    [.1, .3, .11, .31].forEach((value, index) => expect(pseudoRows[0].bbox[index]).toBeCloseTo(value));
    [.3, .3, .31, .31].forEach((value, index) => expect(pseudoRows[1].bbox[index]).toBeCloseTo(value));
    expect(tiles.map(legendRowIdForTile)).toEqual(["code:S1", "code:S1", "code:HID19", "L1", undefined, "code:E9"]);
  });

  it("escolhe um representante determinístico por grupo e ignora isolados", () => {
    const groupTile = (id: string, x: number, extra: Partial<VisionTile> = {}) => vectorTile(id, x, { matchMethod: "layer-cluster", legendMatchScore: 0, clusterGroupId: "U1", ...extra });
    const crowded = { ...groupTile("u1-a", .6), x: .6, y: .6, width: .04, height: .04, candidateBbox: bbox(.605, .605) };
    const neighbour = vectorTile("single", .63, { matchMethod: "layer-cluster", legendMatchScore: 0, singleton: true, clusterGroupId: "S", candidateBbox: bbox(.625, .625) });
    const tiles = [crowded, groupTile("u1-c", .2), groupTile("u1-b", .1), neighbour, groupTile("u2-a", .8, { clusterGroupId: "U2" }), groupTile("u1-l", .9, { legendId: "L1" })];
    const plans = planClusterRepresentatives({ pageNumber: 1, visionTiles: tiles });

    expect(plans).toHaveLength(1);
    expect(plans[0].clusterGroupId).toBe("U1");
    expect(plans[0].representative.id).toBe("u1-b");
    expect(plans[0].members.map((tile) => tile.id)).toEqual(["u1-a", "u1-c"]);
  });

  it("propaga classe, faixa e sugestões do representante e mantém o grupo sem classe quando ele fica sem decisão", () => {
    const members = [vectorTile("u1-a", .6, { clusterGroupId: "U1" }), vectorTile("u1-c", .7, { clusterGroupId: "U1" })];
    const representative = vectorTile("u1-b", .5, { clusterGroupId: "U1" });
    const groups = [{ pageNumber: 1, clusterGroupId: "U1", representative, members }];
    const repDecision: VisionCandidate = {
      ...candidate("u1-b", "iluminacao_aclaramento", "", .5, "Jev selecionou iluminação"),
      source: "jev",
      confidence: "alta",
      alternatives: [{ itemId: "extintor_po_abc", confidence: "baixa", reason: "Jev probability 0.050" }],
      evidence: { source: "jev", reason: "Jev selecionou iluminação", candidateId: "u1-b", tileId: "u1-b", confidenceScore: .82, jevChoice: "iluminacao_aclaramento" }
    };
    const classified = propagateClusterDecisions(groups, [repDecision], { source: "jev" });
    expect(classified.reviewCandidates).toEqual([]);
    expect(classified.candidates.map((item) => item.candidateId)).toEqual(["u1-a", "u1-c"]);
    expect(classified.candidates[0]).toMatchObject({
      itemId: "iluminacao_aclaramento",
      confidence: "media",
      source: "jev",
      bbox: members[0].candidateBbox,
      alternatives: [expect.objectContaining({ itemId: "extintor_po_abc" })],
      evidence: {
        clusterGroupId: "U1",
        propagatedFromCandidateId: "u1-b",
        confidenceScore: .65,
        candidateId: "u1-a",
        reason: expect.stringContaining("Classe propagada do representante do grupo U1 (u1-b) — 3 ocorrências semelhantes")
      }
    });

    const ambiguousDecision: VisionCandidate = { ...repDecision, itemId: undefined, confidence: "baixa", alternatives: [{ itemId: "iluminacao_aclaramento", confidence: "media", reason: "dúvida" }, { itemId: "extintor_po_abc", confidence: "media", reason: "dúvida" }] };
    const ambiguous = propagateClusterDecisions(groups, [ambiguousDecision], { source: "jev" });
    expect(ambiguous.candidates.every((item) => item.itemId === undefined && item.alternatives.length === 2)).toBe(true);

    const nothing = propagateClusterDecisions(groups, [], { source: "jev" });
    expect(nothing.candidates).toEqual([]);
    expect(nothing.reviewCandidates.map((item) => item.candidateId)).toEqual(["u1-a", "u1-c"]);
    expect(nothing.reviewCandidates[0]).toMatchObject({ itemId: undefined, alternatives: [], evidence: { propagatedFromCandidateId: "u1-b", autoApproved: false } });
  });

  it("não rebaixa a trilha vetorial quando o modelo visual não confirmou a área útil", () => {
    const tiles = [vectorTile("v-l1", .1, { legendId: "L1" }), { ...vectorTile("legacy", .5), detectionMethod: "pdf_vector_geometry" as const }];
    const unresolved: PipelinePage = { pageNumber: 1, widthPt: 100, heightPt: 100, rotation: 0, sheetType: "plan", name: "P1", text: "", excludedRegions: [], scopeApplied: false, visionTiles: tiles };
    const vector = applyLegendDecisionsToTiles(page, tiles, decisions, { catalogItems: legendItems, rows }).candidates;
    const legacyDecision = { ...candidate("legacy", "hidrante_simples", "", .5), source: "jev" as const, confidence: "alta" as const };
    const output = applyVisionToCandidates([unresolved], [...vector, legacyDecision]);
    expect(output.find((item) => item.candidateId === "v-l1")).toMatchObject({ status: "classified", selectedItemId: "extintor_po_abc" });
    expect(output.find((item) => item.candidateId === "legacy")).toMatchObject({ status: "unclassified", selectedItemId: undefined });
  });
});
