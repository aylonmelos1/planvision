import { Pool } from "pg";
import { loadCatalog } from "../infrastructure/catalog";
import { config } from "../config/index";
import { MemoryRepository } from "../infrastructure/persistence/memory-repository";
import { PostgresRepository } from "../infrastructure/persistence/postgres-repository";
import { ensurePostgresDatabase } from "../infrastructure/persistence/postgres-database";
import { createDispatcher } from "../infrastructure/queue";
import { createApp } from "../interfaces/http/server";
import { Storage } from "../infrastructure/storage";
import { AnalysisRepository, Catalog } from "../domain/types";
import { createLogger } from "../infrastructure/logger";
import { loadRuntimeConfig } from "../application/settings/runtime-settings";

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
    await postgres.initialize();
    repo = postgres;
    closeRepository = () => postgres.close();
    logger.info("database_ready");
  } else {
    repo = new MemoryRepository(catalog);
    logger.warn("database_disabled", "Usando memória local; os resultados serão perdidos ao reiniciar o servidor");
  }

  const getRuntimeConfig = () => loadRuntimeConfig(config, repo, config.settingsEncryptionKey);
  await getRuntimeConfig();
  const dispatcher = await createDispatcher(repo, storage, catalog, config, logger, getRuntimeConfig);
  const app = createApp({ repo, storage, catalog, enqueue: dispatcher.enqueue, logger, singleUserPassword: config.singleUserPassword, adminPassword: config.adminPassword, maxUploadBytes: config.maxUploadBytes, muse: config.muse, runtimeConfig: config, getRuntimeConfig, databaseSettingsEnabled: Boolean(config.databaseUrl) });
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
