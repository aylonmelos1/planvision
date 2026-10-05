import { describeCandidateObservation } from "./candidate-observation";
import { HumanReviewedOccurrenceExample, HumanReviewedRejectionExample, ReviewFeedbackEvent } from "./types";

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

const usableRejectionReasons = new Set<HumanReviewedRejectionExample["reason"]>([
  "not_security_item",
  "outside_plan_area",
  "detection_artifact"
]);

/** Only explicit, effective rejection labels become counterexamples for Jev. */
export function toHumanReviewedRejectionExample(
  event: ReviewFeedbackEvent
): HumanReviewedRejectionExample | undefined {
  if (
    !event.effective ||
    event.discarded ||
    event.label !== "false_positive" ||
    !["reject", "reject_candidate"].includes(event.action) ||
    !event.discardReasonCode ||
    !usableRejectionReasons.has(event.discardReasonCode as HumanReviewedRejectionExample["reason"])
  ) return undefined;
  const description = event.features.observedDescription || describeCandidateObservation(event.features);
  if (!description) return undefined;
  return {
    description: description.slice(0, 800),
    reason: event.discardReasonCode as HumanReviewedRejectionExample["reason"],
    candidateKind: event.features.candidateKind,
    candidateFamily: event.features.candidateFamily
  };
}
