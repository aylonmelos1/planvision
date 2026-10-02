import type { Finding } from "./types";

/** Minimum evidence score for accepting an otherwise high-confidence finding automatically. */
export const AUTO_APPROVE_MIN_CONFIDENCE_SCORE = 0.75;

export function qualifiesForAutomaticApproval(
  finding: Pick<Finding, "confidence" | "evidence">
): boolean {
  return finding.confidence === "alta"
    && typeof finding.evidence.confidenceScore === "number"
    && Number.isFinite(finding.evidence.confidenceScore)
    && finding.evidence.confidenceScore >= AUTO_APPROVE_MIN_CONFIDENCE_SCORE;
}
