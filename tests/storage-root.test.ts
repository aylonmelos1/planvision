import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Storage } from "../src/infrastructure/storage";

async function setup() {
  const base = await mkdtemp(path.join(os.tmpdir(), "planvision-storage-root-"));
  const realData = path.join(base, "data");
  await mkdir(realData, { recursive: true });
  await mkdir(path.join(base, "release"), { recursive: true });
  const linkedData = path.join(base, "release", "data");
  await symlink(realData, linkedData);
  const storage = new Storage(linkedData);
  await storage.init();
  const jobFile = path.join(realData, "jobs", "preview.png");
  await mkdir(path.dirname(jobFile), { recursive: true });
  await writeFile(jobFile, "x");
  return { base, realData, linkedData, storage, jobFile };
}

describe("raiz de armazenamento canônica", () => {
  it("aceita caminho gravado pelo caminho real", async () => {
    const { storage, jobFile } = await setup();
    expect(storage.safeDownloadPath(jobFile)).toBe(jobFile);
  });

  it("aceita caminho gravado pelo symlink da release", async () => {
    const { storage, linkedData, jobFile } = await setup();
    expect(storage.safeDownloadPath(path.join(linkedData, "jobs", "preview.png"))).toBe(jobFile);
  });

  it("aceita caminho de arquivo que ainda não existe", async () => {
    const { storage, linkedData, realData } = await setup();
    expect(storage.safeDownloadPath(path.join(linkedData, "jobs", "novo", "a.png"))).toBe(path.join(realData, "jobs", "novo", "a.png"));
  });

  it("recusa symlink dentro da raiz que aponta para fora", async () => {
    const { storage, base, realData } = await setup();
    const outside = path.join(base, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "secret.txt"), "s");
    await symlink(outside, path.join(realData, "jobs", "escape"));
    expect(() => storage.safeDownloadPath(path.join(realData, "jobs", "escape", "secret.txt"))).toThrow("escapes storage root");
  });

  it("recusa fuga com ../", async () => {
    const { storage, base, linkedData } = await setup();
    await writeFile(path.join(base, "fora.txt"), "s");
    expect(() => storage.safeDownloadPath(path.join(linkedData, "..", "fora.txt"))).toThrow("escapes storage root");
    expect(() => storage.safeDownloadPath(path.join(linkedData, "jobs", "..", "..", "..", "fora.txt"))).toThrow("escapes storage root");
  });

  it("grava uploads e artefatos com caminho canônico", async () => {
    const { storage, realData } = await setup();
    const id = "11111111-2222-3333-4444-555555555555";
    expect(storage.rootDirectory()).toBe(realData);
    const upload = await storage.saveUpload(id, "p.pdf", Buffer.from("%PDF-1.4"));
    const json = await storage.writeJson(id, "out/a.json", { a: 1 });
    const text = await storage.writeText(id, "b.txt", "b");
    for (const saved of [upload, json, text]) {
      expect(saved.startsWith(`${realData}${path.sep}`)).toBe(true);
      expect(saved).not.toContain(`${path.sep}release${path.sep}`);
    }
  });
});
