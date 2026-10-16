import { describe, expect, it } from "vitest";
import { assertNoProjectSplitLeakage, evaluateDossierAgainstReference, evaluationMarkdown, maximumWeightAssignment, summarizeEvaluationRuns, type ReferenceEvaluation } from "../src/application/evaluation/reference-benchmark";

const inputSha256 = "a".repeat(64);
const bbox = (x: number, y: number, width = 0.04, height = 0.04) => ({ x, y, width, height, coordinateSpace: "normalized" as const });

const dossier = {
  analysis: { inputSha256, catalogVersion: "catalog-1" },
  events: [{
    eventType: "pipeline_result_recorded",
    payload: {
      sheets: [{ pageNumber: 1 }, { pageNumber: 2 }],
      candidates: [
        { pageNumber: 1, candidateId: "candidate-a", bbox: bbox(0.1, 0.1), status: "classified", selectedItemId: "item-a", evidence: { candidateId: "candidate-a", source: "jev", detectionMethod: "pdf_vector_geometry" } },
        { pageNumber: 1, candidateId: "candidate-fp", bbox: bbox(0.8, 0.8), status: "unclassified", evidence: { candidateId: "candidate-fp", source: "vector", detectionMethod: "safety_color" } }
      ],
      findings: [{ pageNumber: 1, itemId: "item-a", bbox: bbox(0.1, 0.1), confidence: "alta", reviewStatus: "accepted", evidence: { candidateId: "candidate-a", confidenceScore: 0.92, autoApproved: true, source: "jev", detectionMethod: "pdf_vector_geometry" } }]
    }
  }]
};

const reference = {
  schemaVersion: "planvision.reference-set.v1",
  datasetId: "example-regression-1",
  projectGroup: "example-project",
  split: "development",
  inputSha256,
  catalogVersion: "catalog-1",
  protocolVersion: "annotation-v1",
  adjudicated: true,
  annotatedAt: "2026-10-05T12:00:00Z",
  pages: [
    { pageNumber: 1, reviewedAllCountableArea: true, occurrences: [
      { id: "truth-a", itemId: "item-a", bbox: bbox(0.1, 0.1) },
      { id: "truth-b", itemId: "item-b", bbox: bbox(0.3, 0.3) }
    ] },
    { pageNumber: 2, reviewedAllCountableArea: true, occurrences: [] }
  ]
};

