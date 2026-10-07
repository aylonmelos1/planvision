import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AccessControlService } from "../src/application/access-control";
import { AccessControlRepository, Principal } from "../src/domain/access-control";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { createApp } from "../src/interfaces/http/server";
import { catalog } from "./fixtures";

const at = "2026-10-05T00:00:00.000Z";
function account(id: string, grants: Principal["permissions"] = []): Principal {
  return {
    id, username: id, displayName: id, active: true, superadmin: false,
    registrationStatus: "approved", createdAt: at, permissions: grants
  };
}
function grant(permission: Principal["permissions"][number]["permission"], canDelegate = false): Principal["permissions"][number] {
  return { permission, canDelegate, grantedAt: at };
}

describe("segregação de rotas por permissão", () => {
  it("lista para o superadministrador contas ativas sem gestor e impede cache compartilhado", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-access-user-query-"));
    const storage = new Storage(root); await storage.init();
    const superadmin: Principal = { ...account("admin", []), superadmin: true };
    const johnatan: Principal = { ...account("johnatan", []), displayName: "Johnatan", managerUserId: undefined };
    const accessRepository = {
      resolveSession: vi.fn(async () => ({ principal: superadmin, expiresAt: "2026-10-05T08:00:00.000Z" })),
      listUsers: vi.fn(async () => [superadmin, johnatan])
    } as unknown as AccessControlRepository;
    const accessControl = new AccessControlService(accessRepository);
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl,
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const response = await fetch(`${base}/api/v1/admin/access/users/query`, {
        method: "POST",
        headers: { cookie: "planvision_session=admin-session", origin: base, "content-type": "application/json" },
        body: "{}"
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const payload = await response.json() as { users: Array<{ id: string; displayName: string }> };
      expect(payload.users.map((user) => user.id)).toEqual(["admin", "johnatan"]);
      expect(payload.users[1].displayName).toBe("Johnatan");
      expect(accessRepository.listUsers).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("limita as páginas de análise, biblioteca, configurações e gestão de acesso ao papel correspondente", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-access-pages-"));
    const storage = new Storage(root); await storage.init();
    const principals = new Map<string, Principal>([
      ["analyst", account("analyst", [grant("analyses.create")])],
      ["librarian", account("librarian", [grant("library.read")])],
      ["settings", account("settings", [grant("admin.settings")])],
      ["manager", account("manager", [grant("admin.users", true), grant("access.delegate")])]
    ]);
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => {
        const principal = token ? principals.get(token) : undefined;
        return principal ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" } : undefined;
      })
    } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl,
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    const getPage = (token: string, pathname: string) => fetch(`${base}${pathname}`, { headers: { cookie: `planvision_session=${token}` } });
    try {
      expect((await getPage("analyst", "/app")).status).toBe(200);
      expect((await getPage("analyst", "/admin.html")).status).toBe(403);
      const settingsDenied = await getPage("analyst", "/settings.html");
      expect(settingsDenied.status).toBe(403);
      expect(settingsDenied.headers.get("content-type")).toContain("text/html");
      expect(await settingsDenied.text()).toContain("Você se perdeu por aqui?");
      expect(await (await getPage("analyst", "/access.html")).text()).toContain("Voltar para minha conta");

      expect((await getPage("librarian", "/admin.html")).status).toBe(200);
      expect((await getPage("librarian", "/app")).status).toBe(403);
      expect((await getPage("librarian", "/access.html")).status).toBe(403);

      expect((await getPage("settings", "/settings.html")).status).toBe(200);
      expect((await getPage("settings", "/admin.html")).status).toBe(403);
      expect((await getPage("manager", "/access.html")).status).toBe(200);
      expect((await getPage("manager", "/settings.html")).status).toBe(403);

      const libraryApi = await fetch(`${base}/api/v1/admin/symbols`, { headers: { cookie: "planvision_session=analyst" } });
      expect(libraryApi.status).toBe(403);
      const libraryApiAllowed = await fetch(`${base}/api/v1/admin/symbols`, { headers: { cookie: "planvision_session=librarian" } });
      expect(libraryApiAllowed.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("recusa usuários autenticados sem capacidade de análise na raiz e em assets internos", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-analysis-page-"));
    const storage = new Storage(root); await storage.init();
    const principal = account("reports-only", [grant("learning.read")]);
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => token === "reports-session"
        ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" }
        : undefined)
    } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl,
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      for (const pathname of ["/app", "/app/", "/app/index.html", "/app/unknown.js"]) {
        const response = await fetch(`${base}${pathname}`, { headers: { cookie: "planvision_session=reports-session" } });
        expect(response.status, pathname).toBe(403);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serve uma página 404 de navegação sem converter erros da API em HTML", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-not-found-"));
    const storage = new Storage(root); await storage.init();
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog,
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const notFound = await fetch(`${base}/caminho-que-nao-existe`, { headers: { accept: "text/html" } });
      expect(notFound.status).toBe(404);
      expect(notFound.headers.get("content-type")).toContain("text/html");
      expect(await notFound.text()).toContain("Este caminho não existe.");

      const apiNotFound = await fetch(`${base}/api/v1/analyses/00000000-0000-4000-8000-000000000000`, { headers: { accept: "text/html" } });
      expect(apiNotFound.status).toBe(404);
      expect(apiNotFound.headers.get("content-type")).toContain("application/json");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
