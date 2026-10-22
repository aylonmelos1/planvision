import { randomUUID } from "node:crypto";
import { catalogItemById } from "../catalog";
import { qualifiesForAutomaticApproval } from "../../domain/confidence";
import { PlanvisionError } from "../../domain/errors";
import { currentReviewWarnings } from "../../application/review-warnings";
import { toHumanReviewedOccurrenceExample, toHumanReviewedRejectionExample } from "../../domain/review-learning";
import {
  AddFindingInput,
  AnalysisAiUsageInput,
  AnalysisAiUsagePeriodSummary,
  AnalysisAiUsageRecord,
  AnalysisDossierEvent,
  AnalysisDossierEventType,
  AnalysisDossierReflection,
  AnalysisProvenance,
  AnalysisCandidate,
  AnalysisRecord,
  AnalysisRepository,
  AnalysisSummary,
  Catalog,
  CreateAnalysisInput,
  Finding,
  PipelineOutput,
  ProgressUpdate,
  ReviewHistoryState,
  ReviewFeedbackDraft,
  ReviewFeedbackEvent,
  ReviewFeedbackFilter,
  HumanReviewedOccurrenceExample,
  HumanReviewedOccurrenceExampleQuery,
  HumanReviewedRejectionExample,
  HumanReviewedRejectionExampleQuery,
  ReviewSnapshot,
  ReviewTransaction,
  SymbolImageUpload,
  SymbolLibraryInput,
  SymbolLibraryRecord,
  SymbolLibraryVersion,
  SymbolReferenceImage,
  ReviewStatus,
  RuntimeSettingRecord,
  Sheet,
  UpdateCandidateInput,
  UpdateFindingInput
} from "../../domain/types";

type MemoryAnalysis = {
  record: Omit<AnalysisRecord, "summary" | "activeItemIds">;
  activeItemIds: string[];
  warnings: string[];
  sheets: Sheet[];
  findings: Finding[];
  candidates: AnalysisCandidate[];
  history: MemoryHistoryEntry[];
  feedback: ReviewFeedbackEvent[];
  dossierEvents: AnalysisDossierEvent[];
  artifacts: Map<"csv" | "md", { path: string; sha256: string }>;
};

type MemoryHistoryEntry = {
  id: number;
  label: string;
  actorUserId?: string;
  before: ReviewSnapshot;
  after: ReviewSnapshot;
  undone: boolean;
  discarded: boolean;
};

const now = (): string => new Date().toISOString();

function cloneSnapshot(snapshot: ReviewSnapshot): ReviewSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as ReviewSnapshot;
}

function snapshotSignature(snapshot: ReviewSnapshot): string {
  return JSON.stringify(snapshot);
}

function dossierEvidence(evidence: Finding["evidence"]): Finding["evidence"] {
  const { previewPath: _previewPath, ...safeEvidence } = evidence;
  return JSON.parse(JSON.stringify(safeEvidence)) as Finding["evidence"];
}

function dossierSnapshot(snapshot: ReviewSnapshot): ReviewSnapshot {
  return {
    ...snapshot,
    findings: snapshot.findings.map((finding) => ({ ...finding, evidence: dossierEvidence(finding.evidence) })),
    candidates: snapshot.candidates.map((candidate) => ({ ...candidate, evidence: dossierEvidence(candidate.evidence) }))
  };
}

export class MemoryRepository implements AnalysisRepository {
  private readonly analyses = new Map<string, MemoryAnalysis>();
  private readonly aiUsage = new Map<string, AnalysisAiUsageRecord[]>();
  private readonly pendingAnalysisStorageCleanup = new Set<string>();
  private readonly catalog: Catalog;
  private historySequence = 0;
  private dossierSequence = 0;
  private readonly reviewLocks = new Map<string, Promise<void>>();

  public constructor(catalog: Catalog) {
    this.catalog = catalog;
  }

  async listRuntimeSettings(): Promise<RuntimeSettingRecord[]> { return []; }

  async saveRuntimeSettings(_settings: RuntimeSettingRecord[], _resetKeys: string[] = []): Promise<void> {
    throw new PlanvisionError("DATABASE_REQUIRED", "As configurações administrativas persistentes precisam de DATABASE_URL e PostgreSQL", 503);
  }

  async recordAnalysisAiUsage(analysisId: string, usage: AnalysisAiUsageInput): Promise<void> {
    this.requireState(analysisId);
    const records = this.aiUsage.get(analysisId) || [];
    records.push({ ...usage, id: records.length + 1, analysisId, createdAt: now() });
    this.aiUsage.set(analysisId, records);
  }

  async listAnalysisAiUsage(analysisId: string): Promise<AnalysisAiUsageRecord[]> {
    this.requireState(analysisId);
    return (this.aiUsage.get(analysisId) || []).map((record) => ({ ...record }));
  }

  async listAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsageRecord[]> {
    const fromTime = Date.parse(from);
    const toTime = Date.parse(to);
    return [...this.aiUsage.values()].flat()
      .filter((record) => Date.parse(record.createdAt) >= fromTime && Date.parse(record.createdAt) < toTime)
      .map((record) => ({ ...record }));
  }

