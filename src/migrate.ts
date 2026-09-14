import path from "node:path";
import { Pool } from "pg";
import { loadCatalog } from "./catalog";
import { config } from "./config";
import { PostgresRepository } from "./postgres-repository";
import { ensurePostgresDatabase } from "./postgres-database";

async function main(): Promise<void> {
  if (!config.databaseUrl) throw new Error("Defina DATABASE_URL antes de executar a migração");
  const catalog = await loadCatalog(config.catalogPath);
  await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
  const repository = new PostgresRepository(new Pool({ connectionString: config.databaseUrl }), catalog);
  await repository.initialize(path.resolve(process.cwd(), "migrations/001_initial.sql"));
  await repository.close();
  process.stdout.write("Banco inicializado.\n");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
