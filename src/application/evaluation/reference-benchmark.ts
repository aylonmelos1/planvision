import { z } from "zod";

const bboxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().gt(0).max(1),
  height: z.number().gt(0).max(1),
  coordinateSpace: z.literal("normalized")
}).strict().refine((box) => box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001, "bbox excede a página normalizada");

const referenceOccurrenceSchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1),
  bbox: bboxSchema
}).strict();

const referencePageSchema = z.object({
  pageNumber: z.number().int().positive(),
  reviewedAllCountableArea: z.literal(true),
  occurrences: z.array(referenceOccurrenceSchema)
}).strict();

export const referenceSetSchema = z.object({
  schemaVersion: z.literal("planvision.reference-set.v1"),
  datasetId: z.string().min(1),
  projectGroup: z.string().min(1),
  split: z.enum(["development", "validation", "independent_test"]),
  inputSha256: z.string().regex(/^[a-f\d]{64}$/i),
  catalogVersion: z.string().min(1),
  protocolVersion: z.string().min(1),
  adjudicated: z.literal(true),
  annotatedAt: z.string().datetime({ offset: true }),
  pages: z.array(referencePageSchema).min(1)
}).strict().superRefine((reference, context) => {
  const pageNumbers = new Set<number>();
  const occurrenceIds = new Set<string>();
  reference.pages.forEach((page, pageIndex) => {
    if (pageNumbers.has(page.pageNumber)) context.addIssue({ code: "custom", path: ["pages", pageIndex, "pageNumber"], message: "página duplicada" });
    pageNumbers.add(page.pageNumber);
    page.occurrences.forEach((occurrence, occurrenceIndex) => {
      if (occurrenceIds.has(occurrence.id)) context.addIssue({ code: "custom", path: ["pages", pageIndex, "occurrences", occurrenceIndex, "id"], message: "id de ocorrência duplicado" });
      occurrenceIds.add(occurrence.id);
    });
  });
});

export const evaluationManifestSchema = z.object({
  schemaVersion: z.literal("planvision.evaluation-manifest.v1"),
  iouThreshold: z.number().gt(0).lte(1).default(0.5),
  runs: z.array(z.object({
    runId: z.string().min(1),
    track: z.string().min(1),
    referenceFile: z.string().min(1),
    dossierFile: z.string().min(1)
  }).strict()).min(1)
}).strict();

type BBox = z.infer<typeof bboxSchema>;
type ReferenceSet = z.infer<typeof referenceSetSchema>;

type ReferenceOccurrence = z.infer<typeof referenceOccurrenceSchema>;
type Prediction = {
  pageNumber: number;
  bbox: BBox;
  itemId?: string;
  confidence?: "alta" | "media" | "baixa";
  confidenceScore?: number;
  autoApproved: boolean;
  detectionMethod: string;
  classificationSource: string;
  legendId?: string;
  legendText?: string;
};

type Match = { predictionIndex: number; referenceIndex: number; iou: number; correctClass: boolean };
type Counts = { truePositive: number; falsePositive: number; falseNegative: number };

export type ReferenceEvaluation = {
  runId: string;
  track: string;
  datasetId: string;
  projectGroup: string;
  split: ReferenceSet["split"];
  inputSha256: string;
  catalogVersion: string;
  iouThreshold: number;
  coverage: { pages: number; referenceOccurrences: number; predictions: number; candidates: number; findings: number };
  detection: Counts & { precision: number; recall: number; f1: number };
  classification: { localizedMatches: number; correctClass: number; accuracyWhenLocalized: number; precision: number; recall: number; f1: number };
  highConfidence: { correctClassPredictions: number; recall: number };
  automaticApproval: { autoApprovedPredictions: number; correctClassAutoApproved: number; precision: number; recall: number };
  operation: {
    status: "completed" | "failed" | "incomplete";
    queueWaitMs?: number;
    executionMs?: number;
    reportGenerationMs?: number;
    resultToReportsMs?: number;
    endToEndMs?: number;
    failureCode?: string;
    failureStage?: string;
    stageDurationsMs: Record<string, number>;
    stageFailures: Record<string, number>;
  };
  byClass: Record<string, Counts & {
    precision: number; recall: number; f1: number; referenceCount: number;
    highConfidenceCorrectPredictions: number; highConfidenceRecall: number;
    autoApprovedPredictions: number; correctClassAutoApproved: number; autoApprovalPrecision: number; autoApprovalRecall: number;
  }>;
  byDetectionMethod: Record<string, { predictions: number; localized: number; precision: number; recall: number; f1: number }>;
  byClassificationSource: Record<string, { predictions: number; correctClass: number; precision: number; recall: number; f1: number }>;
  /** Present only when at least one prediction carries evidence.legendId. */
  byLegendRow?: Record<string, LegendRowMetrics>;
  /** Quantity accuracy per class, independent of spatial matching. */
  countAccuracy: CountAccuracy;
};

export type LegendRowMetrics = {
  legendText?: string;
  predictions: number;
  /** Predictions spatially matched to a reference occurrence. */
  matched: number;
  /** Matched predictions whose class equals the reference class. */
  correctClass: number;
  /** matched / predictions (localization precision). */
  precision: number;
  /** correctClass / predictions. */
  classPrecision: number;
  /** Most frequent itemId predicted for this row. */
  assignedItemId?: string;
  /** Most frequent true itemId among matched reference occurrences. */
  dominantTrueItemId?: string;
  dominantTrueItemShare: number;
  /** True when the row's assigned class differs from the dominant true class (whole row likely mapped wrong). */
  suspectedWrongClass: boolean;
};