  async summarizeAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsagePeriodSummary> {
    const fromTime = Date.parse(from);
    const toTime = Date.parse(to);
    const records = [...this.aiUsage.values()].flat()
      .filter((record) => Date.parse(record.createdAt) >= fromTime && Date.parse(record.createdAt) < toTime);
    const analysisIds = new Set(records.map((record) => record.analysisId));
    const groups = new Map<string, {
      group: AnalysisAiUsagePeriodSummary["groups"][number];
      analysisIds: Set<string>;
      inputUnknown: boolean;
      outputUnknown: boolean;
      costUnknown: boolean;
    }>();
    for (const record of records) {
      const key = JSON.stringify([record.provider, record.model, record.success, record.fromCache, record.costStatus]);
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          group: {
            provider: record.provider,
            model: record.model,
            status: record.success ? "success" : "failure",
            fromCache: record.fromCache,
            costStatus: record.costStatus,
            calls: 0,
            analyses: 0,
            inputTokens: 0,
            outputTokens: 0,
            unknownTokenCalls: 0,
            latencyMs: 0,
            estimatedCostUsd: 0
          },
          analysisIds: new Set(),
          inputUnknown: false,
          outputUnknown: false,
          costUnknown: false
        };
        groups.set(key, entry);
      }
      entry.group.calls += 1;
      entry.analysisIds.add(record.analysisId);
      entry.group.latencyMs += record.latencyMs;
      if (record.inputTokens === null) entry.inputUnknown = true;
      else if (entry.group.inputTokens !== null) entry.group.inputTokens += record.inputTokens;
      if (record.outputTokens === null) entry.outputUnknown = true;
      else if (entry.group.outputTokens !== null) entry.group.outputTokens += record.outputTokens;
      if (record.inputTokens === null || record.outputTokens === null) entry.group.unknownTokenCalls += 1;
      if (record.estimatedCostUsd === null) entry.costUnknown = true;
      else if (entry.group.estimatedCostUsd !== null) entry.group.estimatedCostUsd += record.estimatedCostUsd;
    }
    return {
      analyses: analysisIds.size,
      groups: [...groups.values()].map(({ group, analysisIds: ids, inputUnknown, outputUnknown, costUnknown }) => ({
        ...group,
        analyses: ids.size,
        inputTokens: inputUnknown ? null : group.inputTokens,
        outputTokens: outputUnknown ? null : group.outputTokens,
        estimatedCostUsd: costUnknown ? null : group.estimatedCostUsd
      }))
    };
  }

  async getCurrentCatalog(): Promise<Catalog> { return this.catalog; }

  async getCatalogForAnalysis(id: string): Promise<Catalog> {
    this.requireState(id);
    return this.catalog;
  }

  async getSymbolLibrary(includeInactive = false): Promise<SymbolLibraryRecord[]> {
    void includeInactive;
    const timestamp = now();
    return this.catalog.items.map((item) => {
      const origin = item.origin || "it4";
      const itemVersion = item.itemVersion || 1;
      return {
        ...item,
        origin,
        itemVersion,
        provenance: origin === "it4"
          ? itemVersion > 1 ? "it4_seed_edited" as const : "it4_seed_original" as const
          : itemVersion > 1 ? "custom_edited" as const : "custom_original" as const,
        active: true,
        createdAt: timestamp,
        updatedAt: timestamp,
        referenceImages: item.referenceImages || []
      };
    });
  }

  async getSymbolLibraryVersions(itemId: string): Promise<SymbolLibraryVersion[]> {
    const item = this.catalog.items.find((candidate) => candidate.id === itemId);
    if (!item) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo não encontrado", 404);
    return [{
      itemId, version: item.itemVersion || 1, name: item.name, description: item.description || "",
      visualDescription: item.visualDescription, visualProfile: item.visualProfile, category: item.category, unit: item.unit,
      measurementType: item.measurementType, aliases: [...item.aliases], referencePage: item.referencePage,
      referenceImageIds: [], changeNote: "Catálogo somente leitura; configure PostgreSQL para editar a biblioteca.", createdAt: now()
    }];
  }

  async createSymbolLibraryItem(_input: SymbolLibraryInput, _images: SymbolImageUpload[]): Promise<SymbolLibraryRecord> {
    throw new PlanvisionError("DATABASE_REQUIRED", "A biblioteca editável precisa de DATABASE_URL e PostgreSQL", 503);
  }

  async addSymbolToAnalysisCatalog(analysisId: string, itemId: string): Promise<void> {
    this.requireState(analysisId);
    if (!this.catalog.items.some((item) => item.id === itemId)) {
      throw new PlanvisionError("DATABASE_REQUIRED", "A biblioteca editável precisa de DATABASE_URL e PostgreSQL", 503);
    }
  }

  async updateSymbolLibraryItem(_itemId: string, _input: SymbolLibraryInput, _images: SymbolImageUpload[]): Promise<SymbolLibraryRecord> {
    throw new PlanvisionError("DATABASE_REQUIRED", "A biblioteca editável precisa de DATABASE_URL e PostgreSQL", 503);
  }

  async setSymbolLibraryItemActive(_itemId: string, _active: boolean): Promise<SymbolLibraryRecord> {
    throw new PlanvisionError("DATABASE_REQUIRED", "A biblioteca editável precisa de DATABASE_URL e PostgreSQL", 503);
  }

  async getSymbolLibraryImage(_imageId: string): Promise<SymbolReferenceImage & { bytes: Uint8Array }> {
    throw new PlanvisionError("SYMBOL_IMAGE_NOT_FOUND", "Imagem de referência não encontrada", 404);
  }

  async getSymbolReferenceImages(_imageIds: string[]): Promise<SymbolReferenceImage[]> { return []; }

  async createAnalysis(input: CreateAnalysisInput): Promise<AnalysisRecord> {
    if (this.analyses.has(input.id)) throw new PlanvisionError("ANALYSIS_EXISTS", "Esta análise já existe", 409);
    const timestamp = now();
    this.analyses.set(input.id, {
      record: {
        id: input.id,
        executionAttempt: 0,
        ownerUserId: input.ownerUserId,
        name: input.name,
        originalFilename: input.originalFilename,
        inputSha256: input.inputSha256,
        status: "queued",
        progressStage: "Aguardando análise",
        progressPercent: 0,
        requiresReview: true,
        catalogVersion: input.catalogVersion,
        provider: "baseline-vector-cv",
        createdAt: timestamp,
        updatedAt: timestamp
      },
      activeItemIds: [],
      warnings: [],
      sheets: [],
      findings: [],
      candidates: [],
      history: [],
      feedback: [],
      dossierEvents: [],
      artifacts: new Map()
    });
    this.appendDossierEvent(this.requireState(input.id), "analysis_created", {
      originalFilename: input.originalFilename,
      inputSha256: input.inputSha256,
      catalogVersion: input.catalogVersion,
      ownerUserId: input.ownerUserId || null
    });
    return this.require(input.id);
  }

  async getAnalysis(id: string): Promise<AnalysisRecord | undefined> {
    if (!this.analyses.has(id)) return undefined;
    return this.require(id);
  }

  async updateAnalysisName(id: string, name: string, actorUserId?: string): Promise<AnalysisRecord> {
    const state = this.requireState(id);
    const previousName = state.record.name;
    state.record.name = name;
    state.record.updatedAt = now();
    this.appendDossierEvent(state, "analysis_metadata_updated", { field: "name", previousValue: previousName, value: name }, actorUserId);
    return this.require(id);
  }

  async deleteAnalysis(id: string): Promise<void> {
    const state = this.requireState(id);
    if (["queued", "inspecting", "detecting", "validating"].includes(state.record.status)) {
      throw new PlanvisionError("ANALYSIS_IN_PROGRESS", "Uma análise em andamento não pode ser excluída", 409);
    }
    this.analyses.delete(id);
    this.aiUsage.delete(id);
    this.pendingAnalysisStorageCleanup.add(id);
  }

  async listPendingAnalysisStorageCleanup(): Promise<string[]> {
    return [...this.pendingAnalysisStorageCleanup];
  }

  async completeAnalysisStorageCleanup(id: string): Promise<void> {
    this.pendingAnalysisStorageCleanup.delete(id);
  }

  async requestAnalysisRetry(id: string, actorUserId?: string): Promise<AnalysisRecord> {
    const state = this.requireState(id);
    if (state.record.status !== "failed") {
      throw new PlanvisionError("ANALYSIS_RETRY_NOT_ALLOWED", "Somente uma análise com falha pode ser reprocessada", 409);
    }
    const previousErrorCode = state.record.errorCode;
    const previousProgressStage = state.record.progressStage;
    const previousProgressPercent = state.record.progressPercent;
    const retryNumber = (state.record.executionAttempt || 0) + 1;
    state.record.executionAttempt = retryNumber;
    state.record.status = "queued";
    state.record.progressStage = "Aguardando reprocessamento";
    state.record.progressPercent = 0;
    state.record.requiresReview = true;
    state.record.updatedAt = now();
    delete state.record.errorCode;
    delete state.record.errorMessage;
    delete state.record.approvedAt;
    // Old files stay on disk and in the dossier, but are no longer presented
    // as the current report set while this attempt is running.
    state.artifacts.clear();
    this.appendDossierEvent(state, "analysis_retry_requested", {
      retryNumber,
      previousErrorCode: previousErrorCode || null,
      previousProgressStage,
      previousProgressPercent
    }, actorUserId);
    return this.require(id);
  }

  async listAnalyses(options: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<AnalysisRecord[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)));
    const offset = Math.max(0, Math.floor(options.offset || 0));
    const search = options.search?.trim().toLocaleLowerCase("pt-BR");
    return [...this.analyses.values()]
      .map((state) => state.record)
      .filter((analysis) => options.ownerUserId === undefined || analysis.ownerUserId === options.ownerUserId)
      .filter((analysis) => options.ownerUserIds === undefined || Boolean(analysis.ownerUserId && options.ownerUserIds.includes(analysis.ownerUserId)))
      .filter((analysis) => !options.status || analysis.status === options.status)
      .filter((analysis) => !search || `${analysis.name}\n${analysis.originalFilename}`.toLocaleLowerCase("pt-BR").includes(search))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(offset, offset + limit)
      .map((record) => this.require(record.id));
  }

  async listAnalysesPage(options: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; cursor?: { id: string }; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<{ analyses: AnalysisRecord[]; hasMore: boolean; nextCursor?: { id: string } }> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)));
    const offset = Math.max(0, Math.floor(options.offset || 0));
    const search = options.search?.trim().toLocaleLowerCase("pt-BR");
    const sorted = [...this.analyses.values()]
      .map((state) => state.record)
      .filter((analysis) => options.ownerUserId === undefined || analysis.ownerUserId === options.ownerUserId)
      .filter((analysis) => options.ownerUserIds === undefined || Boolean(analysis.ownerUserId && options.ownerUserIds.includes(analysis.ownerUserId)))
      .filter((analysis) => !options.status || analysis.status === options.status)
      .filter((analysis) => !search || `${analysis.name}\n${analysis.originalFilename}`.toLocaleLowerCase("pt-BR").includes(search))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    const cursorIndex = options.cursor ? sorted.findIndex((analysis) => analysis.id === options.cursor?.id) : -1;
    const eligible = options.cursor ? (cursorIndex >= 0 ? sorted.slice(cursorIndex + 1) : []) : sorted;
    const rows = eligible.slice(offset, offset + limit + 1);
    const hasMore = rows.length > limit;
    const records = rows.slice(0, limit).map((record) => this.require(record.id));
    const last = records[records.length - 1];
    return {
      analyses: records,
      hasMore,
      ...(hasMore && last ? { nextCursor: { id: last.id } } : {})
    };
  }

  async countAnalyses(options: { ownerUserId?: string; ownerUserIds?: string[]; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<number> {
    const search = options.search?.trim().toLocaleLowerCase("pt-BR");
    return [...this.analyses.values()]
      .map((state) => state.record)
      .filter((analysis) => options.ownerUserId === undefined || analysis.ownerUserId === options.ownerUserId)
      .filter((analysis) => options.ownerUserIds === undefined || Boolean(analysis.ownerUserId && options.ownerUserIds.includes(analysis.ownerUserId)))
      .filter((analysis) => !options.status || analysis.status === options.status)
      .filter((analysis) => !search || `${analysis.name}\n${analysis.originalFilename}`.toLocaleLowerCase("pt-BR").includes(search))
      .length;
  }

  async updateProgress(id: string, update: ProgressUpdate, executionAttempt?: number): Promise<void> {
    const state = this.requireState(id);
    if (executionAttempt !== undefined && (state.record.executionAttempt || 0) !== executionAttempt) {
      throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
    }
    if (!["queued", "inspecting", "detecting", "validating"].includes(state.record.status)) {
      throw new PlanvisionError("ANALYSIS_EXECUTION_NOT_ACTIVE", "A análise não está em uma etapa de processamento", 409);
    }
    state.record.status = update.status;
    state.record.progressStage = update.stage;
    state.record.progressPercent = update.percent;
    if (update.requiresReview !== undefined) state.record.requiresReview = update.requiresReview;
    state.record.updatedAt = now();
  }

  async failAnalysis(id: string, code: string, message: string, executionAttempt?: number): Promise<boolean> {
    const state = this.requireState(id);
    if (executionAttempt !== undefined && (state.record.executionAttempt || 0) !== executionAttempt) return false;
    const processing = ["queued", "inspecting", "detecting", "validating"].includes(state.record.status);
    const reportFailure = executionAttempt !== undefined && state.record.status === "ready_for_review";
    if (!processing && !reportFailure) return false;
    const failedAtStage = state.record.progressStage;
    const lastProgressPercent = state.record.progressPercent;
    state.record.status = "failed";
    state.record.progressStage = "A análise não foi concluída";
    // Falha não é conclusão: preserve o último percentual observado para o
    // front mostrar onde o worker parou, sem uma barra enganosa em 100%.
    state.record.progressPercent = Math.min(99, state.record.progressPercent);
    state.record.errorCode = code;
    state.record.errorMessage = message;
    state.record.updatedAt = now();
    this.appendDossierEvent(state, "analysis_failed", { code, failedAtStage, lastProgressPercent });
    return true;
  }

  async savePipelineOutput(id: string, output: PipelineOutput, executionAttempt?: number): Promise<void> {
    const state = this.requireState(id);
    if (executionAttempt !== undefined && (state.record.executionAttempt || 0) !== executionAttempt) {
      throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
    }
    if (!["queued", "inspecting", "detecting", "validating"].includes(state.record.status)) {
      throw new PlanvisionError("ANALYSIS_EXECUTION_NOT_ACTIVE", "A análise não está em uma etapa de processamento", 409);
    }
    state.history = [];
    const sheetIds = new Map<number, string>();
    state.sheets = output.pages.map((page) => {
      const sheetId = randomUUID();
      sheetIds.set(page.pageNumber, sheetId);
      return {
        id: sheetId,
        pageNumber: page.pageNumber,
        widthPt: page.widthPt,
        heightPt: page.heightPt,
        rotation: page.rotation,
        sheetType: page.sheetType,
        name: page.name,
        originalName: page.name,
        renamed: false,
        text: page.text,
        previewPath: page.previewPath,
        countRegion: page.countRegion,
        excludedRegions: page.excludedRegions
      };
    });
    state.findings = output.findings.flatMap((finding) => {
      const sheetId = sheetIds.get(finding.pageNumber);
      if (!sheetId) return [];
      catalogItemById(this.catalog, finding.itemId);
      const { pageNumber: _pageNumber, ...rest } = finding;
      const autoApproved = qualifiesForAutomaticApproval(finding);
      return [{
        ...rest,
        id: randomUUID(),
        analysisId: id,
        sheetId,
        evidence: { ...finding.evidence, ...(autoApproved ? { autoApproved: true } : {}) },
        reviewStatus: autoApproved ? "accepted" : "suggested"
      }];
    });
    state.candidates = (output.candidates || []).flatMap((candidate) => {
      const sheetId = sheetIds.get(candidate.pageNumber);
      if (!sheetId) return [];
      const validAlternatives = candidate.alternatives.filter((alternative) => {
        try { catalogItemById(this.catalog, alternative.itemId); return true; } catch { return false; }
      });
      if (candidate.selectedItemId) catalogItemById(this.catalog, candidate.selectedItemId);
      const { pageNumber: _pageNumber, ...rest } = candidate;
      return [{ ...rest, id: randomUUID(), analysisId: id, sheetId, alternatives: validAlternatives }];
    });
    state.activeItemIds = [...new Set(output.activeItemIds)].filter((itemId) => {
      try {
        catalogItemById(this.catalog, itemId);
        return true;
      } catch {
        return false;
      }
    });
    state.warnings = [...new Set(output.warnings)];
    state.record.provider = output.provider;
    state.record.requiresReview = state.warnings.length > 0
      || state.findings.some((finding) => finding.reviewStatus === "suggested")
      || this.pendingCandidates(state) > 0;
    state.record.status = "ready_for_review";
    state.record.progressStage = "Pronto para conferência";
    state.record.progressPercent = 100;
    state.record.updatedAt = now();
    this.appendDossierEvent(state, "pipeline_result_recorded", {
      provider: output.provider,
      provenance: output.provenance || null,
      inputSha256: state.record.inputSha256,
      catalogVersion: state.record.catalogVersion,
      activeItemIds: state.activeItemIds,
      warnings: state.warnings,
      sheets: output.pages.map(({ pageNumber, sheetType, name, widthPt, heightPt, rotation, countRegion, excludedRegions, layoutPageType, layoutConfidence, scopeApplied, scopeRegions }) => ({
        pageNumber, sheetType, name, widthPt, heightPt, rotation, countRegion, excludedRegions, layoutPageType, layoutConfidence, scopeApplied,
        scopeRegions: (scopeRegions || []).map(({ kind, bbox, confidence }) => ({ kind, bbox, confidence }))
      })),
      findings: state.findings.map((finding) => ({ ...finding, evidence: dossierEvidence(finding.evidence) })),
      candidates: state.candidates.map((candidate) => ({ ...candidate, evidence: dossierEvidence(candidate.evidence) }))
    });
  }

  async getActiveItemIds(id: string): Promise<string[]> {
    return [...this.requireState(id).activeItemIds];
  }

  async listSheets(id: string): Promise<Sheet[]> {
    return this.requireState(id).sheets.map((sheet) => ({ ...sheet, excludedRegions: [...sheet.excludedRegions] }));
  }

  async renameSheet(id: string, sheetId: string, name: string, actorUserId?: string): Promise<Sheet> {
    const state = this.requireState(id);
    const sheet = state.sheets.find((candidate) => candidate.id === sheetId);
    if (!sheet) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
    const previousName = sheet.name;
    const original = sheet.originalName ?? sheet.name;
    sheet.originalName = original;
    sheet.name = name;
    sheet.renamed = name !== original;
    if (!sheet.renamed) sheet.name = original;
    state.record.updatedAt = now();
    this.appendDossierEvent(state, "analysis_metadata_updated", {
      field: "sheet_name", sheetId, pageNumber: sheet.pageNumber, previousValue: previousName, value: name
    }, actorUserId);
    return { ...sheet, excludedRegions: [...sheet.excludedRegions] };
  }

  async listFindings(id: string, filters?: { sheetId?: string; itemId?: string; reviewStatus?: ReviewStatus }): Promise<Finding[]> {
    return this.requireState(id).findings
      .filter((finding) => !filters?.sheetId || finding.sheetId === filters.sheetId)
      .filter((finding) => !filters?.itemId || finding.itemId === filters.itemId)
      .filter((finding) => !filters?.reviewStatus || finding.reviewStatus === filters.reviewStatus)
      .map((finding) => ({ ...finding, bbox: { ...finding.bbox }, evidence: { ...finding.evidence } }));
  }

  async listCandidates(id: string, filters?: { sheetId?: string; status?: AnalysisCandidate["status"] }): Promise<AnalysisCandidate[]> {
    return this.requireState(id).candidates
      .filter((candidate) => !filters?.sheetId || candidate.sheetId === filters.sheetId)
      .filter((candidate) => !filters?.status || candidate.status === filters.status)
      .map((candidate) => ({
        ...candidate,
        bbox: { ...candidate.bbox },
        contextBbox: candidate.contextBbox ? { ...candidate.contextBbox } : undefined,
        evidence: { ...candidate.evidence },
        alternatives: candidate.alternatives.map((alternative) => ({ ...alternative }))
      }));
  }

  async getFinding(id: string, findingId: string): Promise<Finding | undefined> {
    return this.requireState(id).findings.find((finding) => finding.id === findingId);
  }

  async withReviewTransaction<T>(id: string, operation: (transaction: ReviewTransaction) => Promise<T>): Promise<T> {
    this.requireState(id);
    const previous = this.reviewLocks.get(id) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.reviewLocks.set(id, current);
    await previous;
    let backup: MemoryAnalysis | undefined;
    try {
      const state = this.requireState(id);
      backup = JSON.parse(JSON.stringify(state)) as MemoryAnalysis;
      backup.artifacts = new Map(state.artifacts);
      const transaction: ReviewTransaction = {
        getSnapshot: () => this.getReviewSnapshot(id),
        listSheets: () => this.listSheets(id),
        updateFinding: (findingId, input) => this.updateFinding(id, findingId, input),
        updateCandidate: (candidateId, input) => this.updateCandidate(id, candidateId, input),
        addFinding: (input) => this.addFinding(id, input),
        createSymbolLibraryItem: (input, images) => this.createSymbolLibraryItem(input, images),
        addSymbolToAnalysisCatalog: (itemId) => this.addSymbolToAnalysisCatalog(id, itemId),
        recordHistory: (label, before, after, feedback, actorUserId) => this.recordReviewHistory(id, label, before, after, feedback, actorUserId)
      };
      return await operation(transaction);
    } catch (error) {
      if (backup) this.analyses.set(id, backup);
      throw error;
    } finally {
      release();
      if (this.reviewLocks.get(id) === current) this.reviewLocks.delete(id);
    }
  }

  async updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding> {
    const state = this.requireState(id);
    this.reopenIfApproved(state);
    const finding = state.findings.find((candidate) => candidate.id === findingId);
    if (!finding) throw new PlanvisionError("FINDING_NOT_FOUND", "Ocorrência não encontrada", 404);
    if (input.action === "accept") finding.reviewStatus = "accepted";
    if (input.action === "reject") {
      finding.reviewStatus = "rejected";
      finding.discardReasonCode = input.discardReasonCode;
      finding.discardReasonNote = input.discardReasonNote?.trim() || undefined;
    } else {
      finding.discardReasonCode = undefined;
      finding.discardReasonNote = undefined;
    }
    if (input.action === "move" || input.action === "resize") {
      if (!input.bbox) throw new PlanvisionError("BBOX_REQUIRED", input.action === "resize" ? "Informe a área corrigida da ocorrência" : "Informe a posição corrigida da ocorrência");
      finding.bbox = input.bbox;
      finding.reviewStatus = "corrected";
    }
    if (input.action === "reclassify") {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item correto");
      catalogItemById(this.catalog, input.itemId);
      finding.itemId = input.itemId;
      finding.reviewStatus = "corrected";
    }
    state.record.requiresReview = this.pendingReview(state) > 0 || this.pendingCandidates(state) > 0 || state.warnings.length > 0;
    state.record.updatedAt = now();
    return { ...finding, bbox: { ...finding.bbox }, evidence: { ...finding.evidence } };
  }

  async updateCandidate(id: string, candidateId: string, input: UpdateCandidateInput): Promise<AnalysisCandidate> {
    const state = this.requireState(id);
    this.reopenIfApproved(state);
    const candidate = state.candidates.find((entry) => entry.candidateId === candidateId);
    if (!candidate) throw new PlanvisionError("CANDIDATE_NOT_FOUND", "Candidato visual não encontrado", 404);
    const linkedFinding = state.findings.find((finding) => finding.sheetId === candidate.sheetId && finding.evidence.candidateId === candidate.candidateId);
    if (input.action === "move" || input.action === "resize") {
      if (!input.bbox) throw new PlanvisionError("BBOX_REQUIRED", "Informe a área corrigida do candidato");
      candidate.bbox = { ...input.bbox };
      if (linkedFinding) linkedFinding.bbox = { ...input.bbox };
    } else if (input.action === "separate") {
      candidate.status = "unclassified";
      candidate.selectedItemId = undefined;
      candidate.discardReasonCode = undefined;
      candidate.discardReasonNote = undefined;
      candidate.evidence = { ...candidate.evidence, reviewGroupState: "separated" };
      if (linkedFinding) {
        linkedFinding.reviewStatus = "suggested";
        linkedFinding.confidence = "baixa";
        linkedFinding.discardReasonCode = undefined;
        linkedFinding.discardReasonNote = undefined;
      }
    } else if (input.action === "reject") {
      candidate.status = "rejected";
      candidate.selectedItemId = undefined;
      const { reviewGroupState: _reviewGroupState, ...evidence } = candidate.evidence;
      candidate.evidence = evidence;
      candidate.discardReasonCode = input.discardReasonCode;
      candidate.discardReasonNote = input.discardReasonNote?.trim() || undefined;
      if (linkedFinding) {
        linkedFinding.reviewStatus = "rejected";
        linkedFinding.discardReasonCode = input.discardReasonCode;
        linkedFinding.discardReasonNote = input.discardReasonNote?.trim() || undefined;
      }
    } else {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item que corresponde ao candidato");
      catalogItemById(this.catalog, input.itemId);
      const bbox = input.bbox || candidate.bbox;
      candidate.status = "classified";
      candidate.selectedItemId = input.itemId;
      const { reviewGroupState: _reviewGroupState, ...evidence } = candidate.evidence;
      candidate.evidence = evidence;
      candidate.discardReasonCode = undefined;
      candidate.discardReasonNote = undefined;
      candidate.bbox = { ...bbox };
      candidate.alternatives = [{ itemId: input.itemId, confidence: "alta", reason: "Classificado durante a conferência" }];
      if (linkedFinding) {
        linkedFinding.itemId = input.itemId;
        linkedFinding.bbox = { ...bbox };
        linkedFinding.reviewStatus = "corrected";
        linkedFinding.confidence = "alta";
        linkedFinding.discardReasonCode = undefined;
        linkedFinding.discardReasonNote = undefined;
      } else {
        state.findings.push({
          id: randomUUID(),
          analysisId: id,
          sheetId: candidate.sheetId,
          itemId: input.itemId,
          bbox: { ...bbox },
          source: "manual",
          evidence: { ...candidate.evidence, source: "manual", reason: "Classificado durante a conferência" },
          confidence: "alta",
          reviewStatus: "corrected"
        });
      }
    }
    state.record.requiresReview = this.pendingReview(state) > 0 || this.pendingCandidates(state) > 0 || state.warnings.length > 0;
    state.record.updatedAt = now();
    return {
      ...candidate,
      bbox: { ...candidate.bbox },
      contextBbox: candidate.contextBbox ? { ...candidate.contextBbox } : undefined,
      evidence: { ...candidate.evidence },
      alternatives: candidate.alternatives.map((alternative) => ({ ...alternative }))
    };
  }

  async addFinding(id: string, input: AddFindingInput): Promise<Finding> {
    const state = this.requireState(id);
    this.reopenIfApproved(state);
    if (!state.sheets.some((sheet) => sheet.id === input.sheetId)) {
      throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
    }
    catalogItemById(this.catalog, input.itemId);
    const finding: Finding = {
      id: randomUUID(),
      analysisId: id,
      sheetId: input.sheetId,
      itemId: input.itemId,
      bbox: input.bbox,
      source: "manual",
      evidence: { source: "manual", reason: "Incluído durante a conferência" },
      confidence: "alta",
      reviewStatus: "corrected"
    };
    state.findings.push(finding);
    state.record.requiresReview = state.warnings.length > 0 || this.pendingReview(state) > 0 || this.pendingCandidates(state) > 0;
    state.record.updatedAt = now();
    return { ...finding, bbox: { ...finding.bbox }, evidence: { ...finding.evidence } };
  }

  async getReviewSnapshot(id: string): Promise<ReviewSnapshot> {
    const state = this.requireState(id);
    return cloneSnapshot({
      findings: state.findings,
      candidates: state.candidates,
      status: state.record.status,
      progressStage: state.record.progressStage,
      progressPercent: state.record.progressPercent,
      requiresReview: state.record.requiresReview,
      approvedAt: state.record.approvedAt
    });
  }

  async recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft | ReviewFeedbackDraft[], actorUserId?: string): Promise<void> {
    const state = this.requireState(id);
    if (snapshotSignature(before) === snapshotSignature(after)) return;
    for (const entry of state.history) {
      if (!entry.undone || entry.discarded) continue;
      entry.discarded = true;
      for (const event of state.feedback) {
        if (event.historyId === entry.id) { event.effective = false; event.discarded = true; }
      }
    }
    state.history = state.history.filter((entry) => !entry.discarded);
    const historyId = ++this.historySequence;
    state.history.push({
      id: historyId,
      label,
      actorUserId,
      before: cloneSnapshot(before),
      after: cloneSnapshot(after),
      undone: false,
      discarded: false
    });
    const feedbackItems = feedback ? (Array.isArray(feedback) ? feedback : [feedback]) : [];
    for (const feedbackItem of feedbackItems) {
      for (const event of state.feedback) {
        if (event.targetType === feedbackItem.targetType && event.targetId === feedbackItem.targetId && event.effective) event.effective = false;
      }
      state.feedback.push({
        ...feedbackItem,
        id: randomUUID(),
        analysisId: id,
        actorUserId: actorUserId ?? feedbackItem.actorUserId,
        historyId,
        catalogVersion: state.record.catalogVersion,
        inputSha256: state.record.inputSha256,
        provider: state.record.provider,
        modelChoice: feedbackItem.features.jevChoice,
        modelConfidence: feedbackItem.features.modelConfidence,
        classSupport: feedbackItem.features.confidenceScore,
        effective: true,
        discarded: false,
        createdAt: now()
      });
    }
    this.appendDossierEvent(state, "human_review_action", {
      historyId,
      label,
      before: dossierSnapshot(before),
      after: dossierSnapshot(after),
      feedback: feedbackItems.length ? JSON.parse(JSON.stringify(feedbackItems)) : null
    }, actorUserId, feedbackItems[0]?.targetType, feedbackItems[0]?.targetId);
    if (state.history.length > 100) state.history.splice(0, state.history.length - 100);
  }

  async listAnalysisDossierEvents(id: string): Promise<AnalysisDossierEvent[]> {
    return this.requireState(id).dossierEvents.map((event) => JSON.parse(JSON.stringify(event)) as AnalysisDossierEvent);
  }

  async recordAnalysisExecutionStarted(id: string, provenance: AnalysisProvenance, executionAttempt?: number): Promise<void> {
    const state = this.requireState(id);
    const attempt = executionAttempt ?? state.record.executionAttempt ?? 0;
    if ((state.record.executionAttempt || 0) !== attempt) {
      throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
    }
    this.appendDossierEvent(state, "analysis_execution_started", {
      executionAttempt: attempt,
      provenance: JSON.parse(JSON.stringify(provenance)) as AnalysisProvenance
    });
  }

  async recordAnalysisDossierReflection(
    id: string,
    reflection: AnalysisDossierReflection,
    provider: string,
    model: string,
    basedOnSequenceNumber: number,
    expectedLatestSequenceNumber: number,
    actorUserId?: string
  ): Promise<AnalysisDossierEvent> {
    const state = this.requireState(id);
    const latestSequenceNumber = state.dossierEvents[state.dossierEvents.length - 1]?.sequenceNumber || 0;
    if (latestSequenceNumber !== expectedLatestSequenceNumber) {
      throw new PlanvisionError("DOSSIER_REFLECTION_STALE", "A análise mudou enquanto a reflexão era gerada. Gere novamente para usar a conferência mais recente.", 409);
    }
    this.appendDossierEvent(state, "ai_reflection_generated", {
      provider,
      model,
      generatedAt: now(),
      basedOnSequenceNumber,
      reflection
    }, actorUserId);
    return JSON.parse(JSON.stringify(state.dossierEvents[state.dossierEvents.length - 1])) as AnalysisDossierEvent;
  }

  async listReviewFeedback(filters: ReviewFeedbackFilter = {}): Promise<{ events: ReviewFeedbackEvent[]; total: number }> {
    let events = [...this.analyses.values()].flatMap((state) => state.feedback);
    if (filters.analysisId) events = events.filter((event) => event.analysisId === filters.analysisId);
    if (filters.effectiveOnly) events = events.filter((event) => event.effective && !event.discarded);
    events.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const total = events.length;
    const offset = Math.max(0, filters.offset || 0);
    const limit = Math.min(500, Math.max(1, filters.limit || 100));
    return { events: JSON.parse(JSON.stringify(events.slice(offset, offset + limit))) as ReviewFeedbackEvent[], total };
  }

  async listHumanReviewedOccurrenceExamples(query: HumanReviewedOccurrenceExampleQuery): Promise<HumanReviewedOccurrenceExample[]> {
    const itemIds = new Set(query.itemIds);
    if (!itemIds.size) return [];
    const limitPerItem = Math.min(3, Math.max(1, query.limitPerItem || 2));
    const events = [...this.analyses.values()].flatMap((state) => state.feedback)
      .filter((event) => event.analysisId !== query.excludeAnalysisId && event.confirmedItemId && itemIds.has(event.confirmedItemId))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const examplesByItem = new Map<string, HumanReviewedOccurrenceExample[]>();
    for (const event of events) {
      const example = toHumanReviewedOccurrenceExample(event);
      if (!example) continue;
      const rows = examplesByItem.get(example.itemId) || [];
      if (rows.length >= limitPerItem) continue;
      rows.push(example);
      examplesByItem.set(example.itemId, rows);
    }
    return [...examplesByItem.values()].flat();
  }

  async listHumanReviewedRejectionExamples(query: HumanReviewedRejectionExampleQuery): Promise<HumanReviewedRejectionExample[]> {
    const limitPerReason = Math.min(3, Math.max(1, query.limitPerReason || 2));
    const events = [...this.analyses.values()].flatMap((state) => state.feedback)
      .filter((event) => event.analysisId !== query.excludeAnalysisId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const counts = new Map<string, number>();
    const examples: HumanReviewedRejectionExample[] = [];
    for (const event of events) {
      const example = toHumanReviewedRejectionExample(event);
      if (!example) continue;
      const count = counts.get(example.reason) || 0;
      if (count >= limitPerReason) continue;
      counts.set(example.reason, count + 1);
      examples.push(example);
    }
    return examples;
  }

  async getReviewHistory(id: string): Promise<ReviewHistoryState> {
    const state = this.requireState(id);
    const undo = [...state.history].reverse().find((entry) => !entry.undone);
    const redo = state.history.find((entry) => entry.undone && !entry.discarded);
    return {
      canUndo: Boolean(undo),
      canRedo: Boolean(redo),
      undoLabel: undo?.label,
      redoLabel: redo?.label
    };
  }

  async undoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState> {
    return this.withReviewTransaction(id, () => this.applyReviewHistory(id, "undo", actorUserId));
  }

  async redoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState> {
    return this.withReviewTransaction(id, () => this.applyReviewHistory(id, "redo", actorUserId));
  }

  private async applyReviewHistory(id: string, direction: "undo" | "redo", actorUserId?: string): Promise<ReviewHistoryState> {
    const state = this.requireState(id);
    const entry = direction === "undo"
      ? [...state.history].reverse().find((candidate) => !candidate.undone && !candidate.discarded)
      : state.history.find((candidate) => candidate.undone && !candidate.discarded);
    if (!entry) throw new PlanvisionError("HISTORY_EMPTY", direction === "undo" ? "Não há ação para desfazer" : "Não há ação para refazer", 409);
    const before = await this.getReviewSnapshot(id);
    this.restoreReviewSnapshot(state, direction === "undo" ? entry.before : entry.after);
    entry.undone = direction === "undo";
    this.refreshFeedback(state, entry.id);
    this.appendDossierEvent(state, "human_review_action", {
      label: `${direction === "undo" ? "Desfazer" : "Refazer"}: ${entry.label}`,
      historyId: entry.id,
      before: dossierSnapshot(before),
      after: dossierSnapshot(await this.getReviewSnapshot(id))
    }, actorUserId);
    return this.getReviewHistory(id);
  }

  async approveAnalysis(id: string, actorUserId?: string): Promise<AnalysisRecord> {
    const state = this.requireState(id);
    if (state.record.status !== "ready_for_review") {
      throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
    }
    if (this.pendingReview(state) > 0) {
      throw new PlanvisionError("REVIEW_REQUIRED", "Ainda há ocorrências que precisam de conferência");
    }
    if (this.pendingCandidates(state) > 0) {
      throw new PlanvisionError("CANDIDATE_REVIEW_REQUIRED", "Ainda há candidatos visuais sem classificação ou com conflito", 409, {
        pendingCandidateIds: state.candidates.filter((candidate) => candidate.status === "unclassified" || candidate.status === "ambiguous").map((candidate) => candidate.candidateId)
      });
    }
    for (const finding of state.findings) {
      if (finding.reviewStatus === "suggested") finding.reviewStatus = "accepted";
    }
    state.record.status = "approved";
    state.record.progressStage = "Análise aprovada";
    state.record.requiresReview = false;
    state.record.approvedAt = now();
    state.record.updatedAt = now();
    this.appendDossierEvent(state, "analysis_approved", {
      approvedAt: state.record.approvedAt,
      totalFindings: state.findings.length,
      acceptedFindings: state.findings.filter((finding) => finding.reviewStatus === "accepted" || finding.reviewStatus === "corrected").length,
      rejectedFindings: state.findings.filter((finding) => finding.reviewStatus === "rejected").length,
      candidateCount: state.candidates.length
    }, actorUserId);
    return this.require(id);
  }

  async replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[], metadata: { durationMs?: number } = {}): Promise<void> {
    const state = this.requireState(id);
    for (const artifact of artifacts) state.artifacts.set(artifact.kind, { path: artifact.path, sha256: artifact.sha256 });
    this.appendDossierEvent(state, "reports_generated", {
      generatedAt: now(),
      statusAtGeneration: state.record.status,
      durationMs: metadata.durationMs,
      artifacts: artifacts.map(({ kind, sha256 }) => ({ kind, sha256 }))
    });
  }

  async getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined> {
    return this.requireState(id).artifacts.get(kind);
  }

  private require(id: string): AnalysisRecord {
    const state = this.requireState(id);
    return {
      ...state.record,
      activeItemIds: [...state.activeItemIds],
      summary: this.summary(state)
    };
  }

  private requireState(id: string): MemoryAnalysis {
    const state = this.analyses.get(id);
    if (!state) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    return state;
  }

  private appendDossierEvent(
    state: MemoryAnalysis,
    eventType: AnalysisDossierEventType,
    payload: Record<string, unknown>,
    actorUserId?: string,
    targetType?: AnalysisDossierEvent["targetType"],
    targetId?: string
  ): void {
    state.dossierEvents.push({
      id: ++this.dossierSequence,
      analysisId: state.record.id,
      sequenceNumber: state.dossierEvents.length + 1,
      eventType,
      actorUserId,
      targetType,
      targetId,
      payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
      createdAt: now()
    });
  }

  private pendingReview(state: MemoryAnalysis): number {
    return state.findings.filter((finding) => finding.reviewStatus === "suggested" && finding.confidence !== "alta").length;
  }

  private pendingCandidates(state: MemoryAnalysis): number {
    return state.candidates.filter((candidate) => candidate.status === "unclassified" || candidate.status === "ambiguous").length;
  }

  private reopenIfApproved(state: MemoryAnalysis): void {
    if (state.record.status !== "approved") return;
    state.record.status = "ready_for_review";
    state.record.progressStage = "Pronto para conferência";
    state.record.requiresReview = true;
    state.record.approvedAt = undefined;
  }

  private restoreReviewSnapshot(state: MemoryAnalysis, snapshot: ReviewSnapshot): void {
    const restored = cloneSnapshot(snapshot);
    state.findings = restored.findings;
    state.candidates = restored.candidates;
    state.record.status = restored.status;
    state.record.progressStage = restored.progressStage;
    state.record.progressPercent = restored.progressPercent;
    state.record.requiresReview = restored.requiresReview;
    state.record.approvedAt = restored.approvedAt;
    state.record.updatedAt = now();
  }

  private refreshFeedback(state: MemoryAnalysis, historyId: number): void {
    const current = state.feedback.find((event) => event.historyId === historyId);
    if (!current) return;
    const matching = state.feedback.filter((event) => event.targetType === current.targetType && event.targetId === current.targetId);
    for (const event of matching) event.effective = false;
    const selected = matching
      .filter((event) => {
        if (event.discarded) return false;
        const historyEntry = state.history.find((entry) => entry.id === event.historyId);
        return !historyEntry || !historyEntry.undone;
      })
      .sort((left, right) => (right.historyId || 0) - (left.historyId || 0))[0];
    if (selected) selected.effective = true;
  }

  private summary(state: MemoryAnalysis): AnalysisSummary {
    const current = state.findings.filter((finding) => finding.reviewStatus !== "rejected");
    const unclassifiedCandidates = state.candidates.filter((candidate) => candidate.status === "unclassified").length;
    const ambiguousCandidates = state.candidates.filter((candidate) => candidate.status === "ambiguous").length;
    return {
      totalFindings: current.length,
      acceptedFindings: current.filter((finding) => finding.reviewStatus === "accepted" || finding.reviewStatus === "corrected").length,
      pendingReview: this.pendingReview(state),
      activeItems: state.activeItemIds.length,
      countedSheets: state.sheets.filter((sheet) => sheet.sheetType === "plan").length,
      unclassifiedCandidates,
      ambiguousCandidates,
      warnings: currentReviewWarnings(state.warnings, unclassifiedCandidates, ambiguousCandidates)
    };
  }
}
