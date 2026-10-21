import type { AnalysisRecord, AnalysisRepository } from "../domain/types";

export const processingAnalysisStatuses = new Set<AnalysisRecord["status"]>(["queued", "inspecting", "detecting", "validating"]);

/** Enumerate in-flight analyses that have no live queue job, using the repository's existing cursor API. */
export async function findOrphanedAnalyses(
  repo: AnalysisRepository,
  hasLiveJob: (analysis: AnalysisRecord) => Promise<boolean>
): Promise<AnalysisRecord[]> {
  const orphaned: AnalysisRecord[] = [];
  let cursor: { id: string } | undefined;
  do {
    const page = await repo.listAnalysesPage({ limit: 200, ...(cursor ? { cursor } : {}) });
    for (const analysis of page.analyses) {
      if (!processingAnalysisStatuses.has(analysis.status)) continue;
      if (!(await hasLiveJob(analysis))) orphaned.push(analysis);
    }
    cursor = page.hasMore ? page.nextCursor : undefined;
  } while (cursor);
  return orphaned;
}
