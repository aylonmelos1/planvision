import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { AppConfig } from "./config";
import { runAnalysis } from "./pipeline";
import { AnalysisRepository, Catalog } from "./types";
import { Storage } from "./storage";

type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

const queueName = "planvision-analysis";

export type AnalysisDispatcher = {
  enqueue: (analysisId: string) => Promise<void>;
  close: () => Promise<void>;
};

export async function createDispatcher(repo: AnalysisRepository, storage: Storage, catalog: Catalog, config: AppConfig, logger: LoggerLike): Promise<AnalysisDispatcher> {
  if (!config.redisUrl || !config.databaseUrl) {
    if (config.redisUrl && !config.databaseUrl) {
      logger.warn("redis_without_database", "REDIS_URL ignorada: sem DATABASE_URL, as análises ficam em memória e não podem sobreviver a reinicializações");
    }
    return {
      enqueue: async (analysisId) => { setImmediate(() => void runAnalysis(analysisId, repo, storage, catalog, config, logger)); },
      close: async () => undefined
    };
  }
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  const worker = config.runEmbeddedWorker ? new Worker(queueName, async (job) => {
    await runAnalysis(String(job.data.analysisId), repo, storage, catalog, config, logger);
  }, { connection, concurrency: 1 }) : undefined;
  worker?.on("failed", (job, error) => logger.error("queue_job_failed", { jobId: job?.id, message: error.message }));
  return {
    enqueue: async (analysisId) => { await queue.add("inspect", { analysisId }, { jobId: analysisId, removeOnComplete: 100, removeOnFail: 100 }); },
    close: async () => { await worker?.close(); await queue.close(); await connection.quit(); }
  };
}