export type CountAccuracyRow = {
  referenceCount: number;
  predictedCount: number;
  /** predictedCount - referenceCount (signed). */
  delta: number;
  absoluteError: number;
  /** absoluteError / referenceCount; undefined when referenceCount is 0. */
  percentError?: number;
};
export type CountAccuracy = {
  byClass: Record<string, CountAccuracyRow>;
  total: CountAccuracyRow;
  /** Sum of per-class absolute errors / total reference count; undefined when no references. */
  weightedPercentError?: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function safeBox(value: unknown): BBox | undefined {
  const parsed = bboxSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function pageNumberOf(value: Record<string, unknown>, pagesById: Map<string, number>): number | undefined {
  if (Number.isInteger(value.pageNumber) && Number(value.pageNumber) > 0) return Number(value.pageNumber);
  return typeof value.sheetId === "string" ? pagesById.get(value.sheetId) : undefined;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function finite01(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function confidence(value: unknown): Prediction["confidence"] {
  return value === "alta" || value === "media" || value === "baixa" ? value : undefined;
}

type DossierEventRecord = Record<string, unknown> & { eventType?: unknown; createdAt?: unknown; payload?: unknown };

function timestamp(event: DossierEventRecord | undefined): number | undefined {
  if (typeof event?.createdAt !== "string") return undefined;
  const parsed = Date.parse(event.createdAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nonnegativeDuration(start: number | undefined, end: number | undefined): number | undefined {
  if (start === undefined || end === undefined || end < start) return undefined;
  return end - start;
}

function isSafeCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_-]{1,79}$/.test(value);
}

function operationMetrics(
  events: DossierEventRecord[],
  resultEvent: DossierEventRecord | undefined,
  reportEvent: DossierEventRecord | undefined
): ReferenceEvaluation["operation"] {
  const createdEvent = events.find((event) => event.eventType === "analysis_created");
  const executionEvent = [...events].reverse().find((event) => event.eventType === "analysis_execution_started");
  const failureEvent = [...events].reverse().find((event) => event.eventType === "analysis_failed");
  const terminalEvent = [...events].reverse().find((event) => event.eventType === "pipeline_result_recorded" || event.eventType === "analysis_failed");
  const executionIndex = executionEvent ? events.indexOf(executionEvent) : -1;
  const terminalIndex = terminalEvent ? events.indexOf(terminalEvent) : -1;
  const runningAfterTerminal = executionIndex > terminalIndex;
  const resultTime = timestamp(resultEvent);
  const failureTime = timestamp(failureEvent);
  const failed = !runningAfterTerminal && terminalEvent?.eventType === "analysis_failed";
  const execution = asRecord(asRecord(asRecord(resultEvent?.payload)?.provenance)?.execution);
  const stageDurations = asRecord(execution?.stageDurationsMs);
  const stageDurationsMs = Object.fromEntries(Object.entries(stageDurations || {})
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0));
  const stageFailureCounts = asRecord(execution?.stageFailures);
  const stageFailures = Object.fromEntries(Object.entries(stageFailureCounts || {})
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isInteger(entry[1]) && entry[1] >= 0));
  const failurePayload = asRecord(failureEvent?.payload);
  const reportPayload = asRecord(reportEvent?.payload);
  const reportTime = timestamp(reportEvent);
  const reportBelongsToLatestResult = resultTime !== undefined && reportTime !== undefined && reportTime >= resultTime;
  const reportGenerationMs = reportBelongsToLatestResult && typeof reportPayload?.durationMs === "number"
    && Number.isFinite(reportPayload.durationMs) && reportPayload.durationMs >= 0
    ? reportPayload.durationMs
    : undefined;
  const rawFailureStage = failurePayload?.failedAtStage ?? failurePayload?.lastProgressStage;
  const failureStage = failed && typeof rawFailureStage === "string" && rawFailureStage.trim()
    && rawFailureStage !== "A análise não foi concluída"
    ? rawFailureStage.trim().slice(0, 180)
    : undefined;
  const startTime = timestamp(executionEvent);
  const terminalTime = failed ? failureTime : resultTime;
  return {
    status: runningAfterTerminal ? "incomplete" : failed ? "failed" : terminalEvent?.eventType === "pipeline_result_recorded" ? "completed" : "incomplete",
    queueWaitMs: nonnegativeDuration(timestamp(createdEvent), startTime),
    executionMs: nonnegativeDuration(startTime, terminalTime),
    reportGenerationMs,
    resultToReportsMs: resultTime === undefined || reportTime === undefined ? undefined : nonnegativeDuration(resultTime, reportTime),
    endToEndMs: nonnegativeDuration(timestamp(createdEvent), terminalTime),
    failureCode: failed && isSafeCode(failurePayload?.code) ? failurePayload.code : undefined,
    failureStage,
    stageDurationsMs,
    stageFailures
  };
}

function legendOf(evidence: Record<string, unknown>): { legendId?: string; legendText?: string } {
  const legendId = text(evidence.legendId, "");
  if (!legendId) return {};
  const legendText = text(evidence.legendText, "");
  return { legendId, ...(legendText ? { legendText } : {}) };
}

function extractPredictions(dossier: unknown): {
  analysis: Record<string, unknown>;
  predictions: Prediction[];
  candidates: number;
  findings: number;
  pages: number[];
  resultRecorded: boolean;
  operation: ReferenceEvaluation["operation"];
} {
  const root = asRecord(dossier);
  const analysis = asRecord(root?.analysis);
  const events = asArray(root?.events).map(asRecord).filter((event): event is Record<string, unknown> => Boolean(event));
  if (!analysis || !Array.isArray(root?.events)) throw new Error("Dossiê inválido: esperado objeto { analysis, events } exportado pela API.");
  const latestExecutionEvent = [...events].reverse().find((event) => event.eventType === "analysis_execution_started");
  const latestResultEvent = [...events].reverse().find((event) => event.eventType === "pipeline_result_recorded");
  const latestExecutionIndex = latestExecutionEvent ? events.indexOf(latestExecutionEvent) : -1;
  const latestResultIndex = latestResultEvent ? events.indexOf(latestResultEvent) : -1;
  const resultEvent = latestResultIndex >= latestExecutionIndex ? latestResultEvent : undefined;
  const reportEvent = [...events].reverse().find((event) => event.eventType === "reports_generated");
  const operation = operationMetrics(events, resultEvent, reportEvent);
  const payload = asRecord(resultEvent?.payload);
  if (!payload) {
    if (operation.status !== "failed") throw new Error("Dossiê sem evento pipeline_result_recorded; resultado inicial não pode ser avaliado.");
    return { analysis, predictions: [], candidates: 0, findings: 0, pages: [], resultRecorded: false, operation };
  }
  const sheetRows = asArray(payload.sheets).map(asRecord).filter((sheet): sheet is Record<string, unknown> => Boolean(sheet));
  const pagesById = new Map<string, number>();
  const pages = new Set<number>();
  for (const sheet of sheetRows) {
    const pageNumber = Number(sheet.pageNumber);
    if (!Number.isInteger(pageNumber) || pageNumber <= 0) continue;
    pages.add(pageNumber);
    if (typeof sheet.id === "string") pagesById.set(sheet.id, pageNumber);
  }
  const candidates = asArray(payload.candidates).map(asRecord).filter((candidate): candidate is Record<string, unknown> => Boolean(candidate));
  const findings = asArray(payload.findings).map(asRecord).filter((finding): finding is Record<string, unknown> => Boolean(finding));
  const findingByCandidate = new Map<string, Record<string, unknown>>();
  for (const finding of findings) {
    const evidence = asRecord(finding.evidence);
    if (typeof evidence?.candidateId === "string") findingByCandidate.set(evidence.candidateId, finding);
  }
  const predictions: Prediction[] = [];
  const consumedFindingIds = new Set<Record<string, unknown>>();
  for (const candidate of candidates) {
    const candidateId = text(candidate.candidateId, text(asRecord(candidate.evidence)?.candidateId, ""));
    const candidatePage = pageNumberOf(candidate, pagesById);
    const candidateBox = safeBox(candidate.bbox);
    const finding = (candidateId ? findingByCandidate.get(candidateId) : undefined) || (!candidateId && candidatePage && candidateBox
      ? findings.find((entry) => !consumedFindingIds.has(entry)
        && !asRecord(entry.evidence)?.candidateId
        && pageNumberOf(entry, pagesById) === candidatePage
        && safeBox(entry.bbox)
        && intersectionOverUnion(candidateBox, safeBox(entry.bbox)!) >= 0.9)
      : undefined);
    if (finding) consumedFindingIds.add(finding);
    const pageNumber = pageNumberOf(candidate, pagesById) ?? (finding ? pageNumberOf(finding, pagesById) : undefined);
    const bbox = safeBox(candidate.bbox) || (finding ? safeBox(finding.bbox) : undefined);
    if (!pageNumber || !bbox) throw new Error("Candidato do dossiê sem página ou bbox normalizada; exportação não pode ser avaliada com segurança.");
    const evidence = asRecord(finding?.evidence) || asRecord(candidate.evidence) || {};
    predictions.push({
      pageNumber,
      bbox,
      itemId: text(finding?.itemId, text(candidate.selectedItemId, "")) || undefined,
      confidence: confidence(finding?.confidence),
      confidenceScore: finite01(evidence.confidenceScore),
      autoApproved: evidence.autoApproved === true || finding?.reviewStatus === "accepted" && evidence.autoApproved === true,
      detectionMethod: text(evidence.detectionMethod, "unknown"),
      classificationSource: text(evidence.source, "unknown"),
      ...legendOf(evidence)
    });
  }
  for (const finding of findings) {
    if (consumedFindingIds.has(finding)) continue;
    const pageNumber = pageNumberOf(finding, pagesById);
    const bbox = safeBox(finding.bbox);
    if (!pageNumber || !bbox) throw new Error("Ocorrência do dossiê sem página ou bbox normalizada; exportação não pode ser avaliada com segurança.");
    const evidence = asRecord(finding.evidence) || {};
    predictions.push({
      pageNumber,
      bbox,
      itemId: text(finding.itemId, "") || undefined,
      confidence: confidence(finding.confidence),
      confidenceScore: finite01(evidence.confidenceScore),
      autoApproved: evidence.autoApproved === true,
      detectionMethod: text(evidence.detectionMethod, "unknown"),
      classificationSource: text(evidence.source, "unknown"),
      ...legendOf(evidence)
    });
  }
  return {
    analysis,
    predictions,
    candidates: candidates.length,
    findings: findings.length,
    pages: [...pages].sort((left, right) => left - right),
    resultRecorded: true,
    operation
  };
}

function intersectionOverUnion(left: BBox, right: BBox): number {
  const x1 = Math.max(left.x, right.x);
  const y1 = Math.max(left.y, right.y);
  const x2 = Math.min(left.x + left.width, right.x + right.width);
  const y2 = Math.min(left.y + left.height, right.y + right.height);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = left.width * left.height + right.width * right.height - intersection;
  return union > 0 ? intersection / union : 0;
}

/** Maximum-weight one-to-one assignment. The cardinality bonus exceeds the
 * maximum possible total IoU delta, so match count is optimized first. */
export function maximumWeightAssignment(weights: number[][]): number[] {
  const size = weights.length;
  if (!size) return [];
  if (weights.some((row) => row.length !== size)) throw new Error("A matriz do pareamento deve ser quadrada.");
  // Hungarian minimum-cost assignment, on the negated square weight matrix.
  const u = Array(size + 1).fill(0); const v = Array(size + 1).fill(0);
  const p = Array(size + 1).fill(0); const way = Array(size + 1).fill(0);
  for (let i = 1; i <= size; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = Array(size + 1).fill(Number.POSITIVE_INFINITY);
    const used = Array(size + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY; let j1 = 0;
      for (let j = 1; j <= size; j += 1) {
        if (used[j]) continue;
        const current = -weights[i0 - 1][j - 1] - u[i0] - v[j];
        if (current < minv[j]) { minv[j] = current; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= size; j += 1) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0 !== 0);
  }
  const assignedColumnByRow = Array(size).fill(-1);
  for (let column = 1; column <= size; column += 1) assignedColumnByRow[p[column] - 1] = column - 1;
  return assignedColumnByRow;
}

export function matchPage(predictions: Prediction[], references: ReferenceOccurrence[], threshold: number): Match[] {
  const size = Math.max(predictions.length, references.length);
  if (!size) return [];
  const weights = Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, column) => {
    if (row >= references.length || column >= predictions.length) return 0;
    const iou = intersectionOverUnion(references[row].bbox, predictions[column].bbox);
    return iou >= threshold ? size + 1 + iou : 0;
  }));
  const assignedColumnByRow = maximumWeightAssignment(weights);
  const matches: Match[] = [];
  for (let row = 0; row < size; row += 1) {
    const predictionIndex = assignedColumnByRow[row];
    if (row < 0 || row >= references.length || predictionIndex >= predictions.length) continue;
    const iou = intersectionOverUnion(references[row].bbox, predictions[predictionIndex].bbox);
    if (iou >= threshold) matches.push({ predictionIndex, referenceIndex: row, iou, correctClass: Boolean(predictions[predictionIndex].itemId) && predictions[predictionIndex].itemId === references[row].itemId });
  }
  return matches;
}

