import { afterEach, describe, expect, it, vi } from "vitest";
import { generateDossierReflection } from "../src/adapters/ai/dossier-reflection";
import type { DossierReflectionFacts } from "../src/domain/types";

const settings = {
  enabled: true,
  baseUrl: "https://muse.test/v1",
  apiKey: "test-only",
  model: "muse-test"
};

const facts: DossierReflectionFacts = {
  analysis: {
    status: "ready_for_review",
    statusEventSequenceNumber: 1,
    catalogVersion: "test",
    provider: "jev",
    progressPercent: 100,
    summary: {
      totalFindings: 1,
      acceptedFindings: 0,
      pendingReview: 1,
      activeItems: 1,
      countedSheets: 1,
      unclassifiedCandidates: 0,
      ambiguousCandidates: 0
    }
  },
  pipeline: {
    evidenceSequenceNumber: 2,
    sheetTypes: { plan: 1 },
    findingConfidence: { media: 1 },
    autoApprovedFindings: 0,
    candidateStatuses: {},
    warningsCount: 0
  },
  humanReview: {
    actionCounts: {}, discardReasonCounts: {}, recordedActions: 0,
    historyInterpretation: "event_volume_not_net_state", recentActions: []
  },
  evidenceSequenceNumbers: [1, 2],
  evidenceBoundary: "Cite apenas eventos recebidos."
};

afterEach(() => vi.restoreAllMocks());

describe("reflexão do dossiê", () => {
  it("rejeita referências de evento que não fazem parte das evidências enviadas", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        summary: "Resumo com referência inventada.",
        observations: [],
        improvementOpportunities: [],
        limitations: [],
        sourceEventSequenceNumbers: [99]
      }) } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));

    await expect(generateDossierReflection(settings, facts)).rejects.toMatchObject({ code: "MUSE_REFLECTION_INVALID" });
  });

  it("não chama a API quando o Muse está desabilitado", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(generateDossierReflection({ ...settings, enabled: false }, facts))
      .rejects.toMatchObject({ code: "MUSE_REFLECTION_UNAVAILABLE" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
