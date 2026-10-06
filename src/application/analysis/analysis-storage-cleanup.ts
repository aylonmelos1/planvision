import type { AnalysisRepository } from "../../domain/types";
import type { LoggerLike } from "../../infrastructure/logger";
import type { Storage } from "../../infrastructure/storage";

export async function cleanupDeletedAnalysisStorage(
  analysisId: string,
  dependencies: { repo: AnalysisRepository; storage: Storage; logger: LoggerLike; actorUserId?: string }
): Promise<boolean> {
  try {
    await dependencies.storage.deleteJobDir(analysisId);
    await dependencies.repo.completeAnalysisStorageCleanup(analysisId);
    dependencies.logger.info("analysis_storage_cleanup_completed", { analysisId });
    return true;
  } catch (error) {
    dependencies.logger.warn("analysis_storage_cleanup_failed", {
      analysisId,
      actorUserId: dependencies.actorUserId,
      errorName: error instanceof Error ? error.name : "UnknownError"
    });
    return false;
  }
}

export async function retryPendingAnalysisStorageCleanup(
  dependencies: { repo: AnalysisRepository; storage: Storage; logger: LoggerLike }
): Promise<void> {
  try {
    const pendingIds = await dependencies.repo.listPendingAnalysisStorageCleanup();
    for (const analysisId of pendingIds) {
      await cleanupDeletedAnalysisStorage(analysisId, dependencies);
    }
  } catch (error) {
    dependencies.logger.error("analysis_storage_cleanup_queue_failed", {
      errorName: error instanceof Error ? error.name : "UnknownError"
    });
  }
}