function ratios(counts: Counts): Counts & { precision: number; recall: number; f1: number } {
  const precision = counts.truePositive + counts.falsePositive ? counts.truePositive / (counts.truePositive + counts.falsePositive) : 0;
  const recall = counts.truePositive + counts.falseNegative ? counts.truePositive / (counts.truePositive + counts.falseNegative) : 0;
  return { ...counts, precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0 };
}

function classCounts(keys: string[], predictions: Prediction[], references: ReferenceOccurrence[], matches: Match[]): ReferenceEvaluation["byClass"] {
  const result: ReferenceEvaluation["byClass"] = {};
  for (const key of keys) {
    const predictionIndexes = predictions.map((prediction, index) => prediction.itemId === key ? index : -1).filter((index) => index >= 0);
    const referenceIndexes = references.map((reference, index) => key === reference.itemId ? index : -1).filter((index) => index >= 0);
    const relevantMatches = matches.filter((match) => predictionIndexes.includes(match.predictionIndex) || referenceIndexes.includes(match.referenceIndex));
    const truePositive = relevantMatches.filter((match) => match.correctClass && predictions[match.predictionIndex].itemId === key).length;
    const highConfidenceCorrectPredictions = relevantMatches.filter((match) => match.correctClass && predictions[match.predictionIndex].itemId === key && predictions[match.predictionIndex].confidence === "alta").length;
    const autoApprovedPredictions = predictionIndexes.filter((index) => predictions[index].autoApproved).length;
    const correctClassAutoApproved = relevantMatches.filter((match) => match.correctClass && predictions[match.predictionIndex].itemId === key && predictions[match.predictionIndex].autoApproved).length;
    result[key] = {
      ...ratios({ truePositive, falsePositive: predictionIndexes.length - truePositive, falseNegative: referenceIndexes.length - truePositive }),
      referenceCount: referenceIndexes.length,
      highConfidenceCorrectPredictions,
      highConfidenceRecall: referenceIndexes.length ? highConfidenceCorrectPredictions / referenceIndexes.length : 0,
      autoApprovedPredictions,
      correctClassAutoApproved,
      autoApprovalPrecision: autoApprovedPredictions ? correctClassAutoApproved / autoApprovedPredictions : 0,
      autoApprovalRecall: referenceIndexes.length ? correctClassAutoApproved / referenceIndexes.length : 0
    };
  }
  return result;
}

