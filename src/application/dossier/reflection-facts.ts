import { AnalysisDossierEvent, AnalysisRecord, DiscardReasonCode, DossierReflectionFacts, ReviewFeedbackAction } from "../../domain/types";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function countBy(rows: unknown[], key: string, allowed: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of rows) {
    const field = asRecord(value)?.[key];
    if (typeof field === "string" && allowed.includes(field)) counts[field] = (counts[field] || 0) + 1;
  }
  return counts;
}

const feedbackActions: readonly ReviewFeedbackAction[] = ["accept", "reject", "move", "resize", "reclassify", "classify_candidate", "reject_candidate", "add"];
const discardReasons: readonly DiscardReasonCode[] = ["not_security_item", "outside_plan_area", "duplicate", "detection_artifact", "wrong_class", "uncertain", "other"];
function safeItemId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : undefined;
}
function safeScore(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

/**
 * Build a low-sensitivity, evidence-bound context for an optional AI review.
 * It intentionally excludes uploaded text, OCR-derived observations, free-form notes, user IDs, filenames,
 * input hashes, crops, and model prompts/responses.
 */
export function buildDossierReflectionFacts(analysis: AnalysisRecord, events: AnalysisDossierEvent[]): DossierReflectionFacts {
  const pipeline = [...events].reverse().find((event) => event.eventType === "pipeline_result_recorded");
  // Choose the newest lifecycle transition, including a successful result. A
  // later retry must take precedence over an earlier failure event.
  const statusEvent = [...events].reverse().find((event) =>
    ["analysis_created", "pipeline_result_recorded", "analysis_approved", "analysis_failed"].includes(event.eventType)
  );
  const pipelinePayload = asRecord(pipeline?.payload);
  const sheets = Array.isArray(pipelinePayload?.sheets) ? pipelinePayload.sheets : [];
  const findings = Array.isArray(pipelinePayload?.findings) ? pipelinePayload.findings : [];
  const candidates = Array.isArray(pipelinePayload?.candidates) ? pipelinePayload.candidates : [];
  const autoApprovedFindings = findings.filter((value) => asRecord(asRecord(value)?.evidence)?.autoApproved === true).length;
  const actionCounts: Partial<Record<ReviewFeedbackAction, number>> = {};
  const discardReasonCounts: Partial<Record<DiscardReasonCode, number>> = {};
  const recentActions: DossierReflectionFacts["humanReview"]["recentActions"] = [];
  // Bound the facts sent to the model and make their aggregates traceable:
  // all human-review counts below use the same window cited as evidence.
  const reviewEvidenceEvents = events.filter((event) => event.eventType === "human_review_action").slice(-25);
  const recentReviewSequenceNumbers = new Set(reviewEvidenceEvents.map((event) => event.sequenceNumber));
  let recordedActions = 0;
  for (const event of reviewEvidenceEvents) {
    const feedback = asRecord(asRecord(event.payload)?.feedback);
    if (!feedback) continue;
    const action = feedback.action;
    if (typeof action === "string" && feedbackActions.includes(action as ReviewFeedbackAction)) {
      const allowedAction = action as ReviewFeedbackAction;
      actionCounts[allowedAction] = (actionCounts[allowedAction] || 0) + 1;
      recordedActions += 1;
      if (recentReviewSequenceNumbers.has(event.sequenceNumber)) {
        const reason = typeof feedback.discardReasonCode === "string" && discardReasons.includes(feedback.discardReasonCode as DiscardReasonCode)
          ? feedback.discardReasonCode as DiscardReasonCode
          : undefined;
        const features = asRecord(feedback.features);
        recentActions.push({
          sequenceNumber: event.sequenceNumber,
          action: allowedAction,
          discardReasonCode: reason,
          proposedItemId: safeItemId(feedback.proposedItemId),
          confirmedItemId: safeItemId(feedback.confirmedItemId),
          rejectedItemId: safeItemId(feedback.rejectedItemId),
          modelConfidence: safeScore(features?.modelConfidence),
          confidenceScore: safeScore(features?.confidenceScore)
        });
      }
    }
    const reason = feedback.discardReasonCode;
    if (typeof reason === "string" && discardReasons.includes(reason as DiscardReasonCode)) {
      const allowedReason = reason as DiscardReasonCode;
      discardReasonCounts[allowedReason] = (discardReasonCounts[allowedReason] || 0) + 1;
    }
  }
  const pipelineSequence = pipeline?.sequenceNumber;
  const statusSequence = statusEvent?.sequenceNumber;
  const evidenceSequenceNumbers = [...new Set([
    ...(typeof statusSequence === "number" ? [statusSequence] : []),
    ...(typeof pipelineSequence === "number" ? [pipelineSequence] : []),
    ...reviewEvidenceEvents.map((event) => event.sequenceNumber)
  ])];
  return {
    analysis: {
      status: analysis.status,
      statusEventSequenceNumber: statusSequence,
      catalogVersion: analysis.catalogVersion.slice(0, 100),
      provider: (analysis.provider || String(pipelinePayload?.provider || "não registrado")).slice(0, 100),
      progressPercent: analysis.progressPercent,
      summary: {
        totalFindings: analysis.summary.totalFindings,
        acceptedFindings: analysis.summary.acceptedFindings,
        pendingReview: analysis.summary.pendingReview,
        activeItems: analysis.summary.activeItems,
        countedSheets: analysis.summary.countedSheets,
        unclassifiedCandidates: analysis.summary.unclassifiedCandidates,
        ambiguousCandidates: analysis.summary.ambiguousCandidates
      }
    },
    pipeline: {
      evidenceSequenceNumber: pipelineSequence,
      sheetTypes: countBy(sheets, "sheetType", ["plan", "detail", "legend", "schedule", "unknown"]),
      findingConfidence: countBy(findings, "confidence", ["alta", "media", "baixa"]),
      autoApprovedFindings,
      candidateStatuses: countBy(candidates, "status", ["classified", "ambiguous", "unclassified", "rejected"]),
      warningsCount: Array.isArray(pipelinePayload?.warnings) ? pipelinePayload.warnings.length : 0
    },
    humanReview: { actionCounts, discardReasonCounts, recordedActions, historyInterpretation: "event_volume_not_net_state", recentActions },
    evidenceSequenceNumbers,
    evidenceBoundary: "Use somente esses contadores e eventos resumidos. actionCounts, discardReasonCounts, recordedActions e recentActions cobrem exclusivamente as últimas 25 ações human_review_action (ou todas, se houver menos); cada evento dessa janela está em evidenceSequenceNumbers. A janela pode incluir ações posteriormente desfeitas, então não a trate como estado líquido atual. sourceEventSequenceNumbers deve conter apenas números de evidenceSequenceNumbers. Não há verdade-terreno independente nesta sessão; não conclua que uma classificação está correta só por ter sido aprovada nem atribua causalidade sem evidência."
  };
}
