import { randomUUID } from "node:crypto";
import path from "node:path";
import { Job, Queue, UnrecoverableError, Worker } from "bullmq";
import IORedis from "ioredis";
import { AppConfig } from "../config/index";
import { isTransientAnalysisFailure, PlanvisionError } from "../domain/errors";
import { appendAnalysisTraceEvent } from "./logger";
import { runAnalysis } from "../application/analysis/pipeline";
import { AnalysisRepository, Catalog } from "../domain/types";
import { Storage } from "./storage";
import { findOrphanedAnalyses, processingAnalysisStatuses } from "./queue-recovery";
import { captureQueueException } from "./error-tracking";
import { currentObservabilityContext, runWithObservabilityContext } from "./observability-context";
import { recordAnalysisFinal, setQueueDepth } from "./observability-metrics";
import { cleanupStorageRetention } from "../application/analysis/storage-retention";

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

const queueName = "planvision-analysis";
const orphanRecoveryLockKey = "planvision-analysis:orphan-reconciliation-lock";
const orphanRecoveryCounterPrefix = "planvision-analysis:orphan-recovery";
const storageRetentionLockKey = "planvision-storage-retention-lock";

type QueueFailureOrigin = "worker" | "startup_reconciliation";

function safeQueueMessage(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value || "erro desconhecido");
  return message
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/(MUSE_API_KEY|GEMINI_API_KEY|DATABASE_URL|REDIS_URL)\s*[=:]\s*[^\s"']+/gi, "$1=<redacted>")
    .slice(0, 400);
}

function analysisIdFromJob(job: Job | undefined): string | undefined {
  const data = job?.data as Record<string, unknown> | undefined;
  return typeof data?.analysisId === "string" ? data.analysisId : undefined;
}

function executionAttemptFromJob(job: Job | undefined): number {
  const data = job?.data as Record<string, unknown> | undefined;
  if (data && Number.isInteger(data.executionAttempt) && Number(data.executionAttempt) >= 0) return Number(data.executionAttempt);
  const suffix = String(job?.id || "").match(/-attempt-(\d+)$/);
  return suffix ? Number(suffix[1]) : 0;
}

function executionJobId(analysisId: string, executionAttempt: number): string {
  return `${analysisId}-attempt-${executionAttempt}`;
}

export function analysisQueueJobOptions(config: Pick<AppConfig, "queueMaxAttempts" | "queueBackoffMs">) {
  return {
    attempts: config.queueMaxAttempts,
    backoff: { type: "exponential" as const, delay: config.queueBackoffMs },
    removeOnComplete: 100,
    removeOnFail: 100
  };
}

export function queueProcessingError(error: unknown): Error {
  if (isTransientAnalysisFailure(error)) return error instanceof Error ? error : new Error(String(error));
  return new UnrecoverableError(error instanceof Error ? error.message : String(error || "Falha determinística na análise"));
}

export function shouldRetryQueueFailure(error: unknown, attemptsMade: number, attemptsAllowed: number): boolean {
  return isTransientAnalysisFailure(error) && attemptsMade < attemptsAllowed;
}

export function queueRetryDelay(backoffMs: number, attemptsMade: number): number {
  return backoffMs * (2 ** Math.max(0, attemptsMade - 1));
}

async function persistQueueEvent(
  storage: Storage,
  analysisId: string,
  level: "info" | "warn" | "error",
  event: string,
  context: Record<string, unknown>,
  logger: LoggerLike
): Promise<void> {
  try {
    await appendAnalysisTraceEvent(storage, analysisId, level, event, context);
  } catch (error) {
    logger.warn("queue_trace_persist_failed", {
      analysisId,
      sourceEvent: event,
      message: safeQueueMessage(error)
    });
  }
}

export type AnalysisDispatcher = {
  enqueue: (analysisId: string, executionAttempt?: number) => Promise<void>;
  prepareRetry: (analysisId: string, nextExecutionAttempt: number) => Promise<void>;
  checkReady: () => Promise<void>;
  close: () => Promise<void>;
};