function dominant(values: string[]): { value?: string; share: number } {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  let best: string | undefined; let bestCount = 0;
  for (const [value, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) if (count > bestCount) { best = value; bestCount = count; }
  return { value: best, share: values.length ? bestCount / values.length : 0 };
}

function legendRowMetrics(predictions: Prediction[], references: ReferenceOccurrence[], matches: Match[]): ReferenceEvaluation["byLegendRow"] {
  const ids = [...new Set(predictions.map((prediction) => prediction.legendId).filter((id): id is string => Boolean(id)))].sort();
  if (!ids.length) return undefined;
  const result: Record<string, LegendRowMetrics> = {};
  for (const id of ids) {
    const rowPredictions = predictions.filter((prediction) => prediction.legendId === id);
    const rowMatches = matches.filter((match) => predictions[match.predictionIndex].legendId === id);
    const assigned = dominant(rowPredictions.map((prediction) => prediction.itemId).filter((item): item is string => Boolean(item)));
    const trueDominant = dominant(rowMatches.map((match) => references[match.referenceIndex].itemId));
    const correct = rowMatches.filter((match) => match.correctClass).length;
    result[id] = {
      legendText: rowPredictions.find((prediction) => prediction.legendText)?.legendText,
      predictions: rowPredictions.length,
      matched: rowMatches.length,
      correctClass: correct,
      precision: rowPredictions.length ? rowMatches.length / rowPredictions.length : 0,
      classPrecision: rowPredictions.length ? correct / rowPredictions.length : 0,
      assignedItemId: assigned.value,
      dominantTrueItemId: trueDominant.value,
      dominantTrueItemShare: trueDominant.share,
      suspectedWrongClass: Boolean(assigned.value && trueDominant.value && assigned.value !== trueDominant.value)
    };
  }
  return result;
}

function countRow(referenceCount: number, predictedCount: number): CountAccuracyRow {
  const absoluteError = Math.abs(predictedCount - referenceCount);
  return {
    referenceCount,
    predictedCount,
    delta: predictedCount - referenceCount,
    absoluteError,
    percentError: referenceCount ? absoluteError / referenceCount : undefined
  };
}

function countAccuracy(classes: string[], predictions: Prediction[], references: ReferenceOccurrence[]): CountAccuracy {
  const byClass: Record<string, CountAccuracyRow> = {};
  for (const key of classes) {
    byClass[key] = countRow(
      references.filter((reference) => reference.itemId === key).length,
      predictions.filter((prediction) => prediction.itemId === key).length
    );
  }
  const total = countRow(references.length, predictions.filter((prediction) => Boolean(prediction.itemId)).length);
  const errorSum = Object.values(byClass).reduce((sum, row) => sum + row.absoluteError, 0);
  return { byClass, total, weightedPercentError: references.length ? errorSum / references.length : undefined };
}

function groupedQuality(
  keys: string[],
  predictions: Prediction[],
  references: ReferenceOccurrence[],
  matches: Match[],
  keyOf: (prediction: Prediction) => string,
  correctOnly: boolean
): Record<string, { predictions: number; localized?: number; correctClass?: number; precision: number; recall: number; f1: number }> {
  const result: Record<string, { predictions: number; localized?: number; correctClass?: number; precision: number; recall: number; f1: number }> = {};
  for (const key of keys) {
    const predictionIndexes = predictions.map((prediction, index) => keyOf(prediction) === key ? index : -1).filter((index) => index >= 0);
    const successful = matches.filter((match) => predictionIndexes.includes(match.predictionIndex) && (!correctOnly || match.correctClass));
    const successCount = successful.length;
    const precision = predictionIndexes.length ? successCount / predictionIndexes.length : 0;
    const recall = references.length ? successCount / references.length : 0;
    result[key] = {
      predictions: predictionIndexes.length,
      ...(correctOnly ? { correctClass: successCount } : { localized: successCount }),
      precision,
      recall,
      f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0
    };
  }
  return result;
}

export function evaluateDossierAgainstReference(input: {
  runId: string;
  track: string;
  dossier: unknown;
  reference: unknown;
  iouThreshold?: number;
}): ReferenceEvaluation {
  const parsedReference = referenceSetSchema.parse(input.reference);
  const iouThreshold = input.iouThreshold ?? 0.5;
  if (!(iouThreshold > 0 && iouThreshold <= 1)) throw new Error("IoU threshold deve estar entre 0 e 1.");
  const extracted = extractPredictions(input.dossier);
  if (String(extracted.analysis.inputSha256).toLowerCase() !== parsedReference.inputSha256.toLowerCase()) throw new Error("O SHA-256 do PDF do dossiê não corresponde ao conjunto de referência.");
  if (extracted.analysis.catalogVersion !== parsedReference.catalogVersion) throw new Error("A versão do catálogo do dossiê não corresponde à anotação de referência.");
  const referencePages = parsedReference.pages.map((page) => page.pageNumber).sort((left, right) => left - right);
  if (extracted.resultRecorded && JSON.stringify(extracted.pages) !== JSON.stringify(referencePages)) throw new Error("O conjunto de referência deve incluir todas as páginas do resultado, inclusive as páginas sem ocorrências.");
  const references = parsedReference.pages.flatMap((page) => page.occurrences.map((occurrence) => ({ ...occurrence, pageNumber: page.pageNumber })));
  const matches: Match[] = [];
  for (const page of parsedReference.pages) {
    const pagePredictions = extracted.predictions.filter((prediction) => prediction.pageNumber === page.pageNumber);
    const pageMatches = matchPage(pagePredictions, page.occurrences, iouThreshold);
    pageMatches.forEach((match) => matches.push({
      ...match,
      predictionIndex: extracted.predictions.indexOf(pagePredictions[match.predictionIndex]),
      referenceIndex: references.findIndex((reference) => reference.id === page.occurrences[match.referenceIndex].id)
    }));
  }
  const localized = matches.length;
  const correctClass = matches.filter((match) => match.correctClass).length;
  const unmatchedPredictionCount = extracted.predictions.length - localized;
  const unmatchedReferenceCount = references.length - localized;
  const autoApproved = extracted.predictions.map((prediction, index) => ({ prediction, index })).filter(({ prediction }) => prediction.autoApproved);
  const correctlyAutoApproved = matches.filter((match) => match.correctClass && extracted.predictions[match.predictionIndex].autoApproved).length;
  const classes = [...new Set([...references.map((reference) => reference.itemId), ...extracted.predictions.map((prediction) => prediction.itemId).filter((id): id is string => Boolean(id))])].sort();
  const methods = [...new Set(extracted.predictions.map((prediction) => prediction.detectionMethod))].sort();
  const sources = [...new Set(extracted.predictions.map((prediction) => prediction.classificationSource))].sort();
  const byClass = classCounts(classes, extracted.predictions, references, matches);
  const byDetectionMethod = groupedQuality(methods, extracted.predictions, references, matches, (prediction) => prediction.detectionMethod, false) as ReferenceEvaluation["byDetectionMethod"];
  const byClassificationSource = groupedQuality(sources, extracted.predictions, references, matches, (prediction) => prediction.classificationSource, true) as ReferenceEvaluation["byClassificationSource"];
  const byLegendRow = legendRowMetrics(extracted.predictions, references, matches);
  const counting = countAccuracy(classes, extracted.predictions, references);
  const classMetricCounts = { truePositive: correctClass, falsePositive: extracted.predictions.length - correctClass, falseNegative: references.length - correctClass };
  const classPrecision = classMetricCounts.truePositive + classMetricCounts.falsePositive ? classMetricCounts.truePositive / (classMetricCounts.truePositive + classMetricCounts.falsePositive) : 0;
  const classRecall = classMetricCounts.truePositive + classMetricCounts.falseNegative ? classMetricCounts.truePositive / (classMetricCounts.truePositive + classMetricCounts.falseNegative) : 0;
  const highConfidenceCorrect = matches.filter((match) => match.correctClass && extracted.predictions[match.predictionIndex].confidence === "alta").length;
  return {
    runId: input.runId,
    track: input.track,
    datasetId: parsedReference.datasetId,
    projectGroup: parsedReference.projectGroup,
    split: parsedReference.split,
    inputSha256: parsedReference.inputSha256,
    catalogVersion: parsedReference.catalogVersion,
    iouThreshold,
    coverage: { pages: parsedReference.pages.length, referenceOccurrences: references.length, predictions: extracted.predictions.length, candidates: extracted.candidates, findings: extracted.findings },
    detection: ratios({ truePositive: localized, falsePositive: unmatchedPredictionCount, falseNegative: unmatchedReferenceCount }),
    classification: {
      localizedMatches: localized,
      correctClass,
      accuracyWhenLocalized: localized ? correctClass / localized : 0,
      precision: classPrecision,
      recall: classRecall,
      f1: classPrecision + classRecall ? 2 * classPrecision * classRecall / (classPrecision + classRecall) : 0
    },
    highConfidence: { correctClassPredictions: highConfidenceCorrect, recall: references.length ? highConfidenceCorrect / references.length : 0 },
    automaticApproval: {
      autoApprovedPredictions: autoApproved.length,
      correctClassAutoApproved: correctlyAutoApproved,
      precision: autoApproved.length ? correctlyAutoApproved / autoApproved.length : 0,
      recall: references.length ? correctlyAutoApproved / references.length : 0
    },
    operation: extracted.operation,
    byClass,
    byDetectionMethod,
    byClassificationSource,
    ...(byLegendRow ? { byLegendRow } : {}),
    countAccuracy: counting
  };
}

function mean(values: number[]): number { return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0; }
function meanRecorded(values: Array<number | undefined>): number | undefined {
  const recorded = values.filter((value): value is number => value !== undefined && Number.isFinite(value));
  return recorded.length ? mean(recorded) : undefined;
}
function percentile(values: Array<number | undefined>, fraction: number): number | undefined {
  const recorded = values.filter((value): value is number => value !== undefined && Number.isFinite(value)).sort((left, right) => left - right);
  return recorded.length ? recorded[Math.ceil(recorded.length * fraction) - 1] : undefined;
}
function durationLabel(value: number | undefined): string {
  if (value === undefined) return "não registrada";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

export function assertNoProjectSplitLeakage(references: Array<Pick<ReferenceSet, "projectGroup" | "inputSha256" | "split">>): void {
  const splitByProject = new Map<string, ReferenceSet["split"]>();
  const splitByInput = new Map<string, ReferenceSet["split"]>();
  for (const reference of references) {
    const previousSplit = splitByProject.get(reference.projectGroup);
    if (previousSplit && previousSplit !== reference.split) {
      throw new Error(`Vazamento de projeto entre partições ${previousSplit} e ${reference.split}: ${reference.projectGroup}`);
    }
    splitByProject.set(reference.projectGroup, reference.split);

    const normalizedHash = reference.inputSha256.toLowerCase();
    const previousInputSplit = splitByInput.get(normalizedHash);
    if (previousInputSplit && previousInputSplit !== reference.split) {
      throw new Error(`Vazamento do mesmo PDF entre partições ${previousInputSplit} e ${reference.split}: ${normalizedHash}`);
    }
    splitByInput.set(normalizedHash, reference.split);
  }
}

export function summarizeEvaluationRuns(runs: ReferenceEvaluation[]): Array<{
  track: string;
  split: ReferenceSet["split"];
  runs: number;
  projectGroups: number;
  inputPdfs: number;
  detectionPrecisionMean: number;
  detectionRecallMean: number;
  classPrecisionMean: number;
  classRecallMean: number;
  highConfidenceRecallMean: number;
  automaticApprovalPrecisionMean: number;
  pooledDetection: Counts & { precision: number; recall: number; f1: number };
  pooledClassification: Counts & { precision: number; recall: number; f1: number };
  pooledHighConfidence: { correctClassPredictions: number; referenceOccurrences: number; recall: number };
  pooledAutomaticApproval: { autoApprovedPredictions: number; correctClassAutoApproved: number; referenceOccurrences: number; precision: number; recall: number };
  pooledByClass: ReferenceEvaluation["byClass"];
  failedRuns: number;
  queueWaitMsMean?: number;
  executionMsMean?: number;
  reportGenerationMsMean?: number;
  endToEndMsP95?: number;
  stageDurationStatsMs: Record<string, { samples: number; mean: number; p50: number; p95: number }>;
  stageFailures: Record<string, number>;
  terminalFailureStages: Record<string, number>;
}> {
  const groups = new Map<string, ReferenceEvaluation[]>();
  for (const run of runs) {
    const key = `${run.track}\u0000${run.split}`;
    groups.set(key, [...(groups.get(key) || []), run]);
  }
  return [...groups.entries()].map(([key, values]) => {
    const [track, split] = key.split("\u0000");
    const stageNames = [...new Set(values.flatMap((run) => Object.keys(run.operation.stageDurationsMs)))].sort();
    const stageFailureNames = [...new Set(values.flatMap((run) => Object.keys(run.operation.stageFailures)))].sort();
    const stageDurationStatsMs = Object.fromEntries(stageNames.map((stage) => {
      const durations = values.map((run) => run.operation.stageDurationsMs[stage]).filter((duration): duration is number => duration !== undefined);
      return [stage, {
        samples: durations.length,
        mean: mean(durations),
        p50: percentile(durations, 0.5) || 0,
        p95: percentile(durations, 0.95) || 0
      }];
    }));
    const terminalFailureStages: Record<string, number> = {};
    for (const run of values) {
      if (run.operation.status !== "failed" || !run.operation.failureStage) continue;
      terminalFailureStages[run.operation.failureStage] = (terminalFailureStages[run.operation.failureStage] || 0) + 1;
    }
    const detectionCounts = values.reduce((total, run) => ({
      truePositive: total.truePositive + run.detection.truePositive,
      falsePositive: total.falsePositive + run.detection.falsePositive,
      falseNegative: total.falseNegative + run.detection.falseNegative
    }), { truePositive: 0, falsePositive: 0, falseNegative: 0 });
    const classificationCounts = values.reduce((total, run) => ({
      truePositive: total.truePositive + run.classification.correctClass,
      falsePositive: total.falsePositive + run.coverage.predictions - run.classification.correctClass,
      falseNegative: total.falseNegative + run.coverage.referenceOccurrences - run.classification.correctClass
    }), { truePositive: 0, falsePositive: 0, falseNegative: 0 });
    const referenceOccurrences = values.reduce((total, run) => total + run.coverage.referenceOccurrences, 0);
    const highConfidenceCorrectPredictions = values.reduce((total, run) => total + run.highConfidence.correctClassPredictions, 0);
    const autoApprovedPredictions = values.reduce((total, run) => total + run.automaticApproval.autoApprovedPredictions, 0);
    const correctClassAutoApproved = values.reduce((total, run) => total + run.automaticApproval.correctClassAutoApproved, 0);
    const classIds = [...new Set(values.flatMap((run) => Object.keys(run.byClass)))].sort();
    const pooledByClass: ReferenceEvaluation["byClass"] = Object.fromEntries(classIds.map((itemId) => {
      const classRuns = values.map((run) => run.byClass[itemId]).filter((metrics) => Boolean(metrics));
      const counts = classRuns.reduce((total, metrics) => ({
        truePositive: total.truePositive + metrics.truePositive,
        falsePositive: total.falsePositive + metrics.falsePositive,
        falseNegative: total.falseNegative + metrics.falseNegative
      }), { truePositive: 0, falsePositive: 0, falseNegative: 0 });
      const referenceCount = classRuns.reduce((total, metrics) => total + metrics.referenceCount, 0);
      const highConfidenceCorrectPredictions = classRuns.reduce((total, metrics) => total + metrics.highConfidenceCorrectPredictions, 0);
      const autoApprovedPredictions = classRuns.reduce((total, metrics) => total + metrics.autoApprovedPredictions, 0);
      const correctClassAutoApproved = classRuns.reduce((total, metrics) => total + metrics.correctClassAutoApproved, 0);
      return [itemId, {
        ...ratios(counts),
        referenceCount,
        highConfidenceCorrectPredictions,
        highConfidenceRecall: referenceCount ? highConfidenceCorrectPredictions / referenceCount : 0,
        autoApprovedPredictions,
        correctClassAutoApproved,
        autoApprovalPrecision: autoApprovedPredictions ? correctClassAutoApproved / autoApprovedPredictions : 0,
        autoApprovalRecall: referenceCount ? correctClassAutoApproved / referenceCount : 0
      }];
    }));
    return {
      track,
      split: split as ReferenceSet["split"],
      runs: values.length,
      projectGroups: new Set(values.map((run) => run.projectGroup)).size,
      inputPdfs: new Set(values.map((run) => run.inputSha256.toLowerCase())).size,
      detectionPrecisionMean: mean(values.map((run) => run.detection.precision)),
      detectionRecallMean: mean(values.map((run) => run.detection.recall)),
      classPrecisionMean: mean(values.map((run) => run.classification.precision)),
      classRecallMean: mean(values.map((run) => run.classification.recall)),
      highConfidenceRecallMean: mean(values.map((run) => run.highConfidence.recall)),
      automaticApprovalPrecisionMean: mean(values.map((run) => run.automaticApproval.precision)),
      pooledDetection: ratios(detectionCounts),
      pooledClassification: ratios(classificationCounts),
      pooledHighConfidence: {
        correctClassPredictions: highConfidenceCorrectPredictions,
        referenceOccurrences,
        recall: referenceOccurrences ? highConfidenceCorrectPredictions / referenceOccurrences : 0
      },
      pooledAutomaticApproval: {
        autoApprovedPredictions,
        correctClassAutoApproved,
        referenceOccurrences,
        precision: autoApprovedPredictions ? correctClassAutoApproved / autoApprovedPredictions : 0,
        recall: referenceOccurrences ? correctClassAutoApproved / referenceOccurrences : 0
      },
      pooledByClass,
      failedRuns: values.filter((run) => run.operation.status === "failed").length,
      queueWaitMsMean: meanRecorded(values.map((run) => run.operation.queueWaitMs)),
      executionMsMean: meanRecorded(values.map((run) => run.operation.executionMs)),
      reportGenerationMsMean: meanRecorded(values.map((run) => run.operation.reportGenerationMs)),
      endToEndMsP95: percentile(values.map((run) => run.operation.endToEndMs), 0.95),
      stageDurationStatsMs,
      stageFailures: Object.fromEntries(stageFailureNames.map((stage) => [stage,
        values.reduce((total, run) => total + (run.operation.stageFailures[stage] || 0), 0)
      ])),
      terminalFailureStages
    };
  });
}

export function evaluationMarkdown(runs: ReferenceEvaluation[]): string {
  const summaries = summarizeEvaluationRuns(runs);
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    "# Relatório de validação por referência humana",
    "",
    "> A métrica representa somente os PDFs, versões de catálogo, protocolo de anotação e execuções incluídos neste relatório.",
    "",
    "## Resumo por trilha e partição",
    "",
    "As taxas desta tabela são médias macro: cada execução tem o mesmo peso, independentemente do número de ocorrências anotadas.",
    "",
    "| Trilha | Partição | Execuções | Projetos | PDFs | Falhas | Precisão localização (macro) | Recall localização (macro) | Precisão classe (macro) | Recall classe (macro) | Recall alta confiança (macro) | Precisão autoaprovação (macro) | Espera média na fila | Execução média | Relatórios médios | P95 total |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...summaries.map((row) => `| ${row.track} | ${row.split} | ${row.runs} | ${row.projectGroups} | ${row.inputPdfs} | ${row.failedRuns} | ${pct(row.detectionPrecisionMean)} | ${pct(row.detectionRecallMean)} | ${pct(row.classPrecisionMean)} | ${pct(row.classRecallMean)} | ${pct(row.highConfidenceRecallMean)} | ${pct(row.automaticApprovalPrecisionMean)} | ${durationLabel(row.queueWaitMsMean)} | ${durationLabel(row.executionMsMean)} | ${durationLabel(row.reportGenerationMsMean)} | ${durationLabel(row.endToEndMsP95)} |`),
    "",
    "### Métricas micro agregadas",
    "",
    "As métricas micro somam primeiro os casos, previsões e erros de todas as execuções da mesma trilha/partição; plantas maiores contribuem proporcionalmente ao número de ocorrências.",
    "",
    "| Trilha | Partição | Localização TP/FP/FN | Precisão localização | Recall localização | Classe TP/FP/FN | Precisão classe | Recall classe | Alta correta / referências | Recall alta | Autoaprovadas corretas / autoaprovadas | Precisão autoaprovação | Recall autoaprovação |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...summaries.map((row) => `| ${row.track} | ${row.split} | ${row.pooledDetection.truePositive}/${row.pooledDetection.falsePositive}/${row.pooledDetection.falseNegative} | ${pct(row.pooledDetection.precision)} | ${pct(row.pooledDetection.recall)} | ${row.pooledClassification.truePositive}/${row.pooledClassification.falsePositive}/${row.pooledClassification.falseNegative} | ${pct(row.pooledClassification.precision)} | ${pct(row.pooledClassification.recall)} | ${row.pooledHighConfidence.correctClassPredictions}/${row.pooledHighConfidence.referenceOccurrences} | ${pct(row.pooledHighConfidence.recall)} | ${row.pooledAutomaticApproval.correctClassAutoApproved}/${row.pooledAutomaticApproval.autoApprovedPredictions} | ${pct(row.pooledAutomaticApproval.precision)} | ${pct(row.pooledAutomaticApproval.recall)} |`),
    "",
    "#### Métricas micro por classe",
    "",
    "| Trilha | Partição | Classe | Referências | TP/FP/FN | Precisão | Recall | Recall alta confiança | Autoaprovadas corretas / total | Precisão autoaprovação | Recall autoaprovação |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...summaries.flatMap((row) => Object.entries(row.pooledByClass).map(([itemId, metrics]) => `| ${row.track} | ${row.split} | ${itemId} | ${metrics.referenceCount} | ${metrics.truePositive}/${metrics.falsePositive}/${metrics.falseNegative} | ${pct(metrics.precision)} | ${pct(metrics.recall)} | ${pct(metrics.highConfidenceRecall)} | ${metrics.correctClassAutoApproved}/${metrics.autoApprovedPredictions} | ${pct(metrics.autoApprovalPrecision)} | ${pct(metrics.autoApprovalRecall)} |`)),
    ...(summaries.some((row) => Object.keys(row.stageDurationStatsMs).length || Object.keys(row.stageFailures).length || Object.keys(row.terminalFailureStages).length) ? [
      "",
      "### Operação por etapa",
      "",
      "| Trilha | Partição | Etapa | Amostras | Média (ms) | P50 (ms) | P95 (ms) | Falhas internas | Falhas terminais |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|",
      ...summaries.flatMap((row) => {
        const stages = [...new Set([
          ...Object.keys(row.stageDurationStatsMs),
          ...Object.keys(row.stageFailures),
          ...Object.keys(row.terminalFailureStages)
        ])].sort();
        return stages.map((stage) => {
          const stats = row.stageDurationStatsMs[stage];
          return `| ${row.track} | ${row.split} | ${stage} | ${stats?.samples ?? 0} | ${stats ? Math.round(stats.mean) : "não registrada"} | ${stats ? Math.round(stats.p50) : "não registrada"} | ${stats ? Math.round(stats.p95) : "não registrada"} | ${row.stageFailures[stage] || 0} | ${row.terminalFailureStages[stage] || 0} |`;
        });
      })
    ] : []),
    "",
    "## Execuções",
    "",
    ...runs.flatMap((run) => [
      `### ${run.runId} · ${run.track} · ${run.split}`,
      "",
      `- Referência: ${run.datasetId}; grupo de projeto: ${run.projectGroup}; páginas completas: ${run.coverage.pages}.`,
      `- Casos anotados: ${run.coverage.referenceOccurrences}; candidatos persistidos: ${run.coverage.candidates}; ocorrências classificadas persistidas: ${run.coverage.findings}; previsões avaliadas: ${run.coverage.predictions}.`,
      `- Localização: precisão ${pct(run.detection.precision)}, recall ${pct(run.detection.recall)}, F1 ${pct(run.detection.f1)} (IoU ≥ ${run.iouThreshold}).`,
      `- Classificação: ${run.classification.correctClass}/${run.classification.localizedMatches} classes corretas entre localizações pareadas; precisão ${pct(run.classification.precision)}, recall ${pct(run.classification.recall)}.`,
      `- Alta confiança correta: ${run.highConfidence.correctClassPredictions}; recall sobre todas as referências: ${pct(run.highConfidence.recall)}.`,
      `- Autoaprovação: ${run.automaticApproval.correctClassAutoApproved}/${run.automaticApproval.autoApprovedPredictions} corretas; precisão ${pct(run.automaticApproval.precision)}, recall ${pct(run.automaticApproval.recall)}.`,
      `- Operação: ${run.operation.status}; espera na fila ${durationLabel(run.operation.queueWaitMs)}; execução ${durationLabel(run.operation.executionMs)}; relatórios ${durationLabel(run.operation.reportGenerationMs)}; total até resultado/erro ${durationLabel(run.operation.endToEndMs)}${run.operation.resultToReportsMs === undefined ? "" : `; intervalo resultado-relatórios ${durationLabel(run.operation.resultToReportsMs)}`}.`,
      ...(run.operation.failureCode ? [`- Falha: ${run.operation.failureCode}${run.operation.failureStage ? `; última etapa registrada: ${run.operation.failureStage}` : ""}.`] : []),
      ...(Object.keys(run.operation.stageDurationsMs).length ? [
        "- Duração por etapa (ms): " + Object.entries(run.operation.stageDurationsMs).map(([stage, duration]) => `${stage}=${Math.round(duration)}`).join(", ") + "."
      ] : []),
      ...(Object.entries(run.operation.stageFailures).some(([, count]) => count > 0) ? [
        "- Falhas recuperadas por etapa: " + Object.entries(run.operation.stageFailures).filter(([, count]) => count > 0).map(([stage, count]) => `${stage}=${count}`).join(", ") + "."
      ] : []),
      "",
      "#### Por classe",
      "",
      "| ID da classe | Referências | Precisão | Recall | F1 | Recall alta confiança | Precisão autoaprovação | Recall autoaprovação |",
      "|---|---:|---:|---:|---:|---:|---:|---:|",
      ...Object.entries(run.byClass).map(([itemId, metrics]) => `| ${itemId} | ${metrics.referenceCount} | ${pct(metrics.precision)} | ${pct(metrics.recall)} | ${pct(metrics.f1)} | ${pct(metrics.highConfidenceRecall)} | ${pct(metrics.autoApprovalPrecision)} | ${pct(metrics.autoApprovalRecall)} |`),
      "",
      "#### Por método de detecção",
      "",
      "| Método | Previsões | Localizadas | Precisão localização | Recall global de referências |",
      "|---|---:|---:|---:|---:|",
      ...Object.entries(run.byDetectionMethod).map(([method, metrics]) => `| ${method} | ${metrics.predictions} | ${metrics.localized} | ${pct(metrics.precision)} | ${pct(metrics.recall)} |`),
      "",
      "#### Por origem de classificação",
      "",
      "| Origem | Previsões | Classe correta | Precisão | Recall global de referências |",
      "|---|---:|---:|---:|---:|",
      ...Object.entries(run.byClassificationSource).map(([source, metrics]) => `| ${source} | ${metrics.predictions} | ${metrics.correctClass} | ${pct(metrics.precision)} | ${pct(metrics.recall)} |`),
      ...(run.countAccuracy ? [
        "",
        "#### Acurácia de contagem por classe",
        "",
        "| ID da classe | Referência | Previsto | Diferença | Erro absoluto | Erro % |",
        "|---|---:|---:|---:|---:|---:|",
        ...Object.entries(run.countAccuracy.byClass).map(([itemId, row]) => `| ${itemId} | ${row.referenceCount} | ${row.predictedCount} | ${row.delta} | ${row.absoluteError} | ${row.percentError === undefined ? "n/a" : pct(row.percentError)} |`),
        `| **Total** | ${run.countAccuracy.total.referenceCount} | ${run.countAccuracy.total.predictedCount} | ${run.countAccuracy.total.delta} | ${run.countAccuracy.total.absoluteError} | ${run.countAccuracy.total.percentError === undefined ? "n/a" : pct(run.countAccuracy.total.percentError)} |`,
        "",
        `Erro ponderado (soma dos erros absolutos por classe / total de referências): ${run.countAccuracy.weightedPercentError === undefined ? "n/a" : pct(run.countAccuracy.weightedPercentError)}.`
      ] : []),
      ...(run.byLegendRow ? [
        "",
        "#### Por linha de legenda",
        "",
        "| Linha | Texto | Previsões | Pareadas | Precisão | Classe atribuída | Classe verdadeira dominante | Suspeita de classe errada |",
        "|---|---|---:|---:|---:|---|---|---|",
        ...Object.entries(run.byLegendRow).map(([id, row]) => `| ${id} | ${(row.legendText || "").replace(/\|/g, "\\|")} | ${row.predictions} | ${row.matched} | ${pct(row.precision)} | ${row.assignedItemId || "-"} | ${row.dominantTrueItemId ? `${row.dominantTrueItemId} (${pct(row.dominantTrueItemShare)})` : "-"} | ${row.suspectedWrongClass ? "SIM" : "não"} |`)
      ] : []),
      ""
    ]),
    "## Limites",
    "",
    "- Este relatório não calibra probabilidades: usa a faixa de confiança que o pipeline gravou e a marca explícita de autoaprovação.",
    "- A referência humana deve cobrir toda a área contável de cada página e passar por adjudicação; páginas sem itens precisam ser incluídas com lista vazia.",
    "- Os resultados não provam generalização para projetos fora do conjunto `independent_test`.",
    "- A comparação por etapa de segmentação de área útil exige uma referência de regiões e eventos de saída dessa etapa; dossiês sem essa evidência não recebem uma métrica de segmentação."
  ];
  return `${lines.join("\n")}\n`;
}
