import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { createApp } from "../src/interfaces/http/server";
import { Storage } from "../src/infrastructure/storage";
import { catalog, output } from "./fixtures";

describe("API HTTP", () => {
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
    const app = createApp({ repo: repository, storage, catalog, enqueue: async () => undefined, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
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
