import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PostgresRepository } from "../src/infrastructure/persistence/postgres-repository";
import { catalog } from "./fixtures";

describe("paginação do repositório PostgreSQL", () => {
  it("ancora o cursor em uma análise do mesmo escopo de proprietário", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const repository = new PostgresRepository({ query } as unknown as Pool, catalog);
    const cursorId = "018f7b9a-0246-7abc-8def-0123456789ab";
    const owners = ["018f7b9a-0246-7abc-8def-012345678901"];

    const page = await repository.listAnalysesPage({ ownerUserIds: owners, cursor: { id: cursorId }, limit: 20 });

    expect(page).toEqual({ analyses: [], hasMore: false });
    expect(query).toHaveBeenCalledOnce();
    const [sql, values] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("(created_at,id)<(SELECT cursor_analysis.created_at,cursor_analysis.id");
    expect(sql).toContain("cursor_analysis.owner_user_id=ANY($1::uuid[])");
    expect(sql).toContain("ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4");
    expect(values).toEqual([owners, cursorId, 21, 0]);
  });

  it("retorna página vazia se o cursor não pertence ao usuário filtrado", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const repository = new PostgresRepository({ query } as unknown as Pool, catalog);

    await repository.listAnalysesPage({ ownerUserId: "018f7b9a-0246-7abc-8def-012345678901", cursor: { id: "018f7b9a-0246-7abc-8def-0123456789ab" } });

    const [sql] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("cursor_analysis.owner_user_id=$1");
  });
});
