import express from "express";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisTraceLogger } from "../src/infrastructure/logger";
import { captureHttpException, captureQueueException, flushErrorTracking, initializeErrorTracking, sanitizeSentryEvent } from "../src/infrastructure/error-tracking";
import { hasMetricsAccess, isLoopbackAddress, requestObservabilityMiddleware, startMetricsServer, startWorkerMetricsServer } from "../src/infrastructure/http-observability";
import { metricsRegistry, recordAnalysisFinal } from "../src/infrastructure/observability-metrics";
import { currentObservabilityContext, runWithObservabilityContext } from "../src/infrastructure/observability-context";
import { createApp } from "../src/interfaces/http/server";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { Storage } from "../src/infrastructure/storage";
import { catalog } from "./fixtures";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta local indisponível");
  return address.port;
}

async function close(server: Server): Promise<void> {
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

afterEach(async () => {
  initializeErrorTracking({});
});

describe("observabilidade HTTP", () => {
  it("devolve um request id e preserva o contexto em logs e trilhas de job", async () => {
    const app = express();
    app.use(requestObservabilityMiddleware);
    app.get("/check", (_req, res) => res.json({ requestId: currentObservabilityContext()?.requestId }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta local indisponível");
    try {
      const acceptedId = "trusted-proxy:request-42";
      const response = await fetch(`http://127.0.0.1:${address.port}/check`, { headers: { "X-Request-Id": acceptedId } });
      expect(response.headers.get("x-request-id")).toBe(acceptedId);
      expect(await response.json()).toEqual({ requestId: acceptedId });

      const delegate = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const trace = new AnalysisTraceLogger(delegate, "analysis-job-42");
      await runWithObservabilityContext({ requestId: "job:request-42", analysisId: "analysis-job-42", executionAttempt: 3 }, async () => {
        trace.info("queue_processor_started", { stage: "inspect" });
      });
      expect(trace.events[0]).toMatchObject({ requestId: "job:request-42", analysisId: "analysis-job-42", executionAttempt: 3 });
      expect(delegate.info).toHaveBeenCalledWith("queue_processor_started", expect.objectContaining({ requestId: "job:request-42", executionAttempt: 3 }));
    } finally {
      await close(server);
    }
  });

  it("não expõe métricas no app público nem confia em request id vindo pelo túnel", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-public-metrics-"));
    const storage = new Storage(root);
    await storage.init();
    const repo = new MemoryRepository(catalog);
    const app = createApp({ repo, storage, catalog, enqueue: async () => undefined, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta HTTP indisponível");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/metrics`, {
        headers: {
          "X-Request-Id": "external-id-from-cloudflare",
          "CF-Connecting-IP": "198.51.100.42",
          "X-Forwarded-For": "127.0.0.1"
        }
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("x-request-id")).not.toBe("external-id-from-cloudflare");
      expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/i);
    } finally {
      await close(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serve métricas Prometheus apenas por listener de loopback", async () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("203.0.113.10")).toBe(false);
    expect(hasMetricsAccess("203.0.113.10", "Bearer scraping-secret", "scraping-secret")).toBe(false);
    expect(hasMetricsAccess("127.0.0.1", undefined)).toBe(true);
    expect(hasMetricsAccess("127.0.0.1", undefined, "scraping-secret")).toBe(false);
    expect(hasMetricsAccess("127.0.0.1", "Bearer scraping-secret", "scraping-secret")).toBe(true);

    const webServer = await startMetricsServer(0);
    const webAddress = webServer.address();
    if (!webAddress || typeof webAddress === "string") throw new Error("porta de métricas web indisponível");
    try {
      const response = await fetch(`http://127.0.0.1:${webAddress.port}/metrics`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("planvision_http_requests_total");
    } finally {
      await close(webServer);
    }

    const workerServer = await startWorkerMetricsServer(0);
    const address = workerServer.address();
    if (!address || typeof address === "string") throw new Error("porta local indisponível");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(body).toContain("planvision_http_requests_total");
      expect(body).toContain("planvision_analyses_final_total");
      expect(body).toContain("planvision_analysis_duration_seconds");
      expect(body).toContain("planvision_python_inspection_duration_seconds");
      expect(body).toContain("planvision_analysis_queue_jobs");
      expect(body).toContain("planvision_ai_calls_total");
      expect(body).toContain("planvision_ai_call_duration_seconds");
      expect(body).toContain("planvision_ai_tokens_total");
    } finally {
      await close(workerServer);
    }
  });

  it("conta uma vez cada análise por estado final apesar de falha, recuperação e retentativa", async () => {
    const readCounter = async (status: string): Promise<number> => {
      const exposition = await metricsRegistry.metrics();
      const match = exposition.match(new RegExp(`planvision_analyses_final_total\\{[^}]*status="${status}"[^}]*\\}\\s+([0-9.]+)`));
      return Number(match?.[1] || 0);
    };
    const failedBefore = await readCounter("failed");
    const reviewBefore = await readCounter("ready_for_review");
    const analysisId = "same-analysis-across-queue-events";
    recordAnalysisFinal(analysisId, "failed");
    recordAnalysisFinal(analysisId, "failed");
    recordAnalysisFinal(analysisId, "failed");
    recordAnalysisFinal(analysisId, "ready_for_review");
    recordAnalysisFinal(analysisId, "ready_for_review");
    expect(await readCounter("failed")).toBe(failedBefore + 1);
    expect(await readCounter("ready_for_review")).toBe(reviewBefore + 1);
  });
});

describe("captura de erros", () => {
  it("envia erros HTTP e de job ao envelope compatível e remove valores sensíveis", async () => {
    const envelopes: string[] = [];
    const sensitiveValues = {
      password: ["hunt", "er2"].join(""),
      privateKey: ["private", "-key"].join(""),
      userToken: ["user", "-secret"].join(""),
      cookieToken: ["cookie", "-secret"].join(""),
      jobKey: ["job", "-secret"].join("")
    };
    const fakeServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        envelopes.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200).end();
      });
    });
    const port = await listen(fakeServer);
    initializeErrorTracking({ dsn: `http://abc123@127.0.0.1:${port}/1`, environment: "test", tracesSampleRate: 0 });
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-sentry-http-"));
    const storage = new Storage(root);
    await storage.init();
    const repo = new MemoryRepository(catalog);
    vi.spyOn(repo, "listAnalysesPage").mockRejectedValue(new Error(`password=${sensitiveValues.password} api_key=${sensitiveValues.privateKey}`));
    const app = createApp({
      repo, storage, catalog, enqueue: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    const appServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => appServer.once("listening", resolve));
    const appAddress = appServer.address();
    if (!appAddress || typeof appAddress === "string") throw new Error("porta HTTP indisponível");
    try {
      const response = await fetch(`http://127.0.0.1:${appAddress.port}/api/v1/analyses`, {
        headers: { authorization: `Bearer ${sensitiveValues.userToken}`, cookie: `planvision_session=${sensitiveValues.cookieToken}` }
      });
      expect(response.status).toBe(500);
      captureQueueException(new Error(`TYPESAFE_API_KEY=${sensitiveValues.jobKey}`), { analysisId: "analysis-job", executionAttempt: 2, jobId: "job-42" });
      expect(await flushErrorTracking(5_000)).toBe(true);

      expect(envelopes.length).toBeGreaterThanOrEqual(2);
      const envelopeText = envelopes.join("\n");
      for (const value of Object.values(sensitiveValues)) {
        expect(envelopeText).not.toContain(value);
      }
      expect(envelopeText).toContain("analysis_queue");
      expect(envelopeText).toContain("execution_attempt");

      const safe = sanitizeSentryEvent({
        request: { url: "https://example.test/reset?code=123456", headers: { authorization: `Bearer ${sensitiveValues.userToken}`, cookie: `session=${sensitiveValues.cookieToken}` }, cookies: { session: sensitiveValues.cookieToken }, data: { password: sensitiveValues.password } },
        extra: {
          apiKey: sensitiveValues.privateKey,
          key: "google-key-secret",
          api_key: "snake-api-key-secret",
          apikey: "compact-api-key-secret",
          token: "query-token-secret",
          email: "private@example.test"
        },
        breadcrumbs: [{ data: {
          url: "https://example.test/callback?key=breadcrumb-key-secret&ok=1",
          http: { query: "?key=http-key-secret&api_key=http-api-key-secret&apikey=http-apikey-secret&token=http-token-secret&email=http-email-secret" }
        } }],
        message: `password=${sensitiveValues.password}`
      });
      const json = JSON.stringify(safe);
      for (const value of [
        ...Object.values(sensitiveValues), "123456", "google-key-secret", "snake-api-key-secret", "compact-api-key-secret",
        "query-token-secret", "private@example.test", "breadcrumb-key-secret", "http-key-secret", "http-api-key-secret",
        "http-apikey-secret", "http-token-secret", "http-email-secret"
      ]) expect(json).not.toContain(value);
      expect(json).toContain("<redacted>");
    } finally {
      await close(appServer);
      await rm(root, { recursive: true, force: true });
      await flushErrorTracking(1_000);
      await close(fakeServer);
    }
  });

  it("não tenta enviar sem DSN", async () => {
    let requests = 0;
    const fakeServer = createServer((_req, res) => { requests += 1; res.writeHead(200).end(); });
    await listen(fakeServer);
    initializeErrorTracking({});
    captureHttpException(new Error("sem DSN"), { requestId: "no-dsn" });
    captureQueueException(new Error("sem DSN"), { analysisId: "no-dsn" });
    await flushErrorTracking();
    expect(requests).toBe(0);
    await close(fakeServer);
  });
});

