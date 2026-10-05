import { describe, expect, it } from "vitest";
import type { AnalysisDossierEvent, AnalysisRecord } from "../src/domain/types";
import { buildDossierReflectionFacts } from "../src/application/dossier/reflection-facts";

const analysis: AnalysisRecord = {
  id: "analysis-test",
  name: "Análise de teste",
  originalFilename: "planta.pdf",
  inputSha256: "sha-test",
  status: "ready_for_review",
  progressStage: "Pronto para conferência",
  progressPercent: 100,
  requiresReview: true,
  catalogVersion: "catalog-1",
  createdAt: "2026-10-05T12:00:00.000Z",
  updatedAt: "2026-10-05T12:00:10.000Z",
  activeItemIds: [],
  summary: {
    totalFindings: 0,
    acceptedFindings: 0,
    pendingReview: 0,
    activeItems: 0,
    countedSheets: 1,
    unclassifiedCandidates: 0,
    ambiguousCandidates: 0,
    warnings: []
  }
};

function event(sequenceNumber: number, eventType: AnalysisDossierEvent["eventType"], payload: Record<string, unknown>): AnalysisDossierEvent {
  return {
    id: sequenceNumber,
    analysisId: analysis.id,
    sequenceNumber,
    eventType,
    payload,
    createdAt: new Date(Date.UTC(2026, 9, 5, 12, 0, sequenceNumber)).toISOString()
  };
}

describe("fatos da reflexão do dossiê", () => {
  it("limita contagens à janela de 25 revisões e inclui todas as fontes nos números citáveis", () => {
    const events: AnalysisDossierEvent[] = [
      event(1, "analysis_created", {}),
      event(2, "analysis_failed", { code: "old_attempt_failed" }),
      event(3, "pipeline_result_recorded", {
        provider: "jev",
        sheets: [{ sheetType: "plan" }],
        findings: [],
        candidates: [],
        warnings: []
      })
    ];

    for (let index = 0; index < 30; index += 1) {
      const isOutsideWindow = index < 5;
      events.push(event(4 + index, "human_review_action", {
        feedback: {
          action: isOutsideWindow ? "reject" : "accept",
          ...(isOutsideWindow ? { discardReasonCode: "wrong_class" } : {})
        }
      }));
    }

    const facts = buildDossierReflectionFacts(analysis, events);

    expect(facts.analysis.statusEventSequenceNumber).toBe(3);
    expect(facts.pipeline.evidenceSequenceNumber).toBe(3);
    expect(facts.humanReview).toMatchObject({
      actionCounts: { accept: 25 },
      discardReasonCounts: {},
      recordedActions: 25,
      historyInterpretation: "event_volume_not_net_state"
    });
    expect(facts.humanReview.recentActions).toHaveLength(25);
    expect(facts.evidenceSequenceNumbers).toEqual([3, ...Array.from({ length: 25 }, (_, index) => index + 9)]);
    expect(facts.evidenceBoundary).toContain("exclusivamente as últimas 25 ações human_review_action");
  });
});
