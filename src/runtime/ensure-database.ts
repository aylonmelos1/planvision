import { assertProductionRequirements, config } from "../config/index";
import { ensurePostgresDatabase } from "../infrastructure/persistence/postgres-database";

async function main(): Promise<void> {
  assertProductionRequirements("ensure-database", config);
  if (!config.databaseUrl) throw new Error("Defina DATABASE_URL antes de verificar o banco");
  await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
  process.stdout.write("Banco PostgreSQL verificado ou criado com sucesso.\n");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
