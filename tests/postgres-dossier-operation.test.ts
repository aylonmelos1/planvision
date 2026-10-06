import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

describe("eventos operacionais do dossiê PostgreSQL", () => {
  it("preserva a última etapa observada antes de marcar uma análise como falha", async () => {
    let recordedFailurePayload: Record<string, unknown> | undefined;
    const client = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        if (sql === "SELECT status, execution_attempt, progress_stage, progress_percent FROM analyses WHERE id=$1 FOR UPDATE") {
          return { rowCount: 1, rows: [{ status: "detecting", execution_attempt: 0, progress_stage: "Muse descrevendo candidatos da prancha 2", progress_percent: 48 }] };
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

  it("registra a limpeza de arquivos antes da exclusão em cascata na mesma transação", async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql === "SELECT status FROM analyses WHERE id=$1 FOR UPDATE") {
          return { rowCount: 1, rows: [{ status: "ready_for_review" }] };
        }
        return { rowCount: 1, rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client), query: vi.fn() } as unknown as Pool;
    const repository = new PostgresRepository(pool, catalog);

    await repository.deleteAnalysis("analysis-1");

    const cleanupIntent = statements.findIndex((sql) => sql.startsWith("INSERT INTO analysis_storage_cleanup"));
    const deleteAnalysis = statements.findIndex((sql) => sql === "DELETE FROM analyses WHERE id=$1");
    expect(cleanupIntent).toBeGreaterThan(statements.indexOf("BEGIN"));
    expect(cleanupIntent).toBeLessThan(deleteAnalysis);
    expect(statements.indexOf("COMMIT")).toBeGreaterThan(deleteAnalysis);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
