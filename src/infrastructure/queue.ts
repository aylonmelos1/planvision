import { randomUUID } from "node:crypto";
import { Job, Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { AppConfig } from "../config/index";
import { PlanvisionError } from "../domain/errors";
import { appendAnalysisTraceEvent } from "./logger";
import { runAnalysis } from "../application/analysis/pipeline";
import { AnalysisRecord, AnalysisRepository, Catalog } from "../domain/types";
import { Storage } from "./storage";

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

const queueName = "planvision-analysis";
const processingStatuses = new Set<AnalysisRecord["status"]>(["queued", "inspecting", "detecting", "validating"]);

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
  context: Record<string, unknown>
): Promise<void> {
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
    await runAnalysis(analysisId, repo, storage, catalog, config, logger, executionAttempt);
  } finally {
    clearInterval(heartbeat);
  }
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
    logger.info("queue_disabled", {
      reason: !config.redisUrl ? "REDIS_URL não configurada" : "DATABASE_URL não configurada",
      execution: "direct"
    });
    if (config.redisUrl && !config.databaseUrl) {
      logger.warn("redis_without_database", "REDIS_URL ignorada: sem DATABASE_URL, as análises ficam em memória e não podem sobreviver a reinicializações");
    }
    const runningAttempts = new Map<string, number>();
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
            await repo.failAnalysis(analysisId, "ANALYSIS_RUNTIME_CONFIG_FAILED", safeQueueMessage(error), executionAttempt).catch((failureError) => {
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
      close: async () => undefined
    };
  }

  const workerInstanceId = randomUUID();
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  const worker = config.runEmbeddedWorker ? new Worker(queueName, async (job) => {
    const analysisId = analysisIdFromJob(job);
    const executionAttempt = executionAttemptFromJob(job);
    logger.info("queue_processor_started", {
      workerInstanceId,
      processId: process.pid,
      jobId: job.id,
      analysisId,
      executionAttempt
    });
    if (!analysisId) return;
    const currentAnalysis = await repo.getAnalysis(analysisId);
    if (!currentAnalysis || (currentAnalysis.executionAttempt ?? 0) !== executionAttempt || !processingStatuses.has(currentAnalysis.status)) {
      logger.warn("queue_stale_attempt_skipped", { workerInstanceId, processId: process.pid, jobId: job.id, analysisId, executionAttempt, currentAttempt: currentAnalysis?.executionAttempt ?? 0, currentStatus: currentAnalysis?.status || "not_found" });
      return;
    }
    await persistQueueEvent(storage, analysisId, "info", "queue_processor_started", { workerInstanceId, processId: process.pid, jobId: job.id, executionAttempt }, logger);
    const activeConfig = await getRuntimeConfig();
    await runAnalysisWithHeartbeat(analysisId, repo, storage, catalog, activeConfig, logger, executionAttempt, { workerInstanceId, processId: process.pid, jobId: job.id, executionAttempt });
  }, { connection, concurrency: 1 }) : undefined;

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
    const stalled = /stalled/i.test(failedReason);
    const failureCode = stalled ? "QUEUE_JOB_STALLED" : "QUEUE_JOB_FAILED";
    const queueContext = {
      workerInstanceId,
      processId: process.pid,
      jobId: job?.id,
      analysisId,
      origin,
      failureCode,
      failedReason,
      attemptsMade: job?.attemptsMade,
      executionAttempt
    };
    logger.error("queue_job_failed", queueContext);
    if (!analysisId) return false;

    await persistQueueEvent(storage, analysisId, "error", "queue_job_failed", queueContext, logger);
    const analysis = await repo.getAnalysis(analysisId);
    if (!analysis || !processingStatuses.has(analysis.status) || (analysis.executionAttempt ?? 0) !== executionAttempt) {
      logger.warn("queue_failure_ignored", {
        ...queueContext,
        analysisStatus: analysis?.status || "not_found",
        currentAttempt: analysis?.executionAttempt ?? 0
      });
      return false;
    }

    const message = stalled
      ? "O processamento perdeu a comunicação com o worker antes de concluir. O PDF original foi preservado, mas os relatórios ainda não foram gerados."
      : "O worker não conseguiu concluir o processamento. O PDF original foi preservado, mas os relatórios ainda não foram gerados.";
    const transitioned = await repo.failAnalysis(analysisId, failureCode, message, executionAttempt);
    if (!transitioned) {
      logger.warn("queue_failure_ignored_stale_attempt", { ...queueContext, currentAttempt: (await repo.getAnalysis(analysisId))?.executionAttempt ?? 0 });
      return false;
    }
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
      if (!analysis || !processingStatuses.has(analysis.status)) continue;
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
      await queue.add("inspect", { analysisId, executionAttempt }, { jobId, removeOnComplete: 100, removeOnFail: 100 });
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
  try {
    let cursor: { id: string } | undefined;
    let inspected = 0;
    let recovered = 0;
    do {
      const page = await repo.listAnalysesPage({ limit: 200, ...(cursor ? { cursor } : {}) });
      for (const analysis of page.analyses) {
        inspected += 1;
        if (!processingStatuses.has(analysis.status)) continue;
        const executionAttempt = analysis.executionAttempt ?? 0;
        const jobId = executionJobId(analysis.id, executionAttempt);
        const existing = await queue.getJob(jobId);
        if (existing) {
          const currentState = await existing.getState();
          if (currentState === "failed") {
            await handleFailedJob(existing, new Error(existing.failedReason || "job falhou na fila"), "startup_reconciliation");
            continue;
          }
          if (currentState !== "completed" && currentState !== "unknown") continue;
          await existing.remove();
        }
        const context = { workerInstanceId, processId: process.pid, analysisId: analysis.id, previousStatus: analysis.status };
        logger.warn("analysis_orphan_recovered", context);
        await persistQueueEvent(storage, analysis.id, "warn", "analysis_queue_recovered", context, logger);
        await enqueueJob(analysis.id, executionAttempt);
        recovered += 1;
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (cursor);
    logger.info("queue_orphan_reconciliation_completed", { workerInstanceId, processId: process.pid, inspected, recovered });
  } catch (error) {
    logger.error("queue_orphan_reconciliation_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) });
  }

  const queueHeartbeat = worker ? setInterval(() => {
    void queue.getJobCounts("wait", "active", "completed", "failed", "delayed", "paused")
      .then((counts) => logger.info("queue_heartbeat", { workerInstanceId, processId: process.pid, ...counts }))
      .catch((error) => logger.warn("queue_heartbeat_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
  }, 30_000) : undefined;
  queueHeartbeat?.unref?.();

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
      logger.info("queue_dispatcher_closing", { workerInstanceId, processId: process.pid });
      await worker?.close(); await queue.close(); await connection.quit();
    }
  };
}
