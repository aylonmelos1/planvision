import { ProgressUpdate } from "../../domain/types";

/** PostgreSQL persists analysis progress in an integer column. */
export function normalizeProgressUpdate(update: ProgressUpdate): ProgressUpdate {
  const percent = Number.isFinite(update.percent) ? update.percent : 0;
  return { ...update, percent: Math.max(0, Math.min(100, Math.floor(percent))) };
}
