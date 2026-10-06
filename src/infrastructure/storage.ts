import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export class Storage {
  public constructor(private readonly root: string) {}

  async init(): Promise<void> {
    await mkdir(path.join(this.root, "jobs"), { recursive: true });
    await mkdir(path.join(this.root, "runtime"), { recursive: true });
  }

  jobDir(analysisId: string): string {
    if (!/^[0-9a-f-]{20,}$/i.test(analysisId)) throw new Error("Invalid analysis id");
    return path.join(this.root, "jobs", analysisId);
  }

  runtimePath(filename: string): string {
    const runtime = path.resolve(this.root, "runtime");
    const destination = path.resolve(runtime, filename);
    if (destination !== runtime && !destination.startsWith(`${runtime}${path.sep}`)) {
      throw new Error("Runtime path escapes storage directory");
    }
    return destination;
  }

  async createJobDir(analysisId: string): Promise<string> {
    const dir = this.jobDir(analysisId);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async saveUpload(analysisId: string, originalFilename: string, contents: Buffer): Promise<string> {
    const dir = await this.createJobDir(analysisId);
    const destination = path.join(dir, "original.pdf");
    await writeFile(destination, contents, { flag: "wx" });
    return destination;
  }

  async deleteJobDir(analysisId: string): Promise<void> {
    await rm(this.jobDir(analysisId), { recursive: true, force: true });
  }

  async writeJson(analysisId: string, filename: string, value: unknown): Promise<string> {
    const dir = await this.createJobDir(analysisId);
    const destination = this.jobPath(dir, filename);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, JSON.stringify(value, null, 2), "utf8");
    return destination;
  }

  async readJson<T>(filename: string): Promise<T> {
    return JSON.parse(await readFile(filename, "utf8")) as T;
  }

  async writeText(analysisId: string, filename: string, content: string): Promise<string> {
    const dir = await this.createJobDir(analysisId);
    const destination = this.jobPath(dir, filename);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, content, "utf8");
    return destination;
  }

  async appendText(analysisId: string, filename: string, content: string): Promise<string> {
    const dir = await this.createJobDir(analysisId);
    const destination = this.jobPath(dir, filename);
    await mkdir(path.dirname(destination), { recursive: true });
    await appendFile(destination, content, "utf8");
    return destination;
  }

  private jobPath(dir: string, filename: string): string {
    const destination = path.resolve(dir, filename);
    const resolvedDir = path.resolve(dir);
    if (destination !== resolvedDir && !destination.startsWith(`${resolvedDir}${path.sep}`)) {
      throw new Error("Job path escapes storage directory");
    }
    return destination;
  }

  async readFile(filename: string): Promise<Buffer> {
    return readFile(filename);
  }

  async readJobText(analysisId: string, filename: string): Promise<string> {
    const dir = this.jobDir(analysisId);
    return readFile(this.jobPath(dir, filename), "utf8");
  }

  async exists(filename: string): Promise<boolean> {
    try {
      await stat(filename);
      return true;
    } catch {
      return false;
    }
  }

  async hashFile(filename: string): Promise<string> {
    const hash = createHash("sha256");
    return new Promise((resolve, reject) => {
      const stream = createReadStream(filename);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  safeDownloadPath(filename: string): string {
    const resolvedRoot = path.resolve(this.root);
    const resolved = path.resolve(filename);
    if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error("Artifact path escapes storage root");
    }
    return resolved;
  }
}