describe("benchmark por referência humana", () => {
  it("separa localização, classe correta, alta confiança e autoaprovação", () => {
    const result = evaluateDossierAgainstReference({ runId: "run-1", track: "candidate-pipeline", dossier, reference });
    expect(result.coverage).toMatchObject({ pages: 2, referenceOccurrences: 2, predictions: 2, candidates: 2, findings: 1 });
    expect(result.detection).toMatchObject({ truePositive: 1, falsePositive: 1, falseNegative: 1, precision: 0.5, recall: 0.5 });
    expect(result.classification).toMatchObject({ localizedMatches: 1, correctClass: 1, accuracyWhenLocalized: 1, precision: 0.5, recall: 0.5 });
    expect(result.highConfidence).toMatchObject({ correctClassPredictions: 1, recall: 0.5 });
    expect(result.automaticApproval).toMatchObject({ autoApprovedPredictions: 1, correctClassAutoApproved: 1, precision: 1, recall: 0.5 });
    expect(result.byClass["item-a"]).toMatchObject({ truePositive: 1, falsePositive: 0, falseNegative: 0 });
    expect(result.byClass["item-b"]).toMatchObject({ truePositive: 0, falseNegative: 1 });
    expect(result.byDetectionMethod["pdf_vector_geometry"]).toMatchObject({ predictions: 1, localized: 1 });
    expect(result.byClassificationSource.jev).toMatchObject({ predictions: 1, correctClass: 1 });
  });

  it("mede espera, execução, relatórios e durações instrumentadas por etapa", () => {
    const timedDossier = {
      analysis: dossier.analysis,
      events: [
        { eventType: "analysis_created", createdAt: "2026-10-05T12:00:00.000Z", payload: {} },
        { eventType: "analysis_execution_started", createdAt: "2026-10-05T12:00:02.000Z", payload: {} },
        {
          ...dossier.events[0],
          createdAt: "2026-10-05T12:00:05.000Z",
          payload: {
            ...dossier.events[0].payload,
            provenance: { execution: { stageDurationsMs: { pageSegmentation: 640, jevClassification: 3100 }, stageFailures: { pageSegmentation: 1 } } }
          }
        },
        { eventType: "reports_generated", createdAt: "2026-10-05T12:00:07.000Z", payload: { durationMs: 1200 } }
      ]
    };
    const result = evaluateDossierAgainstReference({ runId: "timed-run", track: "candidate", dossier: timedDossier, reference });
    expect(result.operation).toMatchObject({
      status: "completed", queueWaitMs: 2000, executionMs: 3000, reportGenerationMs: 1200,
      resultToReportsMs: 2000, endToEndMs: 5000,
      stageDurationsMs: { pageSegmentation: 640, jevClassification: 3100 },
      stageFailures: { pageSegmentation: 1 }
    });
    expect(evaluationMarkdown([result])).toContain("Operação por etapa");
    expect(evaluationMarkdown([result])).toContain("pageSegmentation | 1 | 640 | 640 | 640 | 1");
  });

  it("distingue a média macro por execução das métricas micro agregadas e informa a cobertura de projetos", () => {
    const template = evaluateDossierAgainstReference({ runId: "template", track: "candidate", dossier, reference }) as ReferenceEvaluation;
    const smallProject: ReferenceEvaluation = {
      ...structuredClone(template),
      runId: "small-project",
      projectGroup: "project-small",
      inputSha256: "b".repeat(64),
      coverage: { ...template.coverage, referenceOccurrences: 1, predictions: 1 },
      detection: { truePositive: 1, falsePositive: 0, falseNegative: 0, precision: 1, recall: 1, f1: 1 },
      classification: { localizedMatches: 1, correctClass: 1, accuracyWhenLocalized: 1, precision: 1, recall: 1, f1: 1 },
      highConfidence: { correctClassPredictions: 1, recall: 1 },
      automaticApproval: { autoApprovedPredictions: 1, correctClassAutoApproved: 1, precision: 1, recall: 1 },
      byClass: { "item-a": {
        truePositive: 1, falsePositive: 0, falseNegative: 0, precision: 1, recall: 1, f1: 1, referenceCount: 1,
        highConfidenceCorrectPredictions: 1, highConfidenceRecall: 1, autoApprovedPredictions: 1,
        correctClassAutoApproved: 1, autoApprovalPrecision: 1, autoApprovalRecall: 1
      } }
    };
    const largerProject: ReferenceEvaluation = {
      ...structuredClone(template),
      runId: "larger-project",
      projectGroup: "project-larger",
      inputSha256: "c".repeat(64),
      coverage: { ...template.coverage, referenceOccurrences: 9, predictions: 8 },
      detection: { truePositive: 0, falsePositive: 8, falseNegative: 9, precision: 0, recall: 0, f1: 0 },
      classification: { localizedMatches: 0, correctClass: 0, accuracyWhenLocalized: 0, precision: 0, recall: 0, f1: 0 },
      highConfidence: { correctClassPredictions: 0, recall: 0 },
      automaticApproval: { autoApprovedPredictions: 2, correctClassAutoApproved: 0, precision: 0, recall: 0 },
      byClass: { "item-a": {
        truePositive: 0, falsePositive: 8, falseNegative: 9, precision: 0, recall: 0, f1: 0, referenceCount: 9,
        highConfidenceCorrectPredictions: 0, highConfidenceRecall: 0, autoApprovedPredictions: 2,
        correctClassAutoApproved: 0, autoApprovalPrecision: 0, autoApprovalRecall: 0
      } }
    };

    const [summary] = summarizeEvaluationRuns([smallProject, largerProject]);
    expect(summary).toMatchObject({
      projectGroups: 2,
      inputPdfs: 2,
      detectionPrecisionMean: 0.5,
      detectionRecallMean: 0.5,
      pooledDetection: { truePositive: 1, falsePositive: 8, falseNegative: 9, precision: 1 / 9, recall: 0.1 },
      pooledClassification: { truePositive: 1, falsePositive: 8, falseNegative: 9, precision: 1 / 9, recall: 0.1 },
      pooledHighConfidence: { correctClassPredictions: 1, referenceOccurrences: 10, recall: 0.1 },
      pooledAutomaticApproval: { autoApprovedPredictions: 3, correctClassAutoApproved: 1, referenceOccurrences: 10, precision: 1 / 3, recall: 0.1 },
      pooledByClass: { "item-a": {
        truePositive: 1, falsePositive: 8, falseNegative: 9, precision: 1 / 9, recall: 0.1, referenceCount: 10,
        highConfidenceCorrectPredictions: 1, highConfidenceRecall: 0.1, autoApprovedPredictions: 3,
        correctClassAutoApproved: 1, autoApprovalPrecision: 1 / 3, autoApprovalRecall: 0.1
      } }
    });
    expect(summary.pooledByClass["item-a"].f1).toBeCloseTo(2 / 19);
    const markdown = evaluationMarkdown([smallProject, largerProject]);
    expect(markdown).toContain("médias macro");
    expect(markdown).toContain("Métricas micro agregadas");
    expect(markdown).toContain("Métricas micro por classe");
    expect(markdown).toContain("11.1%");
  });

  it("inclui execução falha sem resultado como ocorrências não detectadas e registra a etapa", () => {
    const failedDossier = {
      analysis: dossier.analysis,
      events: [
        { eventType: "analysis_created", createdAt: "2026-10-05T12:00:00.000Z", payload: {} },
        { ...dossier.events[0], createdAt: "2026-10-05T12:00:00.500Z" },
        { eventType: "analysis_execution_started", createdAt: "2026-10-05T12:00:01.000Z", payload: {} },
        {
          eventType: "analysis_failed", createdAt: "2026-10-05T12:00:03.000Z",
          payload: { code: "ANALYSIS_FAILED", failedAtStage: "Jev aguardando resposta na prancha 2", lastProgressPercent: 44 }
        }
      ]
    };
    const result = evaluateDossierAgainstReference({ runId: "failed-run", track: "candidate", dossier: failedDossier, reference });
    expect(result.operation).toMatchObject({
      status: "failed", queueWaitMs: 1000, executionMs: 2000, endToEndMs: 3000,
      failureCode: "ANALYSIS_FAILED", failureStage: "Jev aguardando resposta na prancha 2"
    });
    expect(result.coverage).toMatchObject({ pages: 2, predictions: 0, candidates: 0, findings: 0 });
    expect(result.detection).toMatchObject({ truePositive: 0, falsePositive: 0, falseNegative: 2, recall: 0 });
  });

  it("pareia ocorrências uma a uma para não contar uma caixa repetida como dois acertos", () => {
    const duplicateDossier = structuredClone(dossier);
    const payload = duplicateDossier.events[0].payload;
    payload.candidates.push({ pageNumber: 1, candidateId: "candidate-a-duplicate", bbox: bbox(0.1, 0.1), status: "unclassified", evidence: { candidateId: "candidate-a-duplicate", source: "vector", detectionMethod: "pdf_vector_geometry" } });
    const result = evaluateDossierAgainstReference({ runId: "run-duplicate", track: "candidate-pipeline", dossier: duplicateDossier, reference });
    expect(result.detection.truePositive).toBe(1);
    expect(result.detection.falsePositive).toBe(2);
  });

  it("prioriza o máximo de pares válidos antes de melhorar o IoU total", () => {
    const size = 10;
    const weights = Array.from({ length: size }, () => Array(size).fill(0));
    for (let index = 0; index < size - 1; index += 1) {
      weights[index][index] = size + 1 + 0.99;
      weights[index][index + 1] = size + 1 + 0.51;
    }
    weights[size - 1][0] = size + 1 + 0.51;
    const assignment = maximumWeightAssignment(weights);
    expect(assignment).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 0]);
  });

  it("recusa hash, versão de catálogo ou cobertura de páginas incompatíveis", () => {
    expect(() => evaluateDossierAgainstReference({
      runId: "bad-hash", track: "candidate", dossier: { ...dossier, analysis: { inputSha256: "b".repeat(64), catalogVersion: "catalog-1" } }, reference
    })).toThrow(/SHA-256/);
    expect(() => evaluateDossierAgainstReference({
      runId: "bad-catalog", track: "candidate", dossier: { ...dossier, analysis: { inputSha256, catalogVersion: "catalog-2" } }, reference
    })).toThrow(/catálogo/);
    const missingNegativePage = { ...reference, pages: reference.pages.slice(0, 1) };
    expect(() => evaluateDossierAgainstReference({ runId: "missing-page", track: "candidate", dossier, reference: missingNegativePage })).toThrow(/todas as páginas/);
  });

  it("separa acerto de localização de erro de classe e bloqueia vazamento entre partições", () => {
    const wrongClass = structuredClone(dossier);
    wrongClass.events[0].payload.findings[0].itemId = "item-c";
    const result = evaluateDossierAgainstReference({ runId: "wrong-class", track: "candidate", dossier: wrongClass, reference });
    expect(result.detection.truePositive).toBe(1);
    expect(result.classification.correctClass).toBe(0);
    expect(result.classification.accuracyWhenLocalized).toBe(0);
    expect(() => assertNoProjectSplitLeakage([
      { projectGroup: "same-project", inputSha256: "a".repeat(64), split: "development" },
      { projectGroup: "same-project", inputSha256: "b".repeat(64), split: "independent_test" }
    ])).toThrow(/Vazamento de projeto/);
    expect(() => assertNoProjectSplitLeakage([
      { projectGroup: "renamed-group-a", inputSha256: "a".repeat(64), split: "development" },
      { projectGroup: "renamed-group-b", inputSha256: "a".repeat(64), split: "independent_test" }
    ])).toThrow(/Vazamento do mesmo PDF/);
  });

  it("sinaliza linha de legenda mapeada para a classe errada e calcula o erro de contagem por classe", () => {
    const legendReference = {
      ...reference,
      pages: [
        { pageNumber: 1, reviewedAllCountableArea: true, occurrences: [
          { id: "t1", itemId: "item-a", bbox: bbox(0.1, 0.1) },
          { id: "t2", itemId: "item-a", bbox: bbox(0.2, 0.1) },
          { id: "t3", itemId: "item-b", bbox: bbox(0.3, 0.3) },
          { id: "t4", itemId: "item-b", bbox: bbox(0.4, 0.3) }
        ] },
        { pageNumber: 2, reviewedAllCountableArea: true, occurrences: [] }
      ]
    };
    const finding = (id: string, x: number, y: number, itemId: string, legendId: string, legendText: string) => ({
      pageNumber: 1, itemId, bbox: bbox(x, y), confidence: "alta", reviewStatus: "accepted",
      evidence: { candidateId: id, confidenceScore: 0.9, source: "vector-legend", detectionMethod: "vector_legend_match", legendId, legendText }
    });
    const legendDossier = {
      analysis: dossier.analysis,
      events: [{ eventType: "pipeline_result_recorded", payload: {
        sheets: [{ pageNumber: 1 }, { pageNumber: 2 }],
        candidates: [],
        findings: [
          finding("c1", 0.1, 0.1, "item-a", "row-1", "Extintor"),
          finding("c2", 0.2, 0.1, "item-a", "row-1", "Extintor"),
          // row-2 truly is item-b but was mapped to item-a.
          finding("c3", 0.3, 0.3, "item-a", "row-2", "Hidrante"),
          finding("c4", 0.4, 0.3, "item-a", "row-2", "Hidrante")
        ]
      } }]
    };
    const result = evaluateDossierAgainstReference({ runId: "legend", track: "vector-legend", dossier: legendDossier, reference: legendReference });
    expect(result.byDetectionMethod.vector_legend_match).toMatchObject({ predictions: 4, localized: 4 });
    expect(result.byClassificationSource["vector-legend"]).toMatchObject({ predictions: 4, correctClass: 2 });
    expect(result.byLegendRow?.["row-1"]).toMatchObject({ legendText: "Extintor", predictions: 2, matched: 2, correctClass: 2, assignedItemId: "item-a", dominantTrueItemId: "item-a", suspectedWrongClass: false });
    expect(result.byLegendRow?.["row-2"]).toMatchObject({ legendText: "Hidrante", predictions: 2, matched: 2, correctClass: 0, precision: 1, classPrecision: 0, assignedItemId: "item-a", dominantTrueItemId: "item-b", dominantTrueItemShare: 1, suspectedWrongClass: true });
    expect(result.countAccuracy.byClass["item-a"]).toMatchObject({ referenceCount: 2, predictedCount: 4, delta: 2, absoluteError: 2, percentError: 1 });
    expect(result.countAccuracy.byClass["item-b"]).toMatchObject({ referenceCount: 2, predictedCount: 0, delta: -2, percentError: 1 });
    expect(result.countAccuracy.total).toMatchObject({ referenceCount: 4, predictedCount: 4, absoluteError: 0 });
    expect(result.countAccuracy.weightedPercentError).toBe(1);
    const markdown = evaluationMarkdown([result]);
    expect(markdown).toContain("Por linha de legenda");
    expect(markdown).toContain("| row-2 | Hidrante | 2 | 2 | 100.0% | item-a | item-b (100.0%) | SIM |");
    expect(markdown).toContain("Acurácia de contagem por classe");
  });

  it("omite byLegendRow quando nenhuma previsão tem legendId, mas sempre informa a contagem", () => {
    const result = evaluateDossierAgainstReference({ runId: "no-legend", track: "candidate", dossier, reference });
    expect(result.byLegendRow).toBeUndefined();
    expect(evaluationMarkdown([result])).not.toContain("Por linha de legenda");
    expect(result.countAccuracy.byClass["item-a"]).toMatchObject({ referenceCount: 1, predictedCount: 1, absoluteError: 0, percentError: 0 });
    expect(result.countAccuracy.byClass["item-b"]).toMatchObject({ referenceCount: 1, predictedCount: 0, percentError: 1 });
  });
});
