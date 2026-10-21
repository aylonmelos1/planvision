import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { createApp } from "../src/interfaces/http/server";
import { Storage } from "../src/infrastructure/storage";
import { catalog, output } from "./fixtures";
import { AccessControlService } from "../src/application/access-control";
import { EmailAuthenticationService } from "../src/application/email-authentication";
import { AccessControlRepository, Principal } from "../src/domain/access-control";
import { config } from "../src/config";

describe("API HTTP", () => {
  it("mantém as configurações acessíveis quando um provedor está ligado sem chave", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-settings-without-ai-key-"));
    const storage = new Storage(root); await storage.init();
    const principal: Principal = {
      id: randomUUID(), username: "admin", displayName: "Admin", active: true, superadmin: true,
      createdAt: new Date().toISOString(),
      permissions: [{ permission: "admin.settings", canDelegate: false, grantedAt: new Date().toISOString() }]
    };
    const accessControl = {
      resolveSession: vi.fn(async () => ({ principal, expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    } as unknown as AccessControlService;
    const runtimeConfig = {
      ...config,
      jev: { ...config.jev!, enabled: true, apiKey: undefined }
    };
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl,
      getRuntimeConfig: async () => runtimeConfig, databaseSettingsEnabled: true,
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/admin/settings`, {
        headers: { cookie: "planvision_session=settings-test-session" }
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { settings: Array<{ key: string; secretConfigured?: boolean }> };
      expect(body.settings.find((setting) => setting.key === "TYPESAFE_API_KEY")).toMatchObject({ secretConfigured: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("não anuncia uma sessão ativa sem AccessControl e evita o ciclo de next no login", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-auth-unconfigured-"));
    const storage = new Storage(root); await storage.init();
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const protectedPage = await fetch(`${base}/settings.html`, { redirect: "manual" });
      expect(protectedPage.status).toBe(302);
      expect(protectedPage.headers.get("location")).toBe("/login?next=%2Fsettings.html");

      const session = await fetch(`${base}/api/v1/auth/session/check`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}"
      });
      expect(session.status).toBe(503);
      expect(await session.json()).toMatchObject({ error: { code: "AUTHENTICATION_NOT_CONFIGURED" } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("separa liveness de prontidão e não expõe detalhes internos na resposta", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-readiness-"));
    const storage = new Storage(root); await storage.init();
    const checkReadiness = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("detalhe do banco"));
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined,
      checkReadiness, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const liveness = await fetch(`${base}/healthz`);
      expect(liveness.status).toBe(200);
      expect(await liveness.json()).toMatchObject({ ok: true, service: "planvision" });

      const notReady = await fetch(`${base}/readyz`);
      expect(notReady.status).toBe(503);
      const notReadyBody = await notReady.json();
      expect(notReadyBody).toMatchObject({ ready: false, service: "planvision" });
      expect(JSON.stringify(notReadyBody)).not.toContain("detalhe do banco");

      checkReadiness.mockResolvedValue(undefined);
      const ready = await fetch(`${base}/readyz`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ ready: true, service: "planvision" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("não permite que a rota legada crie sessão só com senha e protege os arquivos do app", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-auth-gate-"));
    const storage = new Storage(root); await storage.init();
    const login = vi.fn(async () => ({ token: "password-only-token", session: { principal: {} as Principal, expiresAt: "2026-10-05T08:00:00.000Z" } }));
    const accessControl = { login, resolveSession: vi.fn(async () => undefined) } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const legacy = await fetch(`${base}/api/v1/auth/session`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "secret" })
      });
      expect(legacy.status).toBe(410);
      expect(await legacy.json()).toMatchObject({ error: { code: "LEGACY_AUTH_ENDPOINT" } });
      expect(login).not.toHaveBeenCalled();
      for (const pathname of ["/app", "/app/", "/app/index.html", "/app/private.js", "/admin.html"]) {
        const protectedPage = await fetch(`${base}${pathname}`, { redirect: "manual" });
        expect(protectedPage.status, pathname).toBe(302);
        expect(protectedPage.headers.get("location")).toMatch(/^\/login\?next=/);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("mantém as rotas de login por senha desativadas sem AccessControl", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-legacy-login-"));
    const storage = new Storage(root); await storage.init();
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, adminPassword: "senha-legada",
      enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      for (const pathname of ["/api/v1/auth/session", "/api/v1/admin/session"]) {
        const response = await fetch(`${base}${pathname}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "admin", password: "senha-legada" })
        });
        expect(response.status, pathname).toBe(410);
        expect(await response.json()).toMatchObject({ error: { code: "LEGACY_AUTH_ENDPOINT" } });
        expect(response.headers.get("set-cookie"), pathname).toBeNull();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("cria cookie somente após validar o segundo fator do autenticador", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-auth-otp-"));
    const storage = new Storage(root); await storage.init();
    const principal: Principal = {
      id: "otp-user", username: "operador", displayName: "Operador", email: "operador@example.com",
      emailVerified: true, registrationStatus: "approved", active: true, superadmin: false,
      createdAt: "2026-10-05T00:00:00.000Z", permissions: [{ permission: "analyses.create", canDelegate: false, grantedAt: "2026-10-05T00:00:00.000Z" }]
    };
    const emailAuthentication = {
      beginLogin: vi.fn(async () => ({ challengeId: "11111111-1111-4111-8111-111111111111", method: "totp" as const })),
      verifyLogin: vi.fn(async () => ({ token: "otp-session-token", session: { principal, expiresAt: "2026-10-05T08:00:00.000Z" } })),
      beginRegistration: vi.fn(async () => ({ challengeId: "22222222-2222-4222-8222-222222222222", deliveryHint: "o••••@example.com" })),
      verifyRegistration: vi.fn(async () => ({ registered: true as const, pendingApproval: true as const }))
    } as unknown as EmailAuthenticationService;
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => token === "otp-session-token"
        ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" }
        : undefined)
    } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl, emailAuthentication,
      enqueue: async () => undefined, runtimeConfig: { ...config, publicOrigin: "https://planvision.example.test" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const challenge = await fetch(`${base}/api/v1/auth/login/challenge`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "operador", password: "senha-segura-2026" })
      });
      expect(challenge.status).toBe(200);
      expect(await challenge.json()).toMatchObject({ challengeId: "11111111-1111-4111-8111-111111111111", method: "totp" });
      expect(challenge.headers.get("set-cookie")).toBeNull();

      const verified = await fetch(`${base}/api/v1/auth/login/verify`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId: "11111111-1111-4111-8111-111111111111", code: "012345" })
      });
      expect(verified.status).toBe(200);
      expect(await verified.json()).toMatchObject({ authenticated: true, principal: { id: "otp-user" } });
      expect(verified.headers.get("set-cookie")).toMatch(/planvision_session=otp-session-token;.*Path=\/;.*HttpOnly;.*SameSite=Strict/i);
      expect(verified.headers.get("set-cookie")).toMatch(/;\s*Secure(?:;|$)/i);
      expect(emailAuthentication.verifyLogin).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111", "012345", expect.any(String));
      const protectedPage = await fetch(`${base}/app`, { headers: { cookie: "planvision_session=otp-session-token" } });
      expect(protectedPage.status).toBe(200);
      expect(await protectedPage.text()).toContain("PlanVision");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("bloqueia mutações autenticadas por cookie sem origem da aplicação", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-csrf-"));
    const storage = new Storage(root); await storage.init();
    const principal = {
      id: "user-1", username: "revisor", displayName: "Revisor", active: true, superadmin: false,
      createdAt: "2026-10-05T00:00:00.000Z", permissions: []
    };
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => token === "session-token"
        ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" }
        : undefined),
      logout: vi.fn(async () => undefined)
    } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl, enqueue: async () => undefined,
      runtimeConfig: { ...config, publicOrigin: "https://planvision.example.test" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { cookie: "planvision_session=session-token" };
    try {
      const crossSite = await fetch(`${base}/api/v1/auth/session`, { method: "DELETE", headers: { ...headers, origin: "https://evil.test" } });
      expect(crossSite.status).toBe(403);
      expect(await crossSite.json()).toMatchObject({ error: { code: "CSRF_ORIGIN_REJECTED" } });
      expect(accessControl.logout).not.toHaveBeenCalled();
      const missingOrigin = await fetch(`${base}/api/v1/auth/session`, { method: "DELETE", headers });
      expect(missingOrigin.status).toBe(403);
      expect(accessControl.logout).not.toHaveBeenCalled();

      const requestOrigin = await fetch(`${base}/api/v1/auth/session`, {
        method: "DELETE", headers: { ...headers, origin: "https://planvision.example.test" }
      });
      expect(requestOrigin.status).toBe(200);
      expect(accessControl.logout).toHaveBeenCalledTimes(1);

      const internalHost = await fetch(`${base}/api/v1/auth/session`, { method: "DELETE", headers: { ...headers, origin: base } });
      expect(internalHost.status).toBe(403);
      expect(accessControl.logout).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("protege edição do perfil e mudança de senha pela sessão do próprio usuário", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-profile-"));
    const storage = new Storage(root); await storage.init();
    const principal: Principal = {
      id: "user-profile", username: "operador", displayName: "Operador", active: true, superadmin: false,
      createdAt: "2026-10-05T00:00:00.000Z", permissions: []
    };
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => token === "profile-session"
        ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" }
        : undefined),
      updateOwnProfile: vi.fn(async (_actor: Principal, displayName: string) => ({ ...principal, displayName })),
      changeOwnPassword: vi.fn(async () => undefined)
    } as unknown as AccessControlService;
    const app = createApp({
      repo: new MemoryRepository(catalog), storage, catalog, accessControl, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { cookie: "planvision_session=profile-session", origin: base, "content-type": "application/json" };
    try {
      const profile = await fetch(`${base}/api/v1/auth/profile`, { headers });
      expect(profile.status).toBe(200);
      expect(await profile.json()).toMatchObject({ profile: { id: "user-profile", displayName: "Operador" } });
      const update = await fetch(`${base}/api/v1/auth/profile`, { method: "PATCH", headers, body: JSON.stringify({ displayName: "Operador Atualizado" }) });
      expect(update.status).toBe(200);
      expect(await update.json()).toMatchObject({ profile: { displayName: "Operador Atualizado" } });
      const password = await fetch(`${base}/api/v1/auth/password`, {
        method: "PUT", headers, body: JSON.stringify({ currentPassword: "senha-atual", newPassword: "senha-nova-com-doze" })
      });
      expect(password.status).toBe(200);
      expect(await password.json()).toMatchObject({ saved: true, otherSessionsRevoked: true });
      expect(accessControl.updateOwnProfile).toHaveBeenCalledWith(principal, "Operador Atualizado");
      expect(accessControl.changeOwnPassword).toHaveBeenCalledWith(principal, "senha-atual", "senha-nova-com-doze", "profile-session");
      const invalid = await fetch(`${base}/api/v1/auth/profile`, { method: "PATCH", headers, body: JSON.stringify({ displayName: "" }) });
      expect(invalid.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("recebe PDF, cria análise e não aceita conteúdo que não seja PDF", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-api-"));
    const storage = new Storage(root); await storage.init();
    const app = createApp({ repo: new MemoryRepository(catalog), storage, catalog, enqueue: async () => undefined, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const invalidForm = new FormData(); invalidForm.append("file", new Blob(["not a pdf"], { type: "application/pdf" }), "planta.pdf");
      const invalid = await fetch(`${base}/api/v1/analyses`, { method: "POST", body: invalidForm });
      expect(invalid.status).toBe(400);
      const form = new FormData(); form.append("name", "Laboratório"); form.append("file", new Blob(["%PDF-1.4\n"], { type: "application/pdf" }), "planta.pdf");
      const response = await fetch(`${base}/api/v1/analyses`, { method: "POST", body: form });
      expect(response.status).toBe(202);
      const payload = await response.json() as { analysis: { id: string; name: string; status: string } };
      expect(payload.analysis).toMatchObject({ name: "Laboratório", status: "queued" });
      const fetched = await fetch(`${base}/api/v1/analyses/${payload.analysis.id}`);
      expect(fetched.status).toBe(200);
      await storage.appendText(payload.analysis.id, "artifacts/analysis-trace.jsonl", [
        JSON.stringify({ timestamp: "2026-09-16T12:00:00.000Z", level: "info", event: "queue_job_active", analysisId: payload.analysis.id }),
        JSON.stringify({ timestamp: "2026-09-16T12:00:02.000Z", level: "warn", event: "queue_job_stalled", analysisId: payload.analysis.id })
      ].join("\n") + "\n");
      const trace = await fetch(`${base}/api/v1/analyses/${payload.analysis.id}/events`);
      expect(trace.status).toBe(200);
      expect(await trace.json()).toMatchObject({
        totalEvents: 2,
        lastEventAt: "2026-09-16T12:00:02.000Z",
        lastEvent: "queue_job_stalled",
        lastLevel: "warn",
        traceAvailable: true
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("registra alterações e permite desfazer/refazer pela API", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-history-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Histórico", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    const app = createApp({
      repo: repository,
      storage,
      catalog,
      enqueue: async () => undefined,
      muse: { enabled: true, baseUrl: "https://muse.test/v1", apiKey: "test-only", model: "muse-test" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const originalFetch = globalThis.fetch;
    const museRequests: Record<string, unknown>[] = [];
    let reflectionSourceEventSequenceNumbers: number[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes("muse.test")) {
        const requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        museRequests.push(requestBody);
        const messages = requestBody.messages as Array<Record<string, unknown>>;
        const facts = JSON.parse(String(messages[1].content)) as { evidenceSequenceNumbers: number[] };
        reflectionSourceEventSequenceNumbers = facts.evidenceSequenceNumbers.slice(-2);
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          summary: "A conferência concentrou ações em itens não reconhecidos.",
          observations: ["Houve decisões humanas registradas."],
          improvementOpportunities: ["Revisar a cobertura dos candidatos pendentes."],
          limitations: ["Não há verdade-terreno independente nesta sessão."],
          sourceEventSequenceNumbers: reflectionSourceEventSequenceNumbers
        }) } }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return originalFetch(input, init);
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const initial = await fetch(`${base}/api/v1/analyses/${id}/history`);
      expect(initial.status).toBe(200);
      expect(await initial.json()).toMatchObject({ history: { canUndo: false, canRedo: false } });
      const update = await fetch(`${base}/api/v1/analyses/${id}/findings/${finding.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "accept" })
      });
      expect(update.status).toBe(200);
      expect(await update.json()).toMatchObject({ history: { canUndo: true, canRedo: false, undoLabel: "Aceitar ocorrência" } });
      const feedbackAfterAccept = await fetch(`${base}/api/v1/learning/feedback?analysisId=${id}`);
      expect(feedbackAfterAccept.status).toBe(200);
      expect(await feedbackAfterAccept.json()).toMatchObject({
        total: 1,
        events: [{ action: "accept", label: "class_confirmed", proposedItemId: "hidrante_simples", confirmedItemId: "hidrante_simples", effective: true, features: { source: "vector" } }]
      });
      const undo = await fetch(`${base}/api/v1/analyses/${id}/history/undo`, { method: "POST" });
      expect(undo.status).toBe(200);
      expect(await undo.json()).toMatchObject({ history: { canUndo: false, canRedo: true, redoLabel: "Aceitar ocorrência" } });
      expect((await repository.listFindings(id))[0].reviewStatus).toBe("suggested");
      expect(await (await fetch(`${base}/api/v1/learning/feedback?analysisId=${id}`)).json()).toMatchObject({ total: 0 });
      expect(await (await fetch(`${base}/api/v1/learning/feedback?analysisId=${id}&effectiveOnly=false`)).json()).toMatchObject({ total: 1, events: [{ effective: false }] });
      const redo = await fetch(`${base}/api/v1/analyses/${id}/history/redo`, { method: "POST" });
      expect(redo.status).toBe(200);
      expect((await repository.listFindings(id))[0].reviewStatus).toBe("accepted");
      expect(await (await fetch(`${base}/api/v1/learning/feedback?analysisId=${id}`)).json()).toMatchObject({ total: 1, events: [{ effective: true }] });
      const discard = await fetch(`${base}/api/v1/analyses/${id}/findings/${finding.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reject", discardReasonCode: "outside_plan_area", discardReasonNote: "Está no carimbo" })
      });
      expect(discard.status).toBe(200);
      expect(await discard.json()).toMatchObject({ finding: { discardReasonCode: "outside_plan_area", discardReasonNote: "Está no carimbo" } });
      expect(await (await fetch(`${base}/api/v1/learning/feedback?analysisId=${id}`)).json()).toMatchObject({
        total: 1,
        events: [{ action: "reject", label: "false_positive", discardReasonCode: "outside_plan_area", discardReasonNote: "Está no carimbo" }]
      });
      const dossier = await fetch(`${base}/api/v1/analyses/${id}/dossier`);
      expect(dossier.status).toBe(200);
      const dossierPayload = await dossier.json() as { events: Array<{ eventType: string }>; memorial: string };
      expect(dossierPayload.events[0]).toMatchObject({ eventType: "analysis_created" });
      expect(dossierPayload.memorial).toContain("Fora da área útil da planta");
      const memorial = await fetch(`${base}/api/v1/analyses/${id}/dossier.md`);
      expect(memorial.headers.get("content-type")).toContain("text/markdown");
      expect(await memorial.text()).toContain("Fora da área útil da planta");
      const reflection = await fetch(base + "/api/v1/analyses/" + id + "/dossier/reflection", { method: "POST" });
      expect(reflection.status).toBe(201);
      expect(await reflection.json()).toMatchObject({
        reused: false,
        event: {
          eventType: "ai_reflection_generated",
          payload: { provider: "muse", model: "muse-test", reflection: { summary: "A conferência concentrou ações em itens não reconhecidos." } }
        }
      });
      expect(museRequests).toHaveLength(1);
      expect(JSON.stringify(museRequests[0])).not.toContain("Está no carimbo");
      expect(JSON.stringify(museRequests[0])).not.toContain("observedDescription");
      const repeatedReflection = await fetch(base + "/api/v1/analyses/" + id + "/dossier/reflection", { method: "POST" });
      expect(repeatedReflection.status).toBe(200);
      expect(await repeatedReflection.json()).toMatchObject({ reused: true, event: { eventType: "ai_reflection_generated" } });
      expect(museRequests).toHaveLength(1);
      const reflectedMemorial = await fetch(base + "/api/v1/analyses/" + id + "/dossier.md");
      const reflectedMemorialText = await reflectedMemorial.text();
      expect(reflectedMemorialText).toContain("A conferência concentrou ações em itens não reconhecidos.");
      expect(reflectedMemorialText).toContain(`Eventos citados pela IA: ${reflectionSourceEventSequenceNumbers.map((sequence) => `#${sequence}`).join(", ")}`);
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reverte a alteração quando não consegue gravar o histórico da conferência", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-review-atomic-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Atomicidade", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    vi.spyOn(repository, "recordReviewHistory").mockRejectedValue(new Error("falha simulada ao registrar histórico"));
    const app = createApp({
      repo: repository, storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${id}/findings/${finding.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reject", discardReasonCode: "outside_plan_area" })
      });
      expect(response.status).toBe(500);
      const rolledBackFinding = (await repository.listFindings(id))[0];
      expect(rolledBackFinding.reviewStatus).toBe("suggested");
      expect(rolledBackFinding.discardReasonCode).toBeUndefined();
      expect((await repository.getReviewHistory(id))).toMatchObject({ canUndo: false, canRedo: false });
      expect((await repository.listReviewFeedback({ analysisId: id })).total).toBe(0);
      expect((await repository.listAnalysisDossierEvents(id)).filter((event) => event.eventType === "human_review_action")).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serializa alterações concorrentes e mantém cada fotografia histórica na ordem", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-review-order-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Ordem", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    const app = createApp({
      repo: repository, storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const url = `http://127.0.0.1:${address.port}/api/v1/analyses/${id}/findings/${finding.id}`;
    try {
      const responses = await Promise.all([
        fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) }),
        fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "reject", discardReasonCode: "uncertain" }) })
      ]);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const events = (await repository.listAnalysisDossierEvents(id)).filter((event) => event.eventType === "human_review_action");
      expect(events).toHaveLength(2);
      const transitions = events.map((event) => ({
        before: (event.payload.before as { findings: Array<{ reviewStatus: string }> }).findings[0].reviewStatus,
        after: (event.payload.after as { findings: Array<{ reviewStatus: string }> }).findings[0].reviewStatus
      }));
      expect(transitions[0].before).toBe("suggested");
      expect(["accepted", "rejected"]).toContain(transitions[0].after);
      expect(transitions[0].after).toBe(transitions[1].before);
      expect(["accepted", "rejected"]).toContain(transitions[1].after);
      expect(transitions[1].after).not.toBe(transitions[1].before);
      expect((await repository.listFindings(id))[0].reviewStatus).toBe(transitions[1].after);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("mantém a paginação do histórico acima de 200 análises", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-history-pagination-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    for (let index = 0; index < 205; index += 1) {
      await repository.createAnalysis({
        id: randomUUID(), name: `Projeto ${index + 1}`, originalFilename: `planta-${index + 1}.pdf`,
        inputSha256: `hash-${index + 1}`, catalogVersion: catalog.version
      });
    }
    const principal = {
      id: "superadmin-id", username: "admin", displayName: "Admin", active: true, superadmin: true,
      createdAt: "2026-10-05T00:00:00.000Z", permissions: []
    };
    const accessControl = {
      resolveSession: vi.fn(async (token?: string) => token === "session-token"
        ? { principal, expiresAt: "2026-10-05T08:00:00.000Z" }
        : undefined)
    } as unknown as AccessControlService;
    const app = createApp({
      repo: repository, storage, catalog, accessControl, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses?limit=30&offset=190`, {
        headers: { cookie: "planvision_session=session-token" }
      });
      expect(response.status).toBe(200);
      const payload = await response.json() as { analyses: unknown[]; total: number; limit: number; offset: number };
      expect(payload).toMatchObject({ total: 205, limit: 30, offset: 190 });
      expect(payload.analyses).toHaveLength(15);

      const firstPageResponse = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses?limit=30`, {
        headers: { cookie: "planvision_session=session-token" }
      });
      const firstPage = await firstPageResponse.json() as { analyses: Array<{ id: string }>; hasMore: boolean; nextCursor?: { id: string } };
      expect(firstPageResponse.status).toBe(200);
      expect(firstPage.analyses).toHaveLength(30);
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.nextCursor?.id).toBe(firstPage.analyses.at(-1)?.id);

      const insertedId = randomUUID();
      await repository.createAnalysis({
        id: insertedId, name: "Chegou durante a paginação", originalFilename: "nova.pdf",
        inputSha256: "new-history-entry", catalogVersion: catalog.version
      });
      const nextPageResponse = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses?limit=30&cursorId=${firstPage.nextCursor?.id}`, {
        headers: { cookie: "planvision_session=session-token" }
      });
      const nextPage = await nextPageResponse.json() as { analyses: Array<{ id: string }>; hasMore: boolean };
      expect(nextPageResponse.status).toBe(200);
      expect(nextPage.analyses).toHaveLength(30);
      expect(nextPage.analyses.some((analysis) => firstPage.analyses.some((first) => first.id === analysis.id))).toBe(false);
      expect(nextPage.analyses.some((analysis) => analysis.id === insertedId)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isola o histórico de análises pela permissão de leitura própria", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-analysis-scope-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    const principal: Principal = {
      id: "reader-1", username: "leitor", displayName: "Leitor", active: true, superadmin: false,
      createdAt: "2026-10-05T00:00:00.000Z",
      permissions: [{ permission: "analyses.read_own", canDelegate: false, grantedAt: "2026-10-05T00:00:00.000Z" }]
    };
    const ownAnalysisId = randomUUID();
    const otherAnalysisId = randomUUID();
    await repository.createAnalysis({ id: ownAnalysisId, ownerUserId: principal.id, name: "Minha análise", originalFilename: "minha.pdf", inputSha256: "own", catalogVersion: catalog.version });
    await repository.createAnalysis({ id: otherAnalysisId, ownerUserId: "other-user", name: "Outra análise", originalFilename: "outra.pdf", inputSha256: "other", catalogVersion: catalog.version });
    const accessRepository = {
      resolveSession: vi.fn(async () => ({ principal, expiresAt: "2026-10-05T08:00:00.000Z" })),
      managedUserIds: vi.fn(async () => []),
      userManages: vi.fn(async () => false)
    } as unknown as AccessControlRepository;
    const accessControl = new AccessControlService(accessRepository);
    const app = createApp({
      repo: repository, storage, catalog, accessControl, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses`, {
        headers: { cookie: "planvision_session=session-digest" }
      });
      expect(response.status).toBe(200);
      const payload = await response.json() as { analyses: Array<{ name: string }>; total: number };
      expect(payload.total).toBe(1);
      expect(payload.analyses.map((analysis) => analysis.name)).toEqual(["Minha análise"]);

      const ownAnalysis = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${ownAnalysisId}`, {
        headers: { cookie: "planvision_session=session-digest" }
      });
      expect(ownAnalysis.status).toBe(200);
      const headers = { cookie: "planvision_session=session-digest", origin: `http://127.0.0.1:${address.port}` };
      for (const pathSuffix of ["", "/dossier", "/dossier.md", "/events", "/sheets", "/findings", "/candidates", "/artifacts/csv"]) {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${otherAnalysisId}${pathSuffix}`, { headers });
        expect(response.status, `foreign resource should be denied: ${pathSuffix || "/"}`).toBe(403);
      }
      const deniedMutation = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${otherAnalysisId}/approve`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}"
      });
      expect(deniedMutation.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("devolve uma análise encerrada quando a fila não consegue aceitar o arquivo", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-queue-error-"));
    const storage = new Storage(root); await storage.init();
    const repository = new MemoryRepository(catalog);
    const app = createApp({
      repo: repository,
      storage,
      catalog,
      enqueue: async () => { throw new Error("Redis indisponível"); },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const form = new FormData(); form.append("file", new Blob(["%PDF-1.4\n"], { type: "application/pdf" }), "fila.pdf");
      const response = await fetch(`${base}/api/v1/analyses`, { method: "POST", body: form });
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ analysis: { status: "failed", errorCode: "QUEUE_ENQUEUE_FAILED" } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
