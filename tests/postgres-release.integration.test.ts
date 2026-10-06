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
});
