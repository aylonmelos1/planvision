import { describe, expect, it } from "vitest";
import { applyVisionToCandidates, deduplicateVisionCandidates, mergeFindings, projectCodeFindings } from "../src/pipeline";
import { VisionCandidate } from "../src/muse";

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
