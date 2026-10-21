export class PlanvisionError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "PlanvisionError";
  }
}

const transientSystemCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN",
  "WORKER_TIMEOUT", "WORKER_PROCESS_FAILED", "AI_PROVIDER_NETWORK_ERROR"
]);

/** Only explicitly transient process/network errors are retried by BullMQ. */
export function isTransientAnalysisFailure(error: unknown): boolean {
  if (error instanceof PlanvisionError) {
    return error.details?.retryable === true || transientSystemCodes.has(error.code);
  }
  // Texto sem código só autoriza retry para status HTTP transitório do provedor.
  if (typeof error === "string") return /HTTP\s+(?:408|425|429|5\d\d)/i.test(error);
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof candidate.code === "string") {
    if (transientSystemCodes.has(candidate.code)) return true;
    return candidate.cause !== error && candidate.cause !== undefined ? isTransientAnalysisFailure(candidate.cause) : false;
  }
  if (typeof candidate.message === "string" && /HTTP\s+(?:408|425|429|5\d\d)/i.test(candidate.message)) return true;
  return candidate.cause !== error && candidate.cause !== undefined ? isTransientAnalysisFailure(candidate.cause) : false;
}