async function runAnalysisWithHeartbeat(
  analysisId: string,
  repo: AnalysisRepository,
  storage: Storage,
  catalog: Catalog,
  config: AppConfig,
  logger: LoggerLike,
  executionAttempt: number,
  context: Record<string, unknown>,
  propagateFailures = false
): Promise<void> {
  const startedAt = Date.now();
  const observabilityContext = {
    requestId: typeof context.requestId === "string" ? context.requestId : currentObservabilityContext()?.requestId || randomUUID(),
    analysisId,
    executionAttempt,
    aiUsagePricing: config.aiUsagePricing,
    repository: repo,
    logger
  };
  await runWithObservabilityContext(observabilityContext, async () => {
  const heartbeat = setInterval(() => {
    void repo.getAnalysis(analysisId)
      .then((analysis) => {
        const heartbeatContext = {
          ...context,
          analysisId,
          status: analysis?.status || "not_found",
          stage: analysis?.progressStage,
          progressPercent: analysis?.progressPercent
        };
        logger.info("analysis_worker_heartbeat", heartbeatContext);
        return persistQueueEvent(storage, analysisId, "info", "analysis_worker_heartbeat", heartbeatContext, logger);
      })
      .catch((error) => logger.warn("analysis_worker_heartbeat_failed", {
        ...context,
        analysisId,
        message: safeQueueMessage(error)
      }));
  }, 10_000);
  heartbeat.unref?.();
  try {
    await runAnalysis(analysisId, repo, storage, catalog, config, logger, executionAttempt, { propagateFailures });
  } finally {
    clearInterval(heartbeat);
    try {
      const analysis = await repo.getAnalysis(analysisId);
      if (analysis && ["ready_for_review", "approved", "failed"].includes(analysis.status)) {
        recordAnalysisFinal(analysisId, analysis.status, Date.now() - startedAt);
      }
    } catch (error) {
      logger.warn("analysis_metrics_status_lookup_failed", { analysisId, executionAttempt, message: safeQueueMessage(error) });
    }
  }
  });
}

