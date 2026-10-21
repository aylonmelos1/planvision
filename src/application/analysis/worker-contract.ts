import { z } from "zod";
import { PlanvisionError } from "../../domain/errors";
import type { PipelineOutput } from "../../domain/types";

export const workerOutputSchemaVersion = "planvision.worker-output.v1" as const;

const number = z.number().finite();
const bboxSchema = z.object({
  x: number,
  y: number,
  width: number,
  height: number,
  coordinateSpace: z.literal("normalized")
}).passthrough();
const regionSchema = z.object({
  kind: z.enum(["building_plan", "legend", "technical_detail", "notes", "title_block", "schedule", "other"]),
  bbox: bboxSchema,
  confidence: number,
  reason: z.string().optional()
}).passthrough();
const tileSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  x: number,
  y: number,
  width: number,
  height: number,
  candidateBbox: bboxSchema.optional(),
  visualMatches: z.array(z.object({ itemId: z.string(), similarity: number, legendText: z.string().optional() }).passthrough()).optional()
}).passthrough();
const legendRowSchema = z.object({
  legendId: z.string(),
  text: z.string(),
  code: z.string().optional(),
  bbox: z.tuple([number, number, number, number]),
  layer: z.string().optional(),
  kind: z.enum(["symbol", "code"]).optional()
}).passthrough();
const pageSchema = z.object({
  pageNumber: z.number().int().positive(),
  widthPt: number.positive(),
  heightPt: number.positive(),
  rotation: number,
  sheetType: z.enum(["plan", "detail", "legend", "schedule", "unknown"]),
  name: z.string(),
  text: z.string(),
  excludedRegions: z.array(bboxSchema),
  previewPath: z.string().nullable().optional(),
  layoutPreviewPath: z.string().nullable().optional(),
  scopeRegions: z.array(regionSchema).optional(),
  layoutPageType: z.enum(["plan", "informational", "mixed", "unknown"]).optional(),
  layoutConfidence: number.optional(),
  scopeApplied: z.boolean().optional(),
  visionTiles: z.array(tileSchema).optional(),
  projectLegendPath: z.string().optional(),
  projectLegendItems: z.array(z.object({ itemId: z.string(), path: z.string(), labelText: z.string().optional() }).passthrough()).optional(),
  ocrUsed: z.boolean().optional(),
  countRegion: bboxSchema.nullable().optional(),
  vectorLegendAvailable: z.boolean().optional(),
  vectorLegend: z.object({
    rows: z.array(legendRowSchema),
    regions: z.object({
      legend: z.tuple([number, number, number, number]).nullable(),
      excluded: z.array(z.tuple([number, number, number, number]))
    }).passthrough().optional()
  }).passthrough().optional(),
  vectorContent: z.object({ drawings: number, textWords: number, kind: z.enum(["vector", "raster", "mixed"]) }).passthrough().optional(),
  vectorLegendReason: z.string().optional(),
  activeItemIds: z.array(z.string()).optional()
}).passthrough();
const findingSchema = z.object({
  pageNumber: z.number().int().positive(),
  itemId: z.string().min(1),
  bbox: bboxSchema,
  source: z.enum(["vector", "ocr", "cv", "muse", "gemini", "jev", "vector-legend", "manual"]),
  confidence: z.enum(["alta", "media", "baixa"]),
  evidence: z.record(z.string(), z.unknown())
}).passthrough();

export const workerOutputSchema = z.object({
  schema_version: z.literal(workerOutputSchemaVersion),
  pages: z.array(pageSchema),
  findings: z.array(findingSchema),
  activeItemIds: z.array(z.string()),
  warnings: z.array(z.string()),
  provider: z.string().min(1)
}).passthrough();

const workerErrorSchema = z.object({
  schema_version: z.literal(workerOutputSchemaVersion),
  error: z.object({
    code: z.enum(["PDF_UNREADABLE", "PDF_ENCRYPTED", "PDF_TOO_MANY_PAGES", "OCR_FAILED", "TIMEOUT", "INTERNAL"]),
    message: z.string().min(1),
    detail: z.string().optional()
  }).passthrough()
}).passthrough();

export type WorkerInspection = Pick<PipelineOutput, "pages" | "findings" | "activeItemIds" | "warnings" | "provider"> & { vectorLegendMatchEnabled?: boolean };
export type WorkerFailure = z.infer<typeof workerErrorSchema>["error"];

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function invalidContract(problem: string): PlanvisionError {
  return new PlanvisionError("WORKER_CONTRACT_INVALID", `O worker Python retornou uma resposta incompatível: ${problem}`, 500, { problem });
}

export function parseWorkerOutput(value: unknown): WorkerInspection {
  const record = recordValue(value);
  if (record?.schema_version !== workerOutputSchemaVersion) {
    const received = record?.schema_version;
    const summary = received === undefined ? "schema_version ausente" : `schema_version=${String(received).slice(0, 80)}`;
    throw invalidContract(summary);
  }
  const parsed = workerOutputSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const problem = `${issue?.path.map(String).join(".") || "resposta"}: ${issue?.message || "formato inválido"}`.slice(0, 240);
    throw invalidContract(problem);
  }
  const { schema_version: _schemaVersion, ...inspection } = parsed.data;
  return inspection as unknown as WorkerInspection;
}

export function parseWorkerFailure(value: unknown): WorkerFailure | undefined {
  const record = recordValue(value);
  if (!record || !("error" in record)) return undefined;
  if (record.schema_version !== workerOutputSchemaVersion) {
    throw invalidContract(`schema_version inválida no JSON de erro: ${String(record.schema_version).slice(0, 80)}`);
  }
  const parsed = workerErrorSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const problem = `${issue?.path.map(String).join(".") || "erro"}: ${issue?.message || "formato inválido"}`.slice(0, 240);
    throw invalidContract(problem);
  }
  return parsed.data.error;
}

export function workerFailureToPlanvisionError(failure: WorkerFailure): PlanvisionError {
  const mapping: Record<WorkerFailure["code"], { code: string; message: string; retryable?: boolean; status: number }> = {
    PDF_UNREADABLE: { code: "PDF_UNREADABLE", message: "Não foi possível ler o PDF. Confira se o arquivo não está corrompido.", status: 422 },
    PDF_ENCRYPTED: { code: "PDF_ENCRYPTED", message: "O PDF está protegido por senha e não pode ser analisado.", status: 422 },
    PDF_TOO_MANY_PAGES: { code: "PDF_PAGE_LIMIT_EXCEEDED", message: "O PDF excede o limite de páginas permitido para análise.", status: 422 },
    OCR_FAILED: { code: "OCR_FAILED", message: "Não foi possível extrair o conteúdo do PDF para análise.", status: 422 },
    TIMEOUT: { code: "WORKER_TIMEOUT", message: "A leitura do PDF excedeu o tempo limite; a análise será tentada novamente.", retryable: true, status: 503 },
    INTERNAL: { code: "WORKER_FAILED", message: "Ocorreu uma falha inesperada durante a leitura do PDF.", status: 500 }
  };
  const mapped = mapping[failure.code];
  return new PlanvisionError(mapped.code, mapped.message, mapped.status, {
    ...(mapped.retryable ? { retryable: true } : {}),
    workerCode: failure.code,
    ...(failure.detail ? { workerDetail: failure.detail.slice(0, 300) } : {})
  });
}
