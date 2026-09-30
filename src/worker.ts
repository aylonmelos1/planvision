import path from "node:path";
import { Pool } from "pg";
import { loadCatalog } from "./catalog";
import { config } from "./config";
import { ensurePostgresDatabase } from "./postgres-database";
import { PostgresRepository } from "./postgres-repository";
import { createDispatcher } from "./queue";
import { Storage } from "./storage";
import { createLogger } from "./logger";

async function main(): Promise<void> {
  if (!config.databaseUrl || !config.redisUrl) throw new Error("O worker separado precisa de DATABASE_URL e REDIS_URL");
  const logger = createLogger("planvision-worker");
  const catalog = await loadCatalog(config.catalogPath);
  const storage = new Storage(config.storageRoot);
  await storage.init();
  await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
  const postgres = new PostgresRepository(new Pool({ connectionString: config.databaseUrl }), catalog);
  await postgres.initialize(path.resolve(process.cwd(), "migrations/001_initial.sql"));
  const dispatcher = await createDispatcher(postgres, storage, catalog, { ...config, runEmbeddedWorker: true }, logger);
  logger.info("worker_ready");
  const close = async (): Promise<void> => { await dispatcher.close(); await postgres.close(); };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
}

main().catch((error) => {
  process.stderr.write(`PlanVision worker não iniciou: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
