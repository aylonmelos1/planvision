import path from "node:path";
import { Pool } from "pg";
import { loadCatalog } from "./catalog";
import { config } from "./config";
import { MemoryRepository } from "./memory-repository";
import { PostgresRepository } from "./postgres-repository";
import { ensurePostgresDatabase } from "./postgres-database";
import { createDispatcher } from "./queue";
import { createApp } from "./server";
import { Storage } from "./storage";
import { AnalysisRepository, Catalog } from "./types";
import { createLogger } from "./logger";

async function main(): Promise<void> {
  const logger = createLogger("planvision");
  const catalog: Catalog = await loadCatalog(config.catalogPath);
  const storage = new Storage(config.storageRoot);
  await storage.init();

  let repo: AnalysisRepository;
  let closeRepository = async (): Promise<void> => undefined;
  if (config.databaseUrl) {
    await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
    const pool = new Pool({ connectionString: config.databaseUrl });
    const postgres = new PostgresRepository(pool, catalog);
    await postgres.initialize(path.resolve(process.cwd(), "migrations/001_initial.sql"));
    repo = postgres;
    closeRepository = () => postgres.close();
    logger.info("database_ready");
  } else {
    repo = new MemoryRepository(catalog);
    logger.warn("database_disabled", "Usando memória local; os resultados serão perdidos ao reiniciar o servidor");
  }

  const dispatcher = await createDispatcher(repo, storage, catalog, config, logger);
  const app = createApp({ repo, storage, catalog, enqueue: dispatcher.enqueue, logger, singleUserPassword: config.singleUserPassword, maxUploadBytes: config.maxUploadBytes });
  const server = app.listen(config.port, config.host, () => logger.info("server_ready", { address: `http://${config.host}:${config.port}` }));

  const shutdown = async (): Promise<void> => {
    server.close();
    await dispatcher.close();
    await closeRepository();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`PlanVision não iniciou: ${message}\n`);
  process.exitCode = 1;
});
