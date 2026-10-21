import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

const databaseUrl = process.env.PLANVISION_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;
const createdSchemas: string[] = [];
const adminPool = databaseUrl ? new Pool({ connectionString: databaseUrl }) : undefined;

afterAll(async () => {
  if (!adminPool) return;
  for (const schema of createdSchemas) await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await adminPool.end();
});

describePostgres("migration 020 de uso de IA (schemas isolados do banco de teste)", () => {
  async function poolForSchema(): Promise<{ schema: string; pool: Pool; repository: PostgresRepository }> {
    const schema = `planvision_ai_usage_${randomUUID().replaceAll("-", "")}`;
    createdSchemas.push(schema);
    await adminPool!.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    return { schema, pool, repository: new PostgresRepository(pool, catalog) };
  }

  it("aplica desde banco sem tabelas e depois de 001–019", async () => {
    const clean = await poolForSchema();
    const legacy = await poolForSchema();
    try {
      await clean.repository.initialize();

      const migrationDirectory = path.resolve(process.cwd(), "migrations");
      const migrationFiles = (await readdir(migrationDirectory))
        .filter((file) => /^0(?:0[1-9]|1\d)_.+\.sql$/.test(file))
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
      await legacy.pool.query("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      for (const file of migrationFiles) {
        await legacy.pool.query(await readFile(path.join(migrationDirectory, file), "utf8"));
        await legacy.pool.query("INSERT INTO schema_migrations(version) VALUES ($1)", [file]);
      }
      await legacy.repository.initialize();

      for (const { repository, pool } of [clean, legacy]) {
        expect((await pool.query("SELECT to_regclass('analysis_ai_usage') AS table_name")).rows[0].table_name).toBe("analysis_ai_usage");
        const id = randomUUID();
        await repository.createAnalysis({ id, name: "Uso de IA", originalFilename: "planta.pdf", inputSha256: "migration-test", catalogVersion: catalog.version });
        await repository.recordAnalysisAiUsage(id, {
          provider: "jev", model: "jev-latest", inputTokens: 12, outputTokens: null, latencyMs: 90,
          success: true, fromCache: false, estimatedCostUsd: null, costStatus: "not_configured"
        });
        expect(await repository.listAnalysisAiUsage(id)).toMatchObject([{ provider: "jev", inputTokens: 12, outputTokens: null, costStatus: "not_configured" }]);
      }
    } finally {
      await clean.pool.end();
      await legacy.pool.end();
    }
  });
});

describe("contrato da migration 020", () => {
  it("define uso por análise com tokens desconhecidos, cache e custo opcional", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/020_analysis_ai_usage.sql"), "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS analysis_ai_usage");
    expect(migration).toContain("REFERENCES analyses(id) ON DELETE CASCADE");
    expect(migration).toContain("input_tokens BIGINT");
    expect(migration).toContain("output_tokens BIGINT");
    expect(migration).toContain("from_cache BOOLEAN");
    expect(migration).toContain("estimated_cost_usd NUMERIC");
    expect(migration).toContain("cost_status");
  });
});
