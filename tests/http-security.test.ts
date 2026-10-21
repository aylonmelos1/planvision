import { mkdtemp, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hash } from "bcryptjs";
import { describe, expect, it, vi } from "vitest";
import { EmailAuthenticationService } from "../src/application/email-authentication";
import { AccessControlRepository, AuthRateLimit } from "../src/domain/access-control";
import { config } from "../src/config";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { createApp } from "../src/interfaces/http/server";
import { catalog } from "./fixtures";

async function createStorage(prefix: string): Promise<Storage> {
  const storage = new Storage(await mkdtemp(path.join(os.tmpdir(), prefix)));
  await storage.init();
  return storage;
}

async function start(app: ReturnType<typeof createApp>) {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function close(server: ReturnType<ReturnType<typeof createApp>["listen"]>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe("segurança HTTP", () => {
  it("envia cabeçalhos Helmet compatíveis com o front público e HSTS com origem HTTPS", async () => {
    const storage = await createStorage("planvision-http-headers-");
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      runtimeConfig: { ...config, publicOrigin: "https://planvision.example.test" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    try {
      const html = await fetch(`${base}/login`);
      const api = await fetch(`${base}/healthz`);
      expect(html.status).toBe(200);
      expect(api.status).toBe(200);

      for (const response of [html, api]) {
        const csp = response.headers.get("content-security-policy") || "";
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).toContain("script-src-attr 'none'");
        expect(csp).toContain("upgrade-insecure-requests");
        expect(csp).toContain("style-src-attr 'unsafe-inline'");
        expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        expect(response.headers.get("referrer-policy")).toBe("same-origin");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("strict-transport-security")).toContain("max-age=31536000");
      }
    } finally {
      await close(server);
    }
  });

  it("omite HSTS quando PUBLIC_ORIGIN não usa HTTPS", async () => {
    const storage = await createStorage("planvision-http-no-hsts-");
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      runtimeConfig: { ...config, publicOrigin: "http://planvision.example.test" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    try {
      const response = await fetch(`${base}/healthz`);
      expect(response.status).toBe(200);
      expect(response.headers.get("strict-transport-security")).toBeNull();
      expect(response.headers.get("content-security-policy")).not.toContain("upgrade-insecure-requests");
    } finally {
      await close(server);
    }
  });

  it("devolve 5xx genérico com correlação e registra o erro original completo", async () => {
    const storage = await createStorage("planvision-http-errors-");
    const databaseError = new Error("detalhe interno: senha de banco não deve sair na resposta");
    const errorLog = vi.fn();
    const repository = new MemoryRepository(catalog);
    vi.spyOn(repository, "listAnalysesPage").mockRejectedValue(databaseError);
    const app = createApp({
      repo: repository, storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: errorLog }
    });
    const { server, base } = await start(app);
    try {
      const response = await fetch(`${base}/api/v1/analyses`);
      const body = await response.json() as { error: { code: string; message: string; correlationId: string } };
      expect(response.status).toBe(500);
      expect(body).toMatchObject({ error: { code: "INTERNAL_ERROR", message: "Ocorreu um erro interno. Tente novamente mais tarde." } });
      expect(body.error.correlationId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(response.headers.get("x-correlation-id")).toBe(body.error.correlationId);
      expect(response.headers.get("x-request-id")).toBe(body.error.correlationId);
      expect(JSON.stringify(body)).not.toContain(databaseError.message);
      expect(errorLog).toHaveBeenCalledWith("http_request_failed", expect.objectContaining({
        correlationId: body.error.correlationId,
        error: databaseError,
        errorStack: expect.arrayContaining([expect.stringContaining(databaseError.message)]),
        clientIp: "127.0.0.1"
      }));
    } finally {
      await close(server);
    }
  });

  it("mantém a orientação segura no 503 de configuração administrativa ausente", async () => {
    const storage = await createStorage("planvision-http-admin-unavailable-");
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    try {
      const response = await fetch(`${base}/api/v1/admin/session`);
      const body = await response.json() as { error: { code: string; message: string } };
      expect(response.status).toBe(503);
      expect(body.error).toMatchObject({
        code: "ADMIN_AUTH_NOT_CONFIGURED",
        message: "ADMIN_PASSWORD está ausente ou ainda usa o valor de exemplo. Defina uma senha própria no .env e reinicie o PlanVision."
      });
    } finally {
      await close(server);
    }
  });

  it("usa a mensagem genérica para falhas inesperadas de autenticação", async () => {
    const storage = await createStorage("planvision-http-auth-error-");
    const emailAuthentication = {
      beginLogin: vi.fn(async () => { throw new Error("detalhe interno de autenticação"); })
    } as unknown as EmailAuthenticationService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, emailAuthentication, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    try {
      const response = await fetch(`${base}/api/v1/auth/login/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "operador", password: "senha" })
      });
      const body = await response.json() as { error: { code: string; message: string } };
      expect(response.status).toBe(500);
      expect(body.error).toMatchObject({
        code: "AUTHENTICATION_FAILED",
        message: "Ocorreu um erro interno. Tente novamente mais tarde."
      });
      expect(JSON.stringify(body)).not.toContain("detalhe interno de autenticação");
    } finally {
      await close(server);
    }
  });

  it("usa CF-Connecting-IP somente para um proxy confiável e mantém baldes de login separados", async () => {
    const storage = await createStorage("planvision-http-client-ip-");
    const passwordHash = await hash("Senha-correta-2026", 4);
    const buckets = new Map<string, number>();
    const repository = {
      findUserByUsername: vi.fn(async (username: string) => ({
        id: username, username, email: `${username}@example.test`, displayName: username,
        active: true, registrationStatus: "approved" as const, passwordHash
      })),
      checkAuthRateLimits: vi.fn(async (limits: AuthRateLimit[]) => {
        if (limits.some((limit) => (buckets.get(`${limit.action}:${limit.bucketHash}`) || 0) >= limit.maxRequests)) return false;
        for (const limit of limits) {
          const key = `${limit.action}:${limit.bucketHash}`;
          buckets.set(key, (buckets.get(key) || 0) + 1);
        }
        return true;
      })
    } as unknown as AccessControlRepository;
    const emailAuthentication = new EmailAuthenticationService(repository, {
      isConfigured: () => true,
      sendCode: async () => undefined
    }, "http-security-test-secret-longer-than-32-bytes");
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, emailAuthentication, enqueue: async () => undefined,
      runtimeConfig: { ...config, trustProxy: "loopback", clientIpHeader: "cf-connecting-ip" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    const login = async (username: string, ip: string) => fetch(`${base}/api/v1/auth/login/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ username, password: "senha-incorreta-2026" })
    });
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect((await login(`operador-${attempt}`, "198.51.100.10")).status).toBe(401);
      }
      expect((await login("operador-limite", "198.51.100.10")).status).toBe(429);
      expect((await login("operador-outro-ip", "198.51.100.20")).status).toBe(401);
    } finally {
      await close(server);
    }
  });

  it("ignora o cabeçalho de IP quando a conexão não vem de TRUST_PROXY", async () => {
    const storage = await createStorage("planvision-http-untrusted-proxy-");
    const beginLogin = vi.fn(async (_username: string, _password: string, clientKey: string) => {
      return { challengeId: clientKey, method: "email" as const };
    });
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      emailAuthentication: { beginLogin } as unknown as EmailAuthenticationService,
      runtimeConfig: { ...config, trustProxy: "10.0.0.0/8", clientIpHeader: "cf-connecting-ip" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const { server, base } = await start(app);
    try {
      const response = await fetch(`${base}/api/v1/auth/login/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.99" },
        body: JSON.stringify({ username: "operador", password: "senha-incorreta-2026" })
      });
      expect(response.status).toBe(200);
      const clientIp = beginLogin.mock.calls[0][2];
      expect(clientIp).not.toBe("203.0.113.99");
      expect(clientIp).toMatch(/127\.0\.0\.1|::1/);
    } finally {
      await close(server);
    }
  });

  it("mantém as páginas HTML sem scripts inline ou handlers incompatíveis com CSP", async () => {
    const publicDirectory = path.resolve(process.cwd(), "public");
    const collectHtml = async (directory: string): Promise<string[]> => {
      const entries = await readdir(directory, { withFileTypes: true });
      const nested = await Promise.all(entries.map(async (entry) => {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) return collectHtml(fullPath);
        return entry.name.endsWith(".html") ? [fullPath] : [];
      }));
      return nested.flat();
    };
    const files = await collectHtml(publicDirectory);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const html = await readFile(file, "utf8");
      expect(html, path.relative(publicDirectory, file)).not.toMatch(/<script\b(?![^>]*\bsrc\s*=)[^>]*>/i);
      expect(html, path.relative(publicDirectory, file)).not.toMatch(/\son[a-z]+\s*=/i);
      expect(html, path.relative(publicDirectory, file)).not.toMatch(/<style\b/i);
    }
  });
});
