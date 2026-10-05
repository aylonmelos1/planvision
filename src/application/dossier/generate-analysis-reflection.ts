import { PlanvisionError } from "../../domain/errors";
import {
  AnalysisDossierEvent,
  AnalysisDossierReflection,
  AnalysisRecord,
  AnalysisRepository,
  DossierReflectionFacts
} from "../../domain/types";
import { buildDossierReflectionFacts } from "./reflection-facts";

export type DossierReflectionSettings = {
  enabled: boolean;
  baseUrl: string;
  apiKey?: string;
  model: string;
};
export type DossierReflectionGenerator = (settings: DossierReflectionSettings, facts: DossierReflectionFacts) => Promise<AnalysisDossierReflection>;

export async function generateAndRecordAnalysisReflection(
  repository: AnalysisRepository,
  analysis: AnalysisRecord,
  settings: DossierReflectionSettings,
  actorUserId: string | undefined,
  generate: DossierReflectionGenerator
): Promise<{ event: AnalysisDossierEvent; reused: boolean }> {
  const events = await repository.listAnalysisDossierEvents(analysis.id);
  const latest = events[events.length - 1];
  const previous = events[events.length - 2];
  if (
    latest?.eventType === "ai_reflection_generated" &&
    Number(latest.payload.basedOnSequenceNumber) === (previous?.sequenceNumber || 0)
  ) return { event: latest, reused: true };

  const reflection = await generate(settings, buildDossierReflectionFacts(analysis, events));
  let event: AnalysisDossierEvent;
  try {
    event = await repository.recordAnalysisDossierReflection(
      analysis.id,
      reflection,
      "muse",
      settings.model,
      latest?.sequenceNumber || 0,
      latest?.sequenceNumber || 0,
      actorUserId
    );
  } catch (error) {
    if (error instanceof PlanvisionError && error.code === "DOSSIER_REFLECTION_STALE") {
      const currentEvents = await repository.listAnalysisDossierEvents(analysis.id);
      const currentLatest = currentEvents[currentEvents.length - 1];
      const currentPrevious = currentEvents[currentEvents.length - 2];
      if (
        currentLatest?.eventType === "ai_reflection_generated" &&
        Number(currentLatest.payload.basedOnSequenceNumber) === (currentPrevious?.sequenceNumber || 0)
      ) return { event: currentLatest, reused: true };
    }
    throw error;
  }
  return { event, reused: false };
}

export function assertAnalysisCanBeReflected(analysis: AnalysisRecord): void {
  if (["queued", "inspecting", "detecting", "validating"].includes(analysis.status)) {
    throw new PlanvisionError("ANALYSIS_NOT_FINISHED", "A reflexão fica disponível quando o processamento terminar", 409);
  }
}
