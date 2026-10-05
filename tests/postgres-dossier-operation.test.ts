import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

describe("eventos operacionais do dossiê PostgreSQL", () => {
  it("preserva a última etapa observada antes de marcar uma análise como falha", async () => {
    let recordedFailurePayload: Record<string, unknown> | undefined;
    const client = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        if (sql === "SELECT progress_stage, progress_percent FROM analyses WHERE id=$1 FOR UPDATE") {
          return { rowCount: 1, rows: [{ progress_stage: "Muse descrevendo candidatos da prancha 2", progress_percent: 48 }] };
        }
        if (sql.startsWith("INSERT INTO analysis_dossier_events")) {
          recordedFailurePayload = JSON.parse(String(values[6])) as Record<string, unknown>;
          return { rowCount: 1, rows: [] };
        }
        if (sql.startsWith("SELECT COALESCE(MAX(sequence_number)")) return { rowCount: 1, rows: [{ next: 2 }] };
        return { rowCount: 1, rows: [{ id: "analysis-1" }] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
    const repository = new PostgresRepository(pool, catalog);

    await repository.failAnalysis("analysis-1", "ANALYSIS_FAILED", "erro de processamento");

    expect(recordedFailurePayload).toMatchObject({
      code: "ANALYSIS_FAILED",
      failedAtStage: "Muse descrevendo candidatos da prancha 2",
      lastProgressPercent: 48
    });
    expect(client.query.mock.calls.map(([sql]) => sql)).toContain("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
