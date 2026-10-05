import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PlanvisionError } from "../src/domain/errors";
import { SymbolLibraryInput } from "../src/domain/types";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

function repositoryWithClient(onQuery: (sql: string) => unknown) {
  const client = {
    query: vi.fn(async (sql: string) => onQuery(sql)),
    release: vi.fn()
  };
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async () => { throw new Error("A consulta deveria usar a conexão da transação"); })
  } as unknown as Pool;
  return { repository: new PostgresRepository(pool, catalog), client, pool };
}

describe("transação de conferência PostgreSQL", () => {
  it("usa a mesma conexão para a alteração e faz rollback se a ocorrência não existir", async () => {
    const { repository, client, pool } = repositoryWithClient((sql) => {
      if (sql === "SELECT id FROM analyses WHERE id=$1 FOR UPDATE") return { rowCount: 1, rows: [{ id: "analysis-1" }] };
      if (sql === "SELECT * FROM findings WHERE analysis_id=$1 AND id=$2") return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [] };
    });

    await expect(repository.withReviewTransaction("analysis-1", (transaction) =>
      transaction.updateFinding("missing-finding", { action: "accept" })
    )).rejects.toBeInstanceOf(PlanvisionError);

    expect(pool.query).not.toHaveBeenCalled();
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN",
      "SELECT id FROM analyses WHERE id=$1 FOR UPDATE",
      "SELECT * FROM findings WHERE analysis_id=$1 AND id=$2",
      "ROLLBACK"
    ]);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("não abre uma transação interna ao criar símbolo dentro da revisão", async () => {
    const { repository, client, pool } = repositoryWithClient((sql) => {
      if (sql === "SELECT id FROM analyses WHERE id=$1 FOR UPDATE") return { rowCount: 1, rows: [{ id: "analysis-1" }] };
      if (sql.startsWith("INSERT INTO catalog_items")) throw new Error("falha simulada no cadastro do símbolo");
      return { rowCount: 1, rows: [] };
    });
    const input: SymbolLibraryInput = {
      name: "Símbolo de teste", description: "Descrição", category: "Alarme", unit: "un",
      measurementType: "point", aliases: [], changeNote: "Teste"
    };

    await expect(repository.withReviewTransaction("analysis-1", (transaction) =>
      transaction.createSymbolLibraryItem(input, [])
    )).rejects.toThrow("falha simulada");

    const sql = client.query.mock.calls.map(([statement]) => statement);
    expect(sql.filter((statement) => statement === "BEGIN")).toHaveLength(1);
    expect(sql.filter((statement) => statement === "ROLLBACK")).toHaveLength(1);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
