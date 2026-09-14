import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { loadCatalog } from "./catalog";
import { config } from "./config";
import { MemoryRepository } from "./memory-repository";
import { runAnalysis } from "./pipeline";
import { Storage } from "./storage";

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input) throw new Error("Uso: npm run analyze -- caminho/para/planta.pdf");
  const catalog = await loadCatalog(config.catalogPath);
  const storage = new Storage(config.storageRoot);
  await storage.init();
  const repo = new MemoryRepository(catalog);
  const logger = {
    info: (...values: unknown[]) => process.stderr.write(`${values.map(logValue).join(" ")}\n`),
    warn: (...values: unknown[]) => process.stderr.write(`${values.map(logValue).join(" ")}\n`),
    error: (...values: unknown[]) => process.stderr.write(`${values.map(logValue).join(" ")}\n`)
  };
  const id = randomUUID();
  const contents = await readFile(path.resolve(input));
  const originalFilename = path.basename(input);
  await storage.saveUpload(id, originalFilename, contents);
  await repo.createAnalysis({ id, name: path.basename(input, path.extname(input)), originalFilename, inputSha256: await storage.hashFile(path.join(storage.jobDir(id), "original.pdf")), catalogVersion: catalog.version });
  await runAnalysis(id, repo, storage, catalog, config, logger);
  const result = await repo.getAnalysis(id);
  process.stdout.write(`${JSON.stringify({ analysis: result, csv: await repo.getArtifact(id, "csv"), markdown: await repo.getArtifact(id, "md") }, null, 2)}\n`);
}

function logValue(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
