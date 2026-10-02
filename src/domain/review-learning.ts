import { describeCandidateObservation } from "./candidate-observation";
import { HumanReviewedOccurrenceExample, ReviewFeedbackEvent } from "./types";

const positiveLabels = new Set<HumanReviewedOccurrenceExample["label"]>([
  "class_confirmed",
  "class_corrected",
  "localization_corrected",
  "manual_positive"
]);

/** Convert a current effective human decision into a compact textual example. */
export function toHumanReviewedOccurrenceExample(
  event: ReviewFeedbackEvent
): HumanReviewedOccurrenceExample | undefined {
  if (!event.effective || event.discarded || !event.confirmedItemId || !positiveLabels.has(event.label as HumanReviewedOccurrenceExample["label"])) {
    return undefined;
  }
  const description = event.features.observedDescription || describeCandidateObservation(event.features);
  if (!description) return undefined;

  const selectedAttempt = event.features.jevAttempts?.find((attempt) => attempt.attempt === event.features.jevSelectedAttempt)
    || event.features.jevAttempts?.at(-1);
  const jevDecision = event.features.jevChoice || selectedAttempt
    ? {
        choice: event.features.jevChoice,
        suggestedItemId: selectedAttempt?.suggestedItemId,
        selectedAttempt: event.features.jevSelectedAttempt || selectedAttempt?.attempt,
        modelConfidence: selectedAttempt?.modelConfidence ?? event.features.modelConfidence,
        classProbability: selectedAttempt?.probability,
        score: selectedAttempt?.score ?? event.features.confidenceScore
      }
    : undefined;

  return {
    id: event.id,
    itemId: event.confirmedItemId,
    description,
    candidateKind: event.features.candidateKind,
    candidateFamily: event.features.candidateFamily,
    anchorText: event.features.anchorText,
    label: event.label as HumanReviewedOccurrenceExample["label"],
    catalogVersion: event.catalogVersion,
    createdAt: event.createdAt,
    jevDecision
  };
}
