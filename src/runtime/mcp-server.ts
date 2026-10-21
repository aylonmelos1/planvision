import { Pool } from "pg";
import { serveStdio, StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { assertProductionRequirements, config } from "../config/index";
import { Catalog } from "../domain/types";
import { loadCatalog } from "../infrastructure/catalog";
import { MemoryRepository } from "../infrastructure/persistence/memory-repository";
import { PostgresRepository } from "../infrastructure/persistence/postgres-repository";
import { loadRuntimeConfig } from "../application/settings/runtime-settings";
import { createPlanvisionMcpServer } from "../interfaces/mcp/server";

type McpRuntimeContext = {
  catalog: Catalog;
  runtimeConfig: typeof config;
};

async function loadContext(): Promise<McpRuntimeContext> {
  const seedCatalog = await loadCatalog(config.catalogPath);
  if (!config.databaseUrl) {
    const repository = new MemoryRepository(seedCatalog);
    const runtimeConfig = await loadRuntimeConfig(config, repository, config.settingsEncryptionKey);
    return { catalog: seedCatalog, runtimeConfig };
  }

  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    const repository = new PostgresRepository(pool, seedCatalog);
    // The MCP process only reads the existing current catalog and runtime
    // settings. It does not initialize schemas or run migrations.
    const [catalog, runtimeConfig] = await Promise.all([
      repository.getCurrentCatalog(),
      loadRuntimeConfig(config, repository, config.settingsEncryptionKey)
    ]);
    // Keep the stdio process stateless: the database is only a startup-time
    // source for current catalog/settings and no connection remains open.
    await repository.close();
    return { catalog, runtimeConfig };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export async function startMcpServer(): Promise<StdioServerHandle> {
  assertProductionRequirements("mcp", config);
  const context = await loadContext();
  assertProductionRequirements("mcp", config, { effectiveConfig: context.runtimeConfig });
  const handle = serveStdio(() => {
    return createPlanvisionMcpServer({
      catalog: context.catalog,
      jev: context.runtimeConfig.jev,
      muse: context.runtimeConfig.muse
    });
  }, {
    onerror: () => process.stderr.write("PlanVision MCP: falha no transporte stdio\n")
  });
  return handle;
}

async function main(): Promise<void> {
  const handle = await startMcpServer();
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void handle.close().catch(() => undefined);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (require.main === module) {
  void main().catch(() => {
    process.stderr.write("PlanVision MCP não iniciou; confira configuração local, catálogo e banco.\n");
    process.exitCode = 1;
  });
}