describe("registro de IA por análise", () => {
  it("expõe o resumo persistido na API da análise e no dossiê", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-ai-usage-api-"));
    const storage = new Storage(root);
    await storage.init();
    const repo = new MemoryRepository(catalog);
    const id = "fe6233a9-9484-4bb3-a1c6-ad5de8791261";
    await repo.createAnalysis({ id, name: "Uso IA", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repo.recordAnalysisAiUsage(id, {
      provider: "jev", model: "jev-latest", inputTokens: 120, outputTokens: 30,
      latencyMs: 800, success: true, fromCache: false, estimatedCostUsd: 0.00006, costStatus: "estimated"
    });
    const app = createApp({ repo, storage, catalog, enqueue: async () => undefined, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta HTTP indisponível");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${id}`);
      const body = await response.json() as { aiUsage: Record<string, unknown> };
      expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/i);
      expect(body.aiUsage).toMatchObject({ calls: 1, successes: 1, cacheHits: 0, inputTokens: 120, outputTokens: 30, estimatedCostUsd: 0.00006, costStatus: "estimated" });

      const usageResponse = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${id}/ai-usage`);
      const usageBody = await usageResponse.json() as { analysisId: string; usage: Record<string, unknown> };
      expect(usageBody).toMatchObject({ analysisId: id, usage: { calls: 1, inputTokens: 120, outputTokens: 30 } });

      const dossierResponse = await fetch(`http://127.0.0.1:${address.port}/api/v1/analyses/${id}/dossier`);
      const dossier = await dossierResponse.json() as { aiUsage: Record<string, unknown>; memorial: string };
      expect(dossier.aiUsage).toMatchObject({ calls: 1, estimatedCostUsd: 0.00006 });
      expect(dossier.memorial).toContain("Uso e custo de IA");
      expect(dossier.memorial).toContain("0.000060 USD estimados");

      const accessControl = {
        resolveSession: async (token?: string) => token === "superadmin-cookie"
          ? { principal: { id: "superadmin-1", superadmin: true }, expiresAt: new Date(Date.now() + 60_000).toISOString() }
          : token === "member-cookie"
            ? { principal: { id: "member-1", superadmin: false }, expiresAt: new Date(Date.now() + 60_000).toISOString() }
            : undefined
      };
      const summarySpy = vi.spyOn(repo, "summarizeAnalysisAiUsageBetween");
      const usageSpy = vi.spyOn(repo, "listAnalysisAiUsage");
      const adminApp = createApp({
        repo, storage, catalog, accessControl: accessControl as never, enqueue: async () => undefined,
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
      });
      const adminServer = adminApp.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => adminServer.once("listening", resolve));
      const adminAddress = adminServer.address();
      if (!adminAddress || typeof adminAddress === "string") throw new Error("porta administrativa indisponível");
      try {
        const unauthenticated = await fetch(`http://127.0.0.1:${adminAddress.port}/api/v1/admin/ai-usage/summary`);
        expect(unauthenticated.status).toBe(401);
        expect(summarySpy).not.toHaveBeenCalled();
        const unauthenticatedAnalysisUsage = await fetch(`http://127.0.0.1:${adminAddress.port}/api/v1/analyses/${id}/ai-usage`);
        expect(unauthenticatedAnalysisUsage.status).toBe(401);
        expect(usageSpy).not.toHaveBeenCalled();
        const memberSummary = await fetch(`http://127.0.0.1:${adminAddress.port}/api/v1/admin/ai-usage/summary`, {
          headers: { cookie: "planvision_session=member-cookie" }
        });
        expect(memberSummary.status).toBe(403);
        expect(summarySpy).not.toHaveBeenCalled();

        const summaryResponse = await fetch(`http://127.0.0.1:${adminAddress.port}/api/v1/admin/ai-usage/summary`, {
          headers: { cookie: "planvision_session=superadmin-cookie" }
        });
        const summary = await summaryResponse.json() as { analyses: number; groups: Array<Record<string, unknown>> };
        expect(summaryResponse.status).toBe(200);
        expect(summary).toMatchObject({ analyses: 1, groups: [{ provider: "jev", model: "jev-latest", status: "success", calls: 1, inputTokens: 120, outputTokens: 30, estimatedCostUsd: 0.00006 }] });

        const authorizedAnalysisUsage = await fetch(`http://127.0.0.1:${adminAddress.port}/api/v1/analyses/${id}/ai-usage`, {
          headers: { cookie: "planvision_session=superadmin-cookie" }
        });
        expect(authorizedAnalysisUsage.status).toBe(200);
      } finally {
        await close(adminServer);
      }
    } finally {
      await close(server);
      await rm(root, { recursive: true, force: true });
    }
  });
});
