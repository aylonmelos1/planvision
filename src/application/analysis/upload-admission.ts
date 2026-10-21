import { PlanvisionError } from "../../domain/errors";

type ActiveAnalysisCounter = () => Promise<number>;

export type UploadAdmissionLease = {
  releaseUpload(): void;
  releaseActiveAnalysis(): void;
  release(): void;
};

export class UploadAdmission {
  private readonly activeUploads = new Map<string, number>();
  private readonly activeAnalysisReservations = new Map<string, number>();
  private readonly admissionTails = new Map<string, Promise<void>>();

  async reserve(
    userId: string,
    limits: { concurrentUploads: number; activeAnalyses: number },
    countActiveAnalyses: ActiveAnalysisCounter
  ): Promise<UploadAdmissionLease> {
    const concurrentUploads = this.activeUploads.get(userId) || 0;
    if (concurrentUploads >= limits.concurrentUploads) {
      throw new PlanvisionError("UPLOAD_CONCURRENCY_LIMIT", "Você já tem o número máximo de uploads em andamento. Aguarde o envio atual terminar.", 429);
    }
    this.activeUploads.set(userId, concurrentUploads + 1);

    try {
      await this.withAdmissionLock(userId, async () => {
        const activeAnalyses = await countActiveAnalyses();
        const reservedAnalyses = this.activeAnalysisReservations.get(userId) || 0;
        if (activeAnalyses + reservedAnalyses >= limits.activeAnalyses) {
          throw new PlanvisionError("ACTIVE_ANALYSIS_LIMIT", "Você atingiu o limite de análises abertas. Conclua ou revise uma análise antes de enviar outra.", 429);
        }
        this.activeAnalysisReservations.set(userId, reservedAnalyses + 1);
      });
    } catch (error) {
      this.decrement(this.activeUploads, userId);
      throw error;
    }

    let uploadReleased = false;
    let activeAnalysisReleased = false;
    const releaseUpload = (): void => {
      if (uploadReleased) return;
      uploadReleased = true;
      this.decrement(this.activeUploads, userId);
    };
    const releaseActiveAnalysis = (): void => {
      if (activeAnalysisReleased) return;
      activeAnalysisReleased = true;
      this.decrement(this.activeAnalysisReservations, userId);
    };
    return { releaseUpload, releaseActiveAnalysis, release: () => { releaseUpload(); releaseActiveAnalysis(); } };
  }

  private async withAdmissionLock<T>(userId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissionTails.get(userId) || Promise.resolve();
    let unlock = (): void => undefined;
    const current = new Promise<void>((resolve) => { unlock = resolve; });
    this.admissionTails.set(userId, current);
    await previous;
    try {
      return await operation();
    } finally {
      unlock();
      if (this.admissionTails.get(userId) === current) this.admissionTails.delete(userId);
    }
  }

  private decrement(map: Map<string, number>, userId: string): void {
    const current = map.get(userId) || 0;
    if (current <= 1) map.delete(userId);
    else map.set(userId, current - 1);
  }
}