export async function createDispatcher(
  repo: AnalysisRepository,
  storage: Storage,
  catalog: Catalog,
  config: AppConfig,
  logger: LoggerLike,
  getRuntimeConfig: () => Promise<AppConfig> = async () => config
): Promise<AnalysisDispatcher> {
  if (!config.redisUrl || !config.databaseUrl) {
    // No modo direto não há fila Redis nem varredura de análises órfãs; em produção, B exige Redis.
    logger.info("queue_disabled", {
      reason: !config.redisUrl ? "REDIS_URL não configurada" : "DATABASE_URL não configurada",
      execution: "direct"
    });
    if (config.redisUrl && !config.databaseUrl) {
      logger.warn("redis_without_database", "REDIS_URL ignorada: sem DATABASE_URL, as análises ficam em memória e não podem sobreviver a reinicializações");
    }
    const runningAttempts = new Map<string, number>();
    const runLocalRetention = async (): Promise<void> => {
      try {
        await cleanupStorageRetention({
          storage,
          cacheDirectories: [path.resolve(process.cwd(), "data/cache"), config.muse.cacheDir || "./data/cache/muse", config.gemini.cacheDir || "./data/cache/gemini"],
          cacheTtlDays: config.cacheTtlDays,
          analysisRetentionDays: config.analysisRetentionDays,
          repo,
          logger
        });
      } catch (error) {
        logger.error("storage_retention_failed", { processId: process.pid, message: safeQueueMessage(error) });
      }
    };
    // No Redis-backed worker exists in direct development mode; the embedded processor owns this timer.
    const localRetentionTimer = config.runEmbeddedWorker ? setInterval(() => { void runLocalRetention(); }, 60 * 60 * 1_000) : undefined;
    localRetentionTimer?.unref();
    if (config.runEmbeddedWorker) void runLocalRetention();
    return {
      enqueue: async (analysisId, requestedAttempt) => {
        const analysis = await repo.getAnalysis(analysisId);
        if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
        const executionAttempt = requestedAttempt ?? analysis.executionAttempt ?? 0;
        const runningAttempt = runningAttempts.get(analysisId);
        if (runningAttempt !== undefined) {
          if (runningAttempt === executionAttempt) return;
          throw new PlanvisionError("ANALYSIS_QUEUE_BUSY", "Uma tentativa anterior ainda está sendo encerrada", 409);
        }
        runningAttempts.set(analysisId, executionAttempt);
        const context = { analysisId, processId: process.pid, execution: "direct", executionAttempt };
        logger.info("analysis_dispatched_direct", context);
        await persistQueueEvent(storage, analysisId, "info", "analysis_dispatched_direct", context, logger);
        setImmediate(() => void getRuntimeConfig()
          .then((activeConfig) => runAnalysisWithHeartbeat(analysisId, repo, storage, catalog, activeConfig, logger, executionAttempt, context))
          .catch(async (error) => {
            logger.error("analysis_runtime_settings_load_failed", { ...context, message: safeQueueMessage(error) });
            await repo.failAnalysis(analysisId, "ANALYSIS_RUNTIME_CONFIG_FAILED", safeQueueMessage(error), executionAttempt).then((transitioned) => {
              if (transitioned) recordAnalysisFinal(analysisId, "failed");
              return transitioned;
            }).catch((failureError) => {
              logger.error("analysis_runtime_failure_persist_failed", { ...context, message: safeQueueMessage(failureError) });
              return false;
            });
          })
          .finally(() => {
            if (runningAttempts.get(analysisId) === executionAttempt) runningAttempts.delete(analysisId);
          }));
      },
      prepareRetry: async (analysisId) => {
        if (runningAttempts.has(analysisId)) {
          throw new PlanvisionError("ANALYSIS_QUEUE_BUSY", "Uma tentativa anterior ainda está sendo encerrada", 409);
        }
      },
      checkReady: async () => undefined,
      close: async () => {
        if (localRetentionTimer) clearInterval(localRetentionTimer);
      }
    };
  }

  const workerInstanceId = randomUUID();
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  // maxStalledCount = QUEUE_MAX_ATTEMPTS: BullMQ reinicia do zero jobs travados até N vezes.
  const worker = config.runEmbeddedWorker ? new Worker(queueName, async (job) => {
    const analysisId = analysisIdFromJob(job);
    const executionAttempt = executionAttemptFromJob(job);
    const requestId = randomUUID();
    const jobContext = {
      workerInstanceId,
      processId: process.pid,
      jobId: job.id,
      analysisId,
      executionAttempt,
      requestId
    };
    logger.info("queue_processor_started", {
      workerInstanceId,
      processId: process.pid,
      jobId: job.id,
      analysisId,
      executionAttempt,
      requestId
    });
    if (!analysisId) return;
    const currentAnalysis = await repo.getAnalysis(analysisId);
    if (!currentAnalysis || (currentAnalysis.executionAttempt ?? 0) !== executionAttempt || !processingAnalysisStatuses.has(currentAnalysis.status)) {
      logger.warn("queue_stale_attempt_skipped", { workerInstanceId, processId: process.pid, jobId: job.id, analysisId, executionAttempt, currentAttempt: currentAnalysis?.executionAttempt ?? 0, currentStatus: currentAnalysis?.status || "not_found" });
      return;
    }
    await persistQueueEvent(storage, analysisId, "info", "queue_processor_started", jobContext, logger);
    try {
      const activeConfig = await getRuntimeConfig();
      await runAnalysisWithHeartbeat(analysisId, repo, storage, catalog, activeConfig, logger, executionAttempt, jobContext, true);
    } catch (error) {
      throw queueProcessingError(error);
    }
  }, { connection, concurrency: 1, maxStalledCount: config.queueMaxAttempts }) : undefined;

  logger.info("queue_dispatcher_ready", {
    queueName,
    processId: process.pid,
    workerInstanceId,
    embeddedWorker: Boolean(worker),
    concurrency: worker ? 1 : 0
  });

  const handleFailedJob = async (job: Job | undefined, error: unknown, origin: QueueFailureOrigin): Promise<boolean> => {
    const analysisId = analysisIdFromJob(job);
    const executionAttempt = executionAttemptFromJob(job);
    const failedReason = safeQueueMessage(error || job?.failedReason);
    const persistedFailedReason = safeQueueMessage(job?.failedReason);
    const stalled = /stalled/i.test(failedReason) || /stalled/i.test(persistedFailedReason);
    const exhaustedStall = stalled && (/allowable limit/i.test(failedReason) || /allowable limit/i.test(persistedFailedReason));
    const transient = isTransientAnalysisFailure(error || failedReason);
    const attemptsAllowed = Math.max(1, Number(job?.opts.attempts ?? 1));
    const attemptsMade = Number(job?.attemptsMade || 0);
    let jobState: string | undefined;
    if (job) {
      try {
        jobState = await job.getState();
      } catch (stateError) {
        logger.warn("queue_failed_job_state_lookup_failed", {
          workerInstanceId,
          processId: process.pid,
          jobId: job.id,
          analysisId,
          message: safeQueueMessage(stateError)
        });
      }
    }
    const terminalFailure = exhaustedStall || jobState === "failed" || error instanceof UnrecoverableError;
    const retryPending = origin === "worker" && !terminalFailure
      && shouldRetryQueueFailure(error || failedReason, attemptsMade, attemptsAllowed);
    const failureCode = stalled ? "ORPHANED_AFTER_RESTART"
      : error instanceof PlanvisionError ? error.code
        : transient ? /HTTP\s+(?:408|425|429|5\d\d)|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(failedReason) ? "AI_PROVIDER_NETWORK_ERROR" : "WORKER_PROCESS_FAILED"
          : "QUEUE_JOB_FAILED";
    const queueContext = {
      workerInstanceId,
      processId: process.pid,
      jobId: job?.id,
      analysisId,
      origin,
      failureCode,
      failedReason,
      attemptsMade,
      executionAttempt,
      requestId: randomUUID()
    };
    captureQueueException(error || new Error(failedReason), { analysisId, executionAttempt, jobId: job?.id, code: failureCode });
    if (retryPending) {
      const retryDelayMs = queueRetryDelay(config.queueBackoffMs, attemptsMade);
      logger.warn("queue_retry_scheduled", { ...queueContext, attemptsAllowed, retryDelayMs });
      if (analysisId) await persistQueueEvent(storage, analysisId, "warn", "queue_retry_scheduled", { ...queueContext, attemptsAllowed, retryDelayMs }, logger);
      return false;
    }
    logger.error("queue_job_failed", queueContext);
    if (!analysisId) return false;

    await persistQueueEvent(storage, analysisId, "error", "queue_job_failed", queueContext, logger);
    const analysis = await repo.getAnalysis(analysisId);
    if (!analysis || !processingAnalysisStatuses.has(analysis.status) || (analysis.executionAttempt ?? 0) !== executionAttempt) {
      logger.warn("queue_failure_ignored", {
        ...queueContext,
        analysisStatus: analysis?.status || "not_found",
        currentAttempt: analysis?.executionAttempt ?? 0
      });
      return false;
    }

    const message = error instanceof PlanvisionError ? error.message : stalled
      ? "O processamento perdeu a comunicação com o worker antes de concluir. O PDF original foi preservado, mas os relatórios ainda não foram gerados."
      : transient ? "Uma falha temporária impediu a análise após as tentativas automáticas. O PDF original foi preservado, mas os relatórios ainda não foram gerados."
        : "O worker não conseguiu concluir o processamento. O PDF original foi preservado, mas os relatórios ainda não foram gerados.";
    const transitioned = await repo.failAnalysis(analysisId, failureCode, message, executionAttempt);
    if (!transitioned) {
      logger.warn("queue_failure_ignored_stale_attempt", { ...queueContext, currentAttempt: (await repo.getAnalysis(analysisId))?.executionAttempt ?? 0 });
      return false;
    }
    recordAnalysisFinal(analysisId, "failed");
    const failureContext = {
      ...queueContext,
      previousStatus: analysis.status,
      message
    };
    logger.error("analysis_marked_failed", failureContext);
    await persistQueueEvent(storage, analysisId, "error", "analysis_failed", {
      code: failureCode,
      message,
      reason: failedReason,
      source: "queue"
    }, logger);
    return true;
  };

  worker?.on("active", (job, previousState) => {
    const analysisId = analysisIdFromJob(job);
    const context = { workerInstanceId, processId: process.pid, jobId: job.id, analysisId, previousState };
    logger.info("queue_job_active", context);
    if (analysisId) void persistQueueEvent(storage, analysisId, "info", "queue_job_active", context, logger);
  });

  worker?.on("stalled", (jobId) => {
    void (async () => {
      let job: Job | undefined;
      try { job = await queue.getJob(jobId); } catch (error) {
        logger.warn("queue_stalled_job_lookup_failed", { workerInstanceId, processId: process.pid, jobId, message: safeQueueMessage(error) });
      }
      const analysisId = analysisIdFromJob(job);
      const context = { workerInstanceId, processId: process.pid, jobId, analysisId, reason: "lock_not_renewed" };
      logger.warn("queue_job_stalled", context);
      if (analysisId) await persistQueueEvent(storage, analysisId, "warn", "queue_job_stalled", context, logger);
    })().catch((error) => logger.error("queue_stalled_handler_failed", { workerInstanceId, jobId, message: safeQueueMessage(error) }));
  });

  worker?.on("failed", (job, error) => {
    void handleFailedJob(job, error, "worker").catch((handlerError) => logger.error("queue_failure_handler_failed", {
      workerInstanceId,
      jobId: job?.id,
      analysisId: analysisIdFromJob(job),
      message: safeQueueMessage(handlerError)
    }));
  });

  worker?.on("completed", (job) => {
    const analysisId = analysisIdFromJob(job);
    const context = { workerInstanceId, processId: process.pid, jobId: job.id, analysisId };
    logger.info("queue_job_completed", context);
    if (analysisId) void persistQueueEvent(storage, analysisId, "info", "queue_job_completed", context, logger);
  });

  worker?.on("error", (error) => logger.error("queue_worker_error", {
    workerInstanceId,
    processId: process.pid,
    message: safeQueueMessage(error)
  }));

  logger.info("queue_failed_reconciliation_started", { workerInstanceId, processId: process.pid });
  try {
    const failedJobs = await queue.getJobs(["failed"], 0, 100, true);
    let repaired = 0;
    for (const job of failedJobs) {
      const analysisId = analysisIdFromJob(job);
      if (!analysisId) continue;
      const analysis = await repo.getAnalysis(analysisId);
      if (!analysis || !processingAnalysisStatuses.has(analysis.status)) continue;
      if (await handleFailedJob(job, new Error(job.failedReason || "job falhou na fila"), "startup_reconciliation")) repaired += 1;
    }
    logger.info("queue_failed_reconciliation_completed", { workerInstanceId, processId: process.pid, inspected: failedJobs.length, repaired });
  } catch (error) {
    logger.error("queue_failed_reconciliation_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) });
  }

  const enqueueJob = async (analysisId: string, requestedAttempt?: number): Promise<void> => {
    const analysis = await repo.getAnalysis(analysisId);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const executionAttempt = requestedAttempt ?? analysis.executionAttempt ?? 0;
    const jobId = executionJobId(analysisId, executionAttempt);
    const existing = await queue.getJob(jobId);
    if (existing) {
      const existingState = await existing.getState();
      if (existingState === "failed" || existingState === "completed" || existingState === "unknown") await existing.remove();
      else {
        logger.info("analysis_enqueue_already_present", { workerInstanceId, processId: process.pid, analysisId, jobId, jobState: existingState, executionAttempt });
        return;
      }
    }
    // Support jobs created by older releases while they drain from Redis.
    const legacy = await queue.getJob(analysisId);
    if (legacy) {
      const legacyState = await legacy.getState();
      if (legacyState === "failed" || legacyState === "completed" || legacyState === "unknown") await legacy.remove();
      else if (executionAttemptFromJob(legacy) === executionAttempt) return;
      // An older-generation job may still be finishing. Its worker validates
      // the persisted attempt before touching analysis state.
    }
    const context = { workerInstanceId, processId: process.pid, analysisId, jobId, executionAttempt };
    logger.info("analysis_enqueued", context);
    await persistQueueEvent(storage, analysisId, "info", "analysis_enqueued", context, logger);
    try {
      await queue.add("inspect", { analysisId, executionAttempt }, { jobId, ...analysisQueueJobOptions(config) });
    } catch (error) {
      const racedJob = await queue.getJob(jobId).catch(() => undefined);
      if (racedJob && executionAttemptFromJob(racedJob) === executionAttempt) {
        const racedState = await racedJob.getState().catch(() => "unknown");
        if (racedState !== "failed" && racedState !== "completed" && racedState !== "unknown") {
          logger.info("analysis_enqueue_race_resolved", { ...context, jobState: racedState });
          return;
        }
      }
      const message = safeQueueMessage(error);
      logger.error("analysis_enqueue_failed", { ...context, message });
      await persistQueueEvent(storage, analysisId, "error", "queue_enqueue_failed", { ...context, message }, logger);
      throw error;
    }
  };

  logger.info("queue_orphan_reconciliation_started", { workerInstanceId, processId: process.pid });
  let reconciliationLockAcquired = false;
  let reconciliationLockHeartbeat: NodeJS.Timeout | undefined;
  try {
    reconciliationLockAcquired = (await connection.set(orphanRecoveryLockKey, workerInstanceId, "PX", 15 * 60 * 1000, "NX")) === "OK";
    if (!reconciliationLockAcquired) {
      logger.info("queue_orphan_reconciliation_skipped_locked", { workerInstanceId, processId: process.pid });
    } else {
      reconciliationLockHeartbeat = setInterval(() => {
        void connection.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
          1,
          orphanRecoveryLockKey,
          workerInstanceId,
          15 * 60 * 1000
        ).then((renewed) => {
          if (Number(renewed) !== 1) logger.warn("queue_orphan_reconciliation_lock_lost", { workerInstanceId, processId: process.pid });
        }).catch((error) => logger.warn("queue_orphan_reconciliation_lock_renew_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
      }, 60_000);
      reconciliationLockHeartbeat.unref?.();
      const orphaned = await findOrphanedAnalyses(repo, async (analysis) => {
        const jobId = executionJobId(analysis.id, analysis.executionAttempt ?? 0);
        const existing = await queue.getJob(jobId);
        if (!existing) return false;
        const state = await existing.getState();
        if (state === "failed") {
          await handleFailedJob(existing, new Error(existing.failedReason || "job falhou na fila"), "startup_reconciliation");
          return true;
        }
        if (state === "completed" || state === "unknown") {
          await existing.remove().catch(() => undefined);
          return false;
        }
        return true;
      });
      let recovered = 0;
      for (const orphan of orphaned) {
        const analysis = await repo.getAnalysis(orphan.id);
        if (!analysis || !processingAnalysisStatuses.has(analysis.status)
          || (analysis.executionAttempt ?? 0) !== (orphan.executionAttempt ?? 0)) continue;
        const executionAttempt = analysis.executionAttempt ?? 0;
        const jobId = executionJobId(analysis.id, executionAttempt);
        const racedJob = await queue.getJob(jobId);
        if (racedJob) {
          const racedState = await racedJob.getState();
          if (racedState !== "completed" && racedState !== "unknown" && racedState !== "failed") continue;
          await racedJob.remove().catch(() => undefined);
        }
        const recoveryKey = `${orphanRecoveryCounterPrefix}:${jobId}`;
        const recoveryCount = await connection.incr(recoveryKey);
        if (recoveryCount === 1) await connection.expire(recoveryKey, 30 * 24 * 60 * 60);
        if (recoveryCount > config.queueMaxAttempts) {
          const message = "A análise permaneceu em execução após várias reinicializações e atingiu o limite de recuperação automática. Envie o PDF novamente para iniciar outra tentativa.";
          const transitioned = await repo.failAnalysis(analysis.id, "ORPHANED_AFTER_RESTART", message, executionAttempt);
          const context = { workerInstanceId, processId: process.pid, analysisId: analysis.id, executionAttempt, recoveryCount, code: "ORPHANED_AFTER_RESTART", message };
          if (transitioned) {
            recordAnalysisFinal(analysis.id, "failed");
            logger.error("analysis_orphaned_after_restart", context);
            await persistQueueEvent(storage, analysis.id, "error", "analysis_failed", { ...context, source: "startup_reconciliation" }, logger);
          }
          continue;
        }
        const context = { workerInstanceId, processId: process.pid, analysisId: analysis.id, previousStatus: analysis.status, executionAttempt, recoveryCount };
        logger.warn("analysis_orphan_recovered", context);
        await persistQueueEvent(storage, analysis.id, "warn", "analysis_queue_recovered", context, logger);
        await enqueueJob(analysis.id, executionAttempt);
        recovered += 1;
      }
      logger.info("queue_orphan_reconciliation_completed", { workerInstanceId, processId: process.pid, inspected: orphaned.length, recovered });
    }
  } catch (error) {
    logger.error("queue_orphan_reconciliation_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) });
  } finally {
    if (reconciliationLockHeartbeat) clearInterval(reconciliationLockHeartbeat);
    if (reconciliationLockAcquired) {
      await connection.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        orphanRecoveryLockKey,
        workerInstanceId
      ).catch((error) => logger.warn("queue_orphan_reconciliation_lock_release_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
    }
  }

  const refreshQueueDepth = (): void => {
    void queue.getJobCounts("wait", "active", "completed", "failed", "delayed", "paused")
      .then((counts) => {
        setQueueDepth("waiting", Number(counts.wait || 0));
        setQueueDepth("active", Number(counts.active || 0));
        setQueueDepth("delayed", Number(counts.delayed || 0));
        setQueueDepth("paused", Number(counts.paused || 0));
        logger.info("queue_heartbeat", { workerInstanceId, processId: process.pid, ...counts });
      })
      .catch((error) => logger.warn("queue_heartbeat_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
  };
  if (worker) refreshQueueDepth();
  const queueHeartbeat = worker ? setInterval(refreshQueueDepth, 30_000) : undefined;
  queueHeartbeat?.unref?.();

  const runLockedStorageRetention = async (): Promise<void> => {
    if (!worker) return;
    let lockAcquired = false;
    let lockHeartbeat: NodeJS.Timeout | undefined;
    try {
      lockAcquired = (await connection.set(storageRetentionLockKey, workerInstanceId, "PX", 15 * 60 * 1_000, "NX")) === "OK";
      if (!lockAcquired) return;
      lockHeartbeat = setInterval(() => {
        void connection.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
          1,
          storageRetentionLockKey,
          workerInstanceId,
          15 * 60 * 1_000
        ).then((renewed) => {
          if (Number(renewed) !== 1) logger.warn("storage_retention_lock_lost", { workerInstanceId, processId: process.pid });
        }).catch((error) => logger.warn("storage_retention_lock_renew_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
      }, 60_000);
      lockHeartbeat.unref?.();
      await cleanupStorageRetention({
        storage,
        cacheDirectories: [path.resolve(process.cwd(), "data/cache"), config.muse.cacheDir || "./data/cache/muse", config.gemini.cacheDir || "./data/cache/gemini"],
        cacheTtlDays: config.cacheTtlDays,
        analysisRetentionDays: config.analysisRetentionDays,
        repo,
        logger
      });
    } catch (error) {
      logger.error("storage_retention_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) });
    } finally {
      if (lockHeartbeat) clearInterval(lockHeartbeat);
      if (lockAcquired) {
        await connection.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          storageRetentionLockKey,
          workerInstanceId
        ).catch((error) => logger.warn("storage_retention_lock_release_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
      }
    }
  };
  const storageRetentionTimer = worker ? setInterval(() => { void runLockedStorageRetention(); }, 60 * 60 * 1_000) : undefined;
  storageRetentionTimer?.unref?.();
  if (worker) void runLockedStorageRetention();

  return {
    enqueue: enqueueJob,
    checkReady: async () => {
      await connection.ping();
      await queue.getJobCounts("wait", "active");
      if (!config.runEmbeddedWorker && await queue.getWorkersCount() === 0) {
        throw new Error("Nenhum worker está registrado na fila de análise");
      }
    },
    prepareRetry: async (analysisId, nextExecutionAttempt) => {
      const candidateIds = [...new Set([
        executionJobId(analysisId, Math.max(0, nextExecutionAttempt - 1)),
        analysisId,
        executionJobId(analysisId, nextExecutionAttempt)
      ])];
      for (const jobId of candidateIds) {
        const job = await queue.getJob(jobId);
        if (!job) continue;
        const jobState = await job.getState();
        if (jobState === "failed" || jobState === "completed" || jobState === "unknown") {
          await job.remove();
          logger.info("analysis_retry_job_cleared", { workerInstanceId, processId: process.pid, analysisId, jobId: job.id, jobState, nextExecutionAttempt });
          continue;
        }
        throw new PlanvisionError("ANALYSIS_QUEUE_BUSY", `A análise ainda possui uma tentativa ${jobState} na fila`, 409);
      }
    },
    close: async () => {
      if (queueHeartbeat) clearInterval(queueHeartbeat);
      if (storageRetentionTimer) clearInterval(storageRetentionTimer);
      logger.info("queue_dispatcher_closing", { workerInstanceId, processId: process.pid });
      await worker?.close(); await queue.close(); await connection.quit();
    }
  };
}
