import { Pool } from "pg";
import { loadCatalog } from "../infrastructure/catalog";
import { assertProductionRequirements, config } from "../config/index";
import { PostgresRepository } from "../infrastructure/persistence/postgres-repository";
import { ensurePostgresDatabase } from "../infrastructure/persistence/postgres-database";

async function main(): Promise<void> {
  assertProductionRequirements("migrate", config);
  if (!config.databaseUrl) throw new Error("Defina DATABASE_URL antes de executar a migração");
  const catalog = await loadCatalog(config.catalogPath);
  await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
  const repository = new PostgresRepository(new Pool({ connectionString: config.databaseUrl }), catalog);
  await repository.initialize();
  await repository.close();
  process.stdout.write("Banco inicializado.\n");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
