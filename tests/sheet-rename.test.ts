import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AccessControlService } from "../src/application/access-control";
import { AccessControlRepository, Principal } from "../src/domain/access-control";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { createApp } from "../src/interfaces/http/server";
import { catalog, output } from "./fixtures";

const at = "2026-10-05T00:00:00.000Z";
function account(id: string, permissions: string[]): Principal {
  return {
    id, username: id, displayName: id, active: true, superadmin: false, registrationStatus: "approved", createdAt: at,
    permissions: permissions.map((permission) => ({ permission, canDelegate: false, grantedAt: at })) as Principal["permissions"]
  };
}

async function setup(principal?: Principal) {
  const root = await mkdtemp(path.join(os.tmpdir(), "planvision-sheet-rename-"));
  const storage = new Storage(root); await storage.init();
  const repo = new MemoryRepository(catalog);
  const own = randomUUID();
  const foreign = randomUUID();
  for (const [id, owner] of [[own, principal?.id], [foreign, "other-user"]] as const) {
    await repo.createAnalysis({ id, ownerUserId: owner, name: "A", originalFilename: "a.pdf", inputSha256: id, catalogVersion: catalog.version });
    await repo.savePipelineOutput(id, output);
  }
  const accessControl = principal ? new AccessControlService({
    resolveSession: vi.fn(async () => ({ principal, expiresAt: "2026-10-05T08:00:00.000Z" })),
    managedUserIds: vi.fn(async () => []),
    userManages: vi.fn(async () => false)
  } as unknown as AccessControlRepository) : undefined;
  const app = createApp({ repo, storage, catalog, accessControl, enqueue: async () => undefined,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { "content-type": "application/json", cookie: "planvision_session=s", origin: base };
  const patch = (analysisId: string, sheetId: string, body: unknown) =>
    fetch(`${base}/api/v1/analyses/${analysisId}/sheets/${sheetId}`, { method: "PATCH", headers, body: JSON.stringify(body) });
  return { repo, own, foreign, patch, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("renomear prancha", () => {
  it("renomeia, persiste, preserva o original e registra no dossiê", async () => {
    const ctx = await setup();
    try {
      const [sheet] = await ctx.repo.listSheets(ctx.own);
      const response = await ctx.patch(ctx.own, sheet.id, { name: "  Térreo — hidrantes  " });
      expect(response.status).toBe(200);
      const body = await response.json() as { sheet: { name: string; originalName: string; renamed: boolean } };
      expect(body.sheet).toMatchObject({ name: "Térreo — hidrantes", originalName: sheet.name, renamed: true });
      const listed = await ctx.repo.listSheets(ctx.own);
      expect(listed[0]).toMatchObject({ name: "Térreo — hidrantes", originalName: sheet.name, renamed: true });
      const events = await ctx.repo.listAnalysisDossierEvents(ctx.own);
      expect(events.at(-1)).toMatchObject({ eventType: "analysis_metadata_updated", payload: { field: "sheet_name", sheetId: sheet.id, previousValue: sheet.name, value: "Térreo — hidrantes" } });
      const back = await ctx.patch(ctx.own, sheet.id, { name: sheet.name });
      expect(((await back.json()) as { sheet: { renamed: boolean } }).sheet.renamed).toBe(false);
    } finally { await ctx.close(); }
  });

  it("rejeita nome vazio, longo demais, com caracteres de controle e campos extras", async () => {
    const ctx = await setup();
    try {
      const [sheet] = await ctx.repo.listSheets(ctx.own);
      for (const name of ["", "   ", "x".repeat(121), "a\u0007b", "linha\nquebrada"]) {
        expect((await ctx.patch(ctx.own, sheet.id, { name })).status, JSON.stringify(name)).toBe(400);
      }
      expect((await ctx.patch(ctx.own, sheet.id, { name: "ok", extra: 1 })).status).toBe(400);
      expect((await ctx.patch(ctx.own, sheet.id, { name: "x".repeat(120) })).status).toBe(200);
    } finally { await ctx.close(); }
  });

  it("devolve 404 para prancha inexistente ou de outra análise", async () => {
    const ctx = await setup();
    try {
      const [other] = await ctx.repo.listSheets(ctx.foreign);
      expect((await ctx.patch(ctx.own, "nao-existe", { name: "X" })).status).toBe(404);
      expect((await ctx.patch(ctx.own, other.id, { name: "X" })).status).toBe(404);
      expect((await ctx.patch(randomUUID(), other.id, { name: "X" })).status).toBe(404);
    } finally { await ctx.close(); }
  });

  it("exige permissão de revisão e acesso à análise", async () => {
    const reader = await setup(account("reader", ["analyses.read_own"]));
    try {
      const [sheet] = await reader.repo.listSheets(reader.own);
      expect((await reader.patch(reader.own, sheet.id, { name: "X" })).status).toBe(403);
      expect((await reader.repo.listSheets(reader.own))[0].name).toBe(sheet.name);
    } finally { await reader.close(); }
    const reviewer = await setup(account("reviewer", ["analyses.read_own", "analyses.review_own"]));
    try {
      const [mine] = await reviewer.repo.listSheets(reviewer.own);
      const [theirs] = await reviewer.repo.listSheets(reviewer.foreign);
      expect((await reviewer.patch(reviewer.own, mine.id, { name: "Minha" })).status).toBe(200);
      expect((await reviewer.patch(reviewer.foreign, theirs.id, { name: "Alheia" })).status).toBe(403);
      expect((await reviewer.repo.listSheets(reviewer.foreign))[0].name).toBe(theirs.name);
    } finally { await reviewer.close(); }
  });

  it("a migração adiciona a coluna display_name com limite de 120", async () => {
    const sql = await readFile(path.resolve(process.cwd(), "migrations/021_sheet_display_name.sql"), "utf8");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS display_name TEXT");
    expect(sql).toMatch(/BETWEEN 1 AND 120/);
  });
});
