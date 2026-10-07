import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog, output } from "./fixtures";

const databaseUrl = process.env.PLANVISION_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("release PostgreSQL (somente banco de teste dedicado)", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const repository = new PostgresRepository(pool, catalog);

  beforeAll(async () => { await repository.initialize(); });
  afterAll(async () => { await pool.end(); });

  it("aplica o evento de metadados e preserva o outbox de limpeza após a cascata", async () => {
    const id = randomUUID();
    await repository.createAnalysis({
      id,
      name: "Teste de release",
      originalFilename: "release-test.pdf",
      inputSha256: "release-test",
      catalogVersion: catalog.version
    });
    try {
      await repository.savePipelineOutput(id, output);
      await repository.updateAnalysisName(id, "Nome revisado");
      expect((await repository.listAnalysisDossierEvents(id)).map((event) => event.eventType))
        .toContain("analysis_metadata_updated");

      await repository.deleteAnalysis(id);
      expect(await repository.getAnalysis(id)).toBeUndefined();
      expect(await repository.listPendingAnalysisStorageCleanup()).toContain(id);

      await repository.completeAnalysisStorageCleanup(id);
      expect(await repository.listPendingAnalysisStorageCleanup()).not.toContain(id);
    } finally {
      await pool.query("DELETE FROM analysis_storage_cleanup WHERE analysis_id=$1", [id]);
      await pool.query("DELETE FROM analyses WHERE id=$1", [id]);
    }
  });

  it("serializa o seed concorrente sem duplicar versões/releases e preserva edições", async () => {
    const itemId = `parallel_seed_${randomUUID().replaceAll("-", "")}`;
    const source = `parallel-seed-test-${randomUUID()}`;
    const testCatalog = {
      version: `parallel-seed-${randomUUID()}`,
      source,
      items: [{ ...catalog.items[0], id: itemId, name: "Símbolo de teste concorrente", origin: "custom" as const }]
    };
    const previousState = await pool.query("SELECT current_version FROM symbol_library_state WHERE singleton=TRUE");
    const secondPool = new Pool({ connectionString: databaseUrl });

    try {
      const outcomes = await Promise.allSettled([
        new PostgresRepository(pool, testCatalog).initialize(),
        new PostgresRepository(secondPool, testCatalog).initialize()
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);

      const initialVersions = await pool.query("SELECT version FROM symbol_library_versions WHERE item_id=$1", [itemId]);
      const seedReleases = await pool.query("SELECT version FROM symbol_library_catalog_releases WHERE source=$1", [source]);
      expect(initialVersions.rows.map((row) => Number(row.version))).toEqual([1]);
      expect(seedReleases.rowCount).toBe(1);

      // A normal later startup must continue to leave administrator edits alone.
      await pool.query("UPDATE catalog_items SET name=$2,item_version=2 WHERE id=$1", [itemId, "Edição humana preservada"]);
      await pool.query(
        `INSERT INTO symbol_library_versions(item_id,version,name,description,category,unit,measurement_type,aliases,change_note)
         SELECT item_id,2,$2,description,category,unit,measurement_type,aliases,'Edição humana de teste'
         FROM symbol_library_versions WHERE item_id=$1 AND version=1`,
        [itemId, "Edição humana preservada"]
      );

      const repeatOutcomes = await Promise.allSettled([
        new PostgresRepository(pool, testCatalog).initialize(),
        new PostgresRepository(secondPool, testCatalog).initialize()
      ]);
      expect(repeatOutcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      const editedItem = await pool.query("SELECT name,item_version FROM catalog_items WHERE id=$1", [itemId]);
      const allVersions = await pool.query("SELECT version FROM symbol_library_versions WHERE item_id=$1 ORDER BY version", [itemId]);
      const allSeedReleases = await pool.query("SELECT version FROM symbol_library_catalog_releases WHERE source=$1", [source]);
      expect(editedItem.rows[0]).toMatchObject({ name: "Edição humana preservada", item_version: 2 });
      expect(allVersions.rows.map((row) => Number(row.version))).toEqual([1, 2]);
      expect(allSeedReleases.rowCount).toBe(1);
    } finally {
      await secondPool.end();
      const seedReleases = await pool.query("SELECT version FROM symbol_library_catalog_releases WHERE source=$1", [source]);
      await pool.query("BEGIN");
      try {
        if (previousState.rowCount) {
          await pool.query("UPDATE symbol_library_state SET current_version=$1 WHERE singleton=TRUE", [previousState.rows[0].current_version]);
        } else {
          await pool.query("DELETE FROM symbol_library_state WHERE singleton=TRUE");
        }
        if (seedReleases.rowCount) await pool.query("DELETE FROM symbol_library_catalog_releases WHERE source=$1", [source]);
        await pool.query("DELETE FROM symbol_library_versions WHERE item_id=$1", [itemId]);
        await pool.query("DELETE FROM catalog_items WHERE id=$1", [itemId]);
        await pool.query("COMMIT");
      } catch (error) {
        await pool.query("ROLLBACK");
        throw error;
      }
    }
  });
});
