import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PostgresAccessControlRepository } from "../src/infrastructure/persistence/postgres-access-control";

describe("PostgresAccessControlRepository", () => {
  it("registra a criação do superadmin inicial na mesma transação do bootstrap", async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return sql.includes("SELECT 1 FROM access_users")
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
    const repository = new PostgresAccessControlRepository(pool);

    await repository.bootstrapSuperadmin({
      username: "admin",
      displayName: "Administrador",
      passwordHash: "bcrypt-hash"
    });

    const userInsert = calls.find((call) => call.sql.includes("INSERT INTO access_users"));
    const auditInsert = calls.find((call) => call.sql.includes("INSERT INTO access_audit_events"));
    expect(userInsert?.values?.[0]).toBeTruthy();
    expect(auditInsert?.values?.slice(0, 4)).toEqual([
      userInsert?.values?.[0],
      userInsert?.values?.[0],
      "user_created",
      null
    ]);
    expect(JSON.parse(String(auditInsert?.values?.[4]))).toEqual({ source: "environment_bootstrap", superadmin: true });
    expect(calls.at(-1)?.sql).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("mantém descendentes visíveis ao atravessar um gestor desativado", async () => {
    let sql = "";
    const pool = {
      query: vi.fn(async (query: string) => {
        sql = query;
        return { rowCount: 1, rows: [{ id: "active-grandchild" }] };
      })
    } as unknown as Pool;
    const repository = new PostgresAccessControlRepository(pool);

    await expect(repository.managedUserIds("active-manager")).resolves.toEqual(["active-grandchild"]);
    expect(sql).toContain("WITH RECURSIVE team");
    expect(sql).not.toMatch(/active\s*=\s*TRUE/i);
  });

  it("recupera somente superadmin existente e revoga sessões na mesma transação auditada", async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes("SELECT id FROM access_users WHERE username_normalized")) {
          return { rowCount: 1, rows: [{ id: "existing-superadmin" }] };
        }
        return { rowCount: 1, rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
    const repository = new PostgresAccessControlRepository(pool);

    await repository.recoverSuperadminPassword({
      usernameNormalized: "admin",
      newPasswordHash: "bcrypt-hash",
      recoveredAt: "2026-10-05T12:00:00.000Z"
    });

    expect(calls.some((call) => call.sql.includes("superadmin=TRUE AND active=TRUE FOR UPDATE"))).toBe(true);
    expect(calls.find((call) => call.sql.startsWith("UPDATE access_users"))?.values).toEqual([
      "existing-superadmin", "bcrypt-hash", "2026-10-05T12:00:00.000Z"
    ]);
    expect(calls.find((call) => call.sql.startsWith("UPDATE access_sessions"))?.values).toEqual([
      "existing-superadmin", "2026-10-05T12:00:00.000Z"
    ]);
    const audit = calls.find((call) => call.sql.includes("INSERT INTO access_audit_events"));
    expect(audit?.values?.slice(0, 4)).toEqual([
      "existing-superadmin", "existing-superadmin", "superadmin_recovered", null
    ]);
    expect(JSON.parse(String(audit?.values?.[4]))).toEqual({ source: "local_operator_cli" });
    expect(calls.at(-1)?.sql).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("não cria nem promove conta quando o nome não pertence a um superadmin ativo", async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql);
        return sql.includes("SELECT id FROM access_users WHERE username_normalized")
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [] };
      }),
      release: vi.fn()
    };
    const repository = new PostgresAccessControlRepository({ connect: async () => client } as unknown as Pool);

    await expect(repository.recoverSuperadminPassword({
      usernameNormalized: "operador",
      newPasswordHash: "bcrypt-hash",
      recoveredAt: "2026-10-05T12:00:00.000Z"
    })).rejects.toMatchObject({ code: "SUPERADMIN_NOT_FOUND" });
    expect(calls.some((sql) => sql.startsWith("INSERT INTO access_users"))).toBe(false);
    expect(calls.some((sql) => sql.startsWith("UPDATE access_users"))).toBe(false);
    expect(calls.some((sql) => sql.startsWith("UPDATE access_sessions"))).toBe(false);
    expect(calls.at(-1)).toBe("ROLLBACK");
  });
});
