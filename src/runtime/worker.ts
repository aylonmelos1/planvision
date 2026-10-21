import { Pool } from "pg";
import { loadCatalog } from "../infrastructure/catalog";
import { assertProductionRequirements, config } from "../config/index";
import { ensurePostgresDatabase } from "../infrastructure/persistence/postgres-database";
import { PostgresRepository } from "../infrastructure/persistence/postgres-repository";
import { createDispatcher } from "../infrastructure/queue";
import { Storage } from "../infrastructure/storage";
import { createLogger } from "../infrastructure/logger";
import { loadRuntimeConfig } from "../application/settings/runtime-settings";

async function main(): Promise<void> {
  assertProductionRequirements("worker", config);
  if (!config.databaseUrl || !config.redisUrl) throw new Error("O worker separado precisa de DATABASE_URL e REDIS_URL");
  const logger = createLogger("planvision-worker");
  const catalog = await loadCatalog(config.catalogPath);
  const storage = new Storage(config.storageRoot);
  await storage.init();
  await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
  const postgres = new PostgresRepository(new Pool({ connectionString: config.databaseUrl }), catalog);
  await postgres.initialize();
  const getRuntimeConfig = () => loadRuntimeConfig(config, postgres, config.settingsEncryptionKey);
  const activeConfig = await getRuntimeConfig();
  assertProductionRequirements("worker", config, { effectiveConfig: activeConfig });
  const dispatcher = await createDispatcher(postgres, storage, catalog, { ...config, runEmbeddedWorker: true }, logger, getRuntimeConfig);
  logger.info("worker_ready");
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      logger.info("worker_draining");
      try {
        await dispatcher.close();
      } finally {
        await postgres.close();
      }
      logger.info("worker_stopped");
    })();
    return closePromise;
  };
  const handleShutdown = (): void => {
    void close().catch(() => {
      process.exitCode = 1;
      logger.error("worker_shutdown_failed");
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

main().catch((error) => {
  process.stderr.write(`PlanVision worker não iniciou: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
