const generatedCandidateWarning = /^\d+ candidato\(s\) (visuais ficaram sem classificação|têm classificações conflitantes)/;

/** Keep candidate warnings synchronized with the current review state. */
export function currentReviewWarnings(warnings: string[], unclassifiedCandidates: number, ambiguousCandidates: number): string[] {
  const result = warnings.filter((warning) => !generatedCandidateWarning.test(warning));
  if (unclassifiedCandidates > 0) result.push(`${unclassifiedCandidates} candidato(s) visuais ficaram sem classificação; confira-os na planta ampliada.`);
  if (ambiguousCandidates > 0) result.push(`${ambiguousCandidates} candidato(s) têm classificações conflitantes e não foram contabilizados automaticamente.`);
  return [...new Set(result)];
}
