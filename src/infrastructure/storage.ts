import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { appendFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

export class Storage {
  private root: string;

  public constructor(root: string) {
    this.root = root;
  }

  rootDirectory(): string {
    return this.root;
  }

  async init(): Promise<void> {
    // A raiz vira o caminho real (sem symlinks), para que nada gravado dependa da pasta da release.
    await mkdir(this.root, { recursive: true });
    this.root = await realpath(this.root);
    await mkdir(path.join(this.root, "jobs"), { recursive: true });
    await mkdir(path.join(this.root, "runtime"), { recursive: true });
    await mkdir(this.uploadTempDirectory(), { recursive: true });
  }

  uploadTempDirectory(): string {
    return path.join(this.root, "runtime", "upload-tmp");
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

  async saveUpload(analysisId: string, _originalFilename: string, source: string | Buffer): Promise<string> {
    const dir = await this.createJobDir(analysisId);
    const destination = path.join(dir, "original.pdf");
    if (Buffer.isBuffer(source)) {
      try {
        await writeFile(destination, source, { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(destination, { force: true });
        throw error;
      }
      return destination;
    }

    const sourcePath = path.resolve(source);
    const tempRoot = path.resolve(this.uploadTempDirectory());
    if (sourcePath.startsWith(`${tempRoot}${path.sep}`)) {
      await rename(sourcePath, destination);
    } else {
      try {
        await pipeline(createReadStream(sourcePath), createWriteStream(destination, { flags: "wx" }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(destination, { force: true });
        throw error;
      }
    }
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
    const canonicalRoot = canonicalPath(this.root);
    const canonical = canonicalPath(filename);
    if (canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}${path.sep}`)) {
      throw new Error("Artifact path escapes storage root");
    }
    return canonical;
  }
}

/** realpath síncrono; se o arquivo não existe, resolve o pai existente mais fundo e reanexa o resto. */
function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  const rest: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) return resolved;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}
