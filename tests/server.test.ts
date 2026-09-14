import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../src/memory-repository";
import { createApp } from "../src/server";
import { Storage } from "../src/storage";
import { catalog } from "./fixtures";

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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
