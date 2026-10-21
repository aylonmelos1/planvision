import { lstat, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AnalysisRepository } from "../../domain/types";
import type { Storage } from "../../infrastructure/storage";
import { recordStorageCleanup } from "../../infrastructure/observability-metrics";
import { cleanupDeletedAnalysisStorage } from "./analysis-storage-cleanup";

type RetentionLogger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

type CleanupCount = { files: number; bytes: number };

type RetentionDirectoryKind = "upload_temp" | "cache";

type SafeDirectoryResult = { directory?: string; reason?: string };

function isSameOrAncestor(candidate: string, target: string): boolean {
  return candidate === target || target.startsWith(`${candidate}${path.sep}`);
}

function isSameOrDescendant(candidate: string, target: string): boolean {
  return candidate === target || candidate.startsWith(`${target}${path.sep}`);
}

function directoryDepth(directory: string): number {
  return path.relative(path.parse(directory).root, directory).split(path.sep).filter(Boolean).length;
}

export async function resolveSafeRetentionDirectory(
  directory: string,
  kind: RetentionDirectoryKind,
  storage: Storage
): Promise<SafeDirectoryResult> {
  let storageRoot: string;
  let candidate: string;
  let home: string;
  let workingDirectory: string;
  try {
    storageRoot = await realpath(storage.rootDirectory());
    [home, workingDirectory] = await Promise.all([realpath(os.homedir()), realpath(process.cwd())]);
  } catch {
    return { reason: "STORAGE_ROOT, pasta pessoal ou pasta de trabalho sem caminho real" };
  }

  const storageFilesystemRoot = path.parse(storageRoot).root;
  if (storageRoot === storageFilesystemRoot) return { reason: "STORAGE_ROOT aponta para a raiz do sistema" };
  if (storageRoot === home) return { reason: "STORAGE_ROOT aponta para a pasta pessoal" };
  if (directoryDepth(storageRoot) < 2) return { reason: "STORAGE_ROOT tem profundidade insuficiente" };
  if (isSameOrAncestor(storageRoot, workingDirectory)) return { reason: "STORAGE_ROOT contém a pasta de trabalho" };

  try {
    candidate = await realpath(directory);
  } catch {
    return { reason: "diretório inexistente ou sem caminho real" };
  }

  if (!path.isAbsolute(candidate)) return { reason: "caminho real não é absoluto" };
  const filesystemRoot = path.parse(candidate).root;
  if (candidate === filesystemRoot) return { reason: "não é permitido limpar a raiz do sistema" };
  if (candidate === home) return { reason: "não é permitido limpar a pasta pessoal" };
  if (directoryDepth(candidate) < 2) return { reason: "diretório tem profundidade insuficiente" };
  if (isSameOrAncestor(candidate, workingDirectory)) return { reason: "diretório contém a pasta de trabalho" };

  const jobsPath = path.join(storageRoot, "jobs");
  let canonicalJobsPath = jobsPath;
  try {
    canonicalJobsPath = await realpath(jobsPath);
  } catch {
    // Storage may not have been initialized yet; the canonical expected path is still protected.
  }

  if (isSameOrAncestor(candidate, storageRoot)) return { reason: "diretório é STORAGE_ROOT ou contém STORAGE_ROOT" };
  if (isSameOrAncestor(candidate, jobsPath) || isSameOrAncestor(candidate, canonicalJobsPath)) {
    return { reason: "diretório contém STORAGE_ROOT/jobs" };
  }
  if (isSameOrDescendant(candidate, jobsPath) || isSameOrDescendant(candidate, canonicalJobsPath)) {
    return { reason: "diretório está dentro de STORAGE_ROOT/jobs" };
  }

  if (kind === "upload_temp") {
    const expectedTempDirectory = path.join(storageRoot, "runtime", "upload-tmp");
    if (candidate !== expectedTempDirectory) return { reason: "temporários não estão no diretório esperado de STORAGE_ROOT/runtime/upload-tmp" };
  }

  try {
    if (!(await stat(candidate)).isDirectory()) return { reason: "caminho real não é um diretório" };
  } catch {
    return { reason: "diretório indisponível" };
  }
  return { directory: candidate };
}

