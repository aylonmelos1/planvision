import { randomUUID } from "node:crypto";
import { Job, Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { AppConfig } from "../config/index";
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
    .replace(/(MUSE_API_KEY|DATABASE_URL|REDIS_URL)\s*[=:]\s*[^\s"']+/gi, "$1=<redacted>")
    .slice(0, 400);
}

function analysisIdFromJob(job: Job | undefined): string | undefined {
  const data = job?.data as Record<string, unknown> | undefined;
  return typeof data?.analysisId === "string" ? data.analysisId : undefined;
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
  enqueue: (analysisId: string) => Promise<void>;
  close: () => Promise<void>;
};

async function runAnalysisWithHeartbeat(
  analysisId: string,
  repo: AnalysisRepository,
  storage: Storage,
  catalog: Catalog,
  config: AppConfig,
  logger: LoggerLike,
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
    await runAnalysis(analysisId, repo, storage, catalog, config, logger);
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
    return {
      enqueue: async (analysisId) => {
        logger.info("analysis_dispatched_direct", { analysisId, processId: process.pid });
        await persistQueueEvent(storage, analysisId, "info", "analysis_dispatched_direct", { processId: process.pid, execution: "direct" }, logger);
        setImmediate(() => void getRuntimeConfig()
          .then((activeConfig) => runAnalysisWithHeartbeat(analysisId, repo, storage, catalog, activeConfig, logger, { processId: process.pid, execution: "direct" }))
          .catch((error) => logger.error("analysis_runtime_settings_load_failed", { analysisId, message: safeQueueMessage(error) })));
      },
      close: async () => undefined
    };
  }

  const workerInstanceId = randomUUID();
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  const worker = config.runEmbeddedWorker ? new Worker(queueName, async (job) => {
    const analysisId = analysisIdFromJob(job);
    logger.info("queue_processor_started", {
      workerInstanceId,
      processId: process.pid,
      jobId: job.id,
      analysisId
    });
    if (analysisId) await persistQueueEvent(storage, analysisId, "info", "queue_processor_started", { workerInstanceId, processId: process.pid, jobId: job.id }, logger);
    const activeConfig = await getRuntimeConfig();
    await runAnalysisWithHeartbeat(String(job.data.analysisId), repo, storage, catalog, activeConfig, logger, { workerInstanceId, processId: process.pid, jobId: job.id });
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
      attemptsMade: job?.attemptsMade
    };
    logger.error("queue_job_failed", queueContext);
    if (!analysisId) return false;

    await persistQueueEvent(storage, analysisId, "error", "queue_job_failed", queueContext, logger);
    const analysis = await repo.getAnalysis(analysisId);
    if (!analysis || !processingStatuses.has(analysis.status)) {
      logger.warn("queue_failure_ignored", {
        ...queueContext,
        analysisStatus: analysis?.status || "not_found"
      });
      return false;
    }

    const message = stalled
      ? "O processamento perdeu a comunicação com o worker antes de concluir. O PDF original foi preservado, mas os relatórios ainda não foram gerados."
      : "O worker não conseguiu concluir o processamento. O PDF original foi preservado, mas os relatórios ainda não foram gerados.";
    await repo.failAnalysis(analysisId, failureCode, message);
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

  const queueHeartbeat = worker ? setInterval(() => {
    void queue.getJobCounts("wait", "active", "completed", "failed", "delayed", "paused")
      .then((counts) => logger.info("queue_heartbeat", { workerInstanceId, processId: process.pid, ...counts }))
      .catch((error) => logger.warn("queue_heartbeat_failed", { workerInstanceId, processId: process.pid, message: safeQueueMessage(error) }));
  }, 30_000) : undefined;
  queueHeartbeat?.unref?.();

  return {
    enqueue: async (analysisId) => {
      const jobId = analysisId;
      logger.info("analysis_enqueued", { workerInstanceId, processId: process.pid, analysisId, jobId });
      await persistQueueEvent(storage, analysisId, "info", "analysis_enqueued", { workerInstanceId, processId: process.pid, analysisId, jobId }, logger);
      try {
        await queue.add("inspect", { analysisId }, { jobId, removeOnComplete: 100, removeOnFail: 100 });
      } catch (error) {
        const message = safeQueueMessage(error);
        logger.error("analysis_enqueue_failed", { workerInstanceId, processId: process.pid, analysisId, jobId, message });
        await persistQueueEvent(storage, analysisId, "error", "queue_enqueue_failed", { workerInstanceId, processId: process.pid, analysisId, jobId, message }, logger);
        throw error;
      }
    },
    close: async () => {
      if (queueHeartbeat) clearInterval(queueHeartbeat);
      logger.info("queue_dispatcher_closing", { workerInstanceId, processId: process.pid });
      await worker?.close(); await queue.close(); await connection.quit();
    }
  };
}
