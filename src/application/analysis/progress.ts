import { ProgressUpdate } from "../../domain/types";

/** PostgreSQL persists analysis progress in an integer column. */
export function normalizeProgressUpdate(update: ProgressUpdate): ProgressUpdate {
  const percent = Number.isFinite(update.percent) ? update.percent : 0;
  return { ...update, percent: Math.max(0, Math.min(100, Math.floor(percent))) };
}

type TraceContext = Record<string, unknown>;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function quantity(value: number, singular: string, plural: string): string {
  return `${value} ${value === 1 ? singular : plural}`;
}

function seconds(elapsedMs: number): string {
  return `${Math.max(0, Math.floor(elapsedMs / 1000))} s`;
}

/**
 * Stage shown while the PDF worker runs with `--vector-legend-match`. The
 * matcher can take several seconds per sheet, so the visible stage names it
 * instead of looking like the plain structure read.
 */
export function vectorMatchInspectionStage(input: { totalPages?: number; delimitedPages?: number; layoutSegmentation: boolean }): string {
  if (!input.layoutSegmentation) return "Lendo estrutura do PDF e comparando a geometria vetorial com a legenda de cada prancha";
  const total = count(input.totalPages) ?? 0;
  const delimited = count(input.delimitedPages) ?? 0;
  const all = quantity(total, "prancha", "pranchas");
  return delimited > 0
    ? `Detector local procurando símbolos em ${delimited} prancha(s) delimitada(s) e comparando ${all} com a legenda vetorial`
    : `Detector local comparando ${all} com a legenda vetorial`;
}

/** Periodic stage while the worker is still busy; keeps the UI signal alive. */
export function vectorMatchHeartbeatStage(baseStage: string, elapsedMs: number): string {
  return `${baseStage} · ${seconds(elapsedMs)}`;
}

/**
 * Maps the Jev legend-row trace events (`jev_legend_*`) to the user-visible
 * progress stage. Only counts are used; legend text never reaches the stage.
 * Returns undefined for events that do not change the visible stage.
 */
export function legendClassificationProgressStage(event: string, context: TraceContext): string | undefined {
  const page = count(context.page);
  const where = page === undefined ? "" : ` da prancha ${page}`;
  const rows = count(context.rows) ?? 0;
  const batchIndex = count(context.batchIndex);
  const batchCount = count(context.batchCount);
  const batch = batchIndex !== undefined && batchCount !== undefined ? `lote ${batchIndex} de ${batchCount}` : "lote";
  switch (event) {
    case "jev_legend_batches_planned":
      return `Jev organizou ${quantity(batchCount ?? 0, "lote", "lotes")} para ${quantity(rows, "linha", "linhas")} da legenda${where}`;
    case "jev_legend_batch_started":
      return `Jev classificando o ${batch} da legenda${where} · ${quantity(rows, "linha", "linhas")}`;
    case "jev_legend_batch_completed":
      return `Jev avaliou ${count(context.classified) ?? 0}/${rows} linha(s) da legenda${where} com item da biblioteca · ${batch}`;
    case "jev_legend_batch_failed":
      return `Jev não respondeu ao ${batch} da legenda${where} · as ocorrências dessas linhas seguem para avaliação individual`;
    case "jev_legend_skipped":
      return `Jev avaliou a legenda${where} sem linhas classificáveis · as ocorrências seguem para avaliação individual`;
    case "jev_legend_rows_classified":
      return `Jev avaliou a legenda${where} · ${count(context.classified) ?? 0}/${rows} linha(s) com item da biblioteca`;
    default:
      return undefined;
  }
}

/** Heartbeat while a legend batch request is still pending. */
export function legendClassificationHeartbeatStage(pageNumber: number, elapsedMs: number): string {
  return `Jev aguardando o lote da legenda da prancha ${pageNumber} · ${seconds(elapsedMs)}`;
}

/**
 * Percent inside the legend stage [start, start + span]. Pages are classified
 * one after the other; finished batches split each page's share.
 */
export function legendClassificationPercent(input: {
  pageIndex: number;
  pageCount: number;
  batchesDone: number;
  batchCount: number;
  start: number;
  span: number;
}): number {
  const pages = Math.max(1, Math.floor(input.pageCount));
  const batches = Math.max(1, Math.floor(input.batchCount) || 1);
  const done = Math.max(0, Math.min(batches, Math.floor(input.batchesDone) || 0));
  const fraction = Math.min(1, (Math.max(0, input.pageIndex) + done / batches) / pages);
  return Math.floor(input.start + fraction * input.span);
}