async function removeOlderFiles(
  directory: string,
  cutoff: number,
  logger: RetentionLogger,
  kind: "upload_temp" | "cache",
  pruneEmptyDirectories: boolean,
  isRoot = true
): Promise<CleanupCount> {
  const result: CleanupCount = { files: 0, bytes: 0 };
  let entries;
  try {
    const rootInfo = await lstat(directory);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return result;
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn("storage_retention_directory_failed", { kind, errorName: error instanceof Error ? error.name : "UnknownError" });
    }
    return result;
  }

  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        const nested = await removeOlderFiles(target, cutoff, logger, kind, pruneEmptyDirectories, false);
        result.files += nested.files;
        result.bytes += nested.bytes;
        continue;
      }
      if (!info.isFile() || info.mtimeMs >= cutoff) continue;
      await rm(target);
      result.files += 1;
      result.bytes += info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("storage_retention_entry_failed", { kind, errorName: error instanceof Error ? error.name : "UnknownError" });
      }
    }
  }

  if (!isRoot && pruneEmptyDirectories) {
    try {
      const remaining = await readdir(directory);
      if (remaining.length === 0) await rmdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
        logger.warn("storage_retention_directory_prune_failed", { kind, errorName: error instanceof Error ? error.name : "UnknownError" });
      }
    }
  }
  return result;
}

async function removeExpiredAnalyses(
  dependencies: { repo: AnalysisRepository; storage: Storage; logger: RetentionLogger; retentionDays: number; now: number }
): Promise<number> {
  const cutoff = dependencies.now - dependencies.retentionDays * 24 * 60 * 60 * 1_000;
  const expired = [] as Array<{ id: string; createdAt: string }>;
  let cursor: { id: string } | undefined;
  do {
    const page = await dependencies.repo.listAnalysesPage({ limit: 200, ...(cursor ? { cursor } : {}) });
    for (const analysis of page.analyses) {
      const createdAt = Date.parse(analysis.createdAt);
      const processing = ["queued", "inspecting", "detecting", "validating"].includes(analysis.status);
      if (!processing && Number.isFinite(createdAt) && createdAt < cutoff) expired.push({ id: analysis.id, createdAt: analysis.createdAt });
    }
    cursor = page.hasMore ? page.nextCursor : undefined;
  } while (cursor);

  let removed = 0;
  for (const analysis of expired) {
    try {
      await dependencies.repo.deleteAnalysis(analysis.id);
      await cleanupDeletedAnalysisStorage(analysis.id, dependencies);
      removed += 1;
    } catch (error) {
      dependencies.logger.warn("analysis_retention_delete_failed", {
        analysisId: analysis.id,
        createdAt: analysis.createdAt,
        errorName: error instanceof Error ? error.name : "UnknownError"
      });
    }
  }
  return removed;
}

export async function cleanupStorageRetention(dependencies: {
  storage: Storage;
  cacheDirectories: string[];
  cacheTtlDays: number;
  analysisRetentionDays?: number;
  repo?: AnalysisRepository;
  logger: RetentionLogger;
  now?: () => number;
}): Promise<{ temporaryFiles: number; temporaryBytes: number; cacheFiles: number; cacheBytes: number; analyses: number }> {
  const now = dependencies.now?.() ?? Date.now();
  const temporaryDirectory = await resolveSafeRetentionDirectory(dependencies.storage.uploadTempDirectory(), "upload_temp", dependencies.storage);
  if (!temporaryDirectory.directory) {
    dependencies.logger.warn("storage_retention_directory_rejected", { kind: "upload_temp", directory: dependencies.storage.uploadTempDirectory(), reason: temporaryDirectory.reason });
  }
  const temporary = temporaryDirectory.directory
    ? await removeOlderFiles(temporaryDirectory.directory, now - 60 * 60 * 1_000, dependencies.logger, "upload_temp", false)
    : { files: 0, bytes: 0 };
  const cacheCutoff = now - dependencies.cacheTtlDays * 24 * 60 * 60 * 1_000;
  const directories = [...new Set(dependencies.cacheDirectories)];
  const cache = { files: 0, bytes: 0 };
  for (const configuredDirectory of directories) {
    const safeDirectory = await resolveSafeRetentionDirectory(configuredDirectory, "cache", dependencies.storage);
    if (!safeDirectory.directory) {
      dependencies.logger.warn("storage_retention_directory_rejected", { kind: "cache", directory: configuredDirectory, reason: safeDirectory.reason });
      continue;
    }
    const removed = await removeOlderFiles(safeDirectory.directory, cacheCutoff, dependencies.logger, "cache", true);
    cache.files += removed.files;
    cache.bytes += removed.bytes;
  }

  const analyses = dependencies.analysisRetentionDays && dependencies.repo
    ? await removeExpiredAnalyses({
      repo: dependencies.repo,
      storage: dependencies.storage,
      logger: dependencies.logger,
      retentionDays: dependencies.analysisRetentionDays,
      now
    })
    : 0;
  recordStorageCleanup("upload_temp", temporary.files, temporary.bytes);
  recordStorageCleanup("cache", cache.files, cache.bytes);
  const summary = {
    temporaryFiles: temporary.files,
    temporaryBytes: temporary.bytes,
    cacheFiles: cache.files,
    cacheBytes: cache.bytes,
    analyses
  };
  dependencies.logger.info("storage_retention_completed", summary);
  return summary;
}
