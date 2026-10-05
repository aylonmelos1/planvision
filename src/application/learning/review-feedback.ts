import {
  ReviewFeedbackAction,
  ReviewFeedbackDraft,
  ReviewFeedbackFeatures,
  ReviewFeedbackLabel,
  ReviewFeedbackTarget,
  ReviewSnapshot,
  DiscardReasonCode
} from "../../domain/types";
import { describeCandidateObservation } from "../../domain/candidate-observation";

const featureKeys: Array<keyof ReviewFeedbackFeatures> = [
  "source", "candidateKind", "detectionMethod", "candidateFamily", "anchorText", "nearbyCodeTexts",
  "shapeDescription", "visualProfile", "expandedShapeDescription", "spatialTextRelations", "retrySpatialTextRelations",
  "colorSignal", "redRatio", "greenRatio", "visualEmbeddingMethod", "visualScoreType",
  "visualMatches", "visualMatchMargin", "visualSimilarity", "jevChoice", "modelConfidence",
  "confidenceScore", "jevSelectedAttempt", "jevAttempts", "alternatives"
];

function labelFor(action: ReviewFeedbackAction): ReviewFeedbackLabel {
  if (action === "reject" || action === "reject_candidate") return "false_positive";
  if (action === "move" || action === "resize") return "localization_corrected";
  if (action === "reclassify" || action === "classify_candidate") return "class_corrected";
  if (action === "add") return "manual_positive";
  return "class_confirmed";
}

function featureSnapshot(evidence: ReviewSnapshot["findings"][number]["evidence"], alternatives?: ReviewSnapshot["candidates"][number]["alternatives"]): ReviewFeedbackFeatures {
  const features: Record<string, unknown> = {};
  for (const key of featureKeys) {
    if (key === "alternatives") continue;
    const value = evidence[key as keyof typeof evidence];
    if (value !== undefined) features[key] = value;
  }
  if (alternatives?.length) features.alternatives = alternatives;
  return JSON.parse(JSON.stringify(features)) as ReviewFeedbackFeatures;
}

/** Build a labeled observation from the immutable before/after review snapshots. */
export function buildReviewFeedbackDraft(input: {
  action: ReviewFeedbackAction;
  targetType: ReviewFeedbackTarget;
  targetId: string;
  before: ReviewSnapshot;
  after: ReviewSnapshot;
  pageNumbersBySheetId?: Map<string, number>;
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
}): ReviewFeedbackDraft | undefined {
  const { action, before, after } = input;
  const beforeFinding = input.targetType === "finding"
    ? before.findings.find((finding) => finding.id === input.targetId)
    : undefined;
  const afterFinding = input.targetType === "finding"
    ? after.findings.find((finding) => finding.id === input.targetId)
    : undefined;
  const beforeCandidate = input.targetType === "candidate"
    ? before.candidates.find((candidate) => candidate.candidateId === input.targetId)
    : undefined;
  const afterCandidate = input.targetType === "candidate"
    ? after.candidates.find((candidate) => candidate.candidateId === input.targetId)
    : undefined;
  const linkedCandidateId = beforeFinding?.evidence.candidateId || afterFinding?.evidence.candidateId;
  const candidateId = input.targetType === "candidate" ? input.targetId : linkedCandidateId;
  const candidate = beforeCandidate || (candidateId
    ? before.candidates.find((entry) => entry.candidateId === candidateId)
    : undefined);
  const linkedFinding = beforeFinding || (candidateId
    ? before.findings.find((finding) => finding.evidence.candidateId === candidateId)
    : undefined);
  const finalFinding = afterFinding || (candidateId
    ? after.findings.find((finding) => finding.evidence.candidateId === candidateId)
    : undefined);
  const observedFinding = linkedFinding || finalFinding;
  const sourceEvidence = observedFinding?.evidence || candidate?.evidence || afterCandidate?.evidence || {};
  const beforeItemId = linkedFinding?.itemId || candidate?.selectedItemId || candidate?.alternatives[0]?.itemId;
  const afterItemId = finalFinding?.itemId || afterCandidate?.selectedItemId;
  const negative = action === "reject" || action === "reject_candidate";
  const beforeBbox = linkedFinding?.bbox || candidate?.bbox;
  const afterBbox = finalFinding?.bbox || afterCandidate?.bbox;
  const targetType: ReviewFeedbackTarget = candidateId ? "candidate" : "finding";
  const targetId = candidateId || input.targetId;
  const sheetId = linkedFinding?.sheetId || finalFinding?.sheetId || candidate?.sheetId || afterCandidate?.sheetId;

  if (!observedFinding && !candidate && !afterFinding && !afterCandidate) return undefined;
  return {
    action,
    targetType,
    targetId,
    sheetId,
    pageNumber: sheetId ? input.pageNumbersBySheetId?.get(sheetId) : undefined,
    findingId: finalFinding?.id || linkedFinding?.id,
    candidateId,
    label: labelFor(action),
    proposedItemId: beforeItemId,
    confirmedItemId: negative ? undefined : afterItemId,
    rejectedItemId: negative ? beforeItemId : undefined,
    discardReasonCode: negative ? input.discardReasonCode : undefined,
    discardReasonNote: negative ? input.discardReasonNote?.trim() || undefined : undefined,
    proposedBbox: beforeBbox,
    correctedBbox: afterBbox,
    features: {
      ...featureSnapshot(
        { ...sourceEvidence, source: sourceEvidence.source || observedFinding?.source },
        candidate?.alternatives
      ),
      observedDescription: describeCandidateObservation(sourceEvidence),
      observedDescriptionSource: sourceEvidence.visualProfile ? "local_geometry_muse_and_text" : "local_geometry_and_text"
    }
  };
}
