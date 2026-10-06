import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("contrato de persistência do dossiê", () => {
  it("a migração final permite todos os eventos usados pelo código", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/018_analysis_metadata_events.sql"), "utf8");
    for (const eventType of [
      "analysis_created",
      "analysis_execution_started",
      "pipeline_result_recorded",
      "human_review_action",
      "analysis_approved",
      "analysis_failed",
      "analysis_retry_requested",
      "ai_reflection_generated",
      "reports_generated",
      "analysis_metadata_updated"
    ]) {
      expect(migration).toContain(`'${eventType}'`);
    }
  });

  it("mantém o outbox de limpeza independente da exclusão em cascata", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/019_analysis_storage_cleanup.sql"), "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS analysis_storage_cleanup");
    expect(migration).toContain("analysis_id UUID PRIMARY KEY");
    expect(migration).not.toMatch(/REFERENCES\s+analyses/i);
  });
});
