import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("contrato de persistência do dossiê", () => {
  it("a migração final permite todos os eventos usados pelo código", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/014_analysis_retry_events.sql"), "utf8");
    for (const eventType of [
      "analysis_created",
      "analysis_execution_started",
      "pipeline_result_recorded",
      "human_review_action",
      "analysis_approved",
      "analysis_failed",
      "analysis_retry_requested",
      "ai_reflection_generated",
      "reports_generated"
    ]) {
      expect(migration).toContain(`'${eventType}'`);
    }
  });
});
