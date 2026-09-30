import { randomUUID } from "node:crypto";
import { catalogItemById } from "./catalog";
import { qualifiesForAutomaticApproval } from "./confidence";
import { PlanvisionError } from "./errors";
import { currentReviewWarnings } from "./review-warnings";
import {
  AddFindingInput,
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
  ReviewSnapshot,
  ReviewStatus,
  Sheet,
  UpdateCandidateInput,
  UpdateFindingInput
} from "./types";

type MemoryAnalysis = {
  record: Omit<AnalysisRecord, "summary" | "activeItemIds">;
  activeItemIds: string[];
  warnings: string[];
  sheets: Sheet[];
  findings: Finding[];
  candidates: AnalysisCandidate[];
  history: MemoryHistoryEntry[];
  artifacts: Map<"csv" | "md", { path: string; sha256: string }>;
};

type MemoryHistoryEntry = {
  id: number;
  label: string;
  before: ReviewSnapshot;
  after: ReviewSnapshot;
  undone: boolean;
};

const now = (): string => new Date().toISOString();

function cloneSnapshot(snapshot: ReviewSnapshot): ReviewSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as ReviewSnapshot;
}

function snapshotSignature(snapshot: ReviewSnapshot): string {
  return JSON.stringify(snapshot);
}

export class MemoryRepository implements AnalysisRepository {
  private readonly analyses = new Map<string, MemoryAnalysis>();
  private readonly catalog: Catalog;
  private historySequence = 0;

  public constructor(catalog: Catalog) {
    this.catalog = catalog;
  }

  async createAnalysis(input: CreateAnalysisInput): Promise<AnalysisRecord> {
    if (this.analyses.has(input.id)) throw new PlanvisionError("ANALYSIS_EXISTS", "Esta análise já existe", 409);
    const timestamp = now();
    this.analyses.set(input.id, {
      record: {
        id: input.id,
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
      artifacts: new Map()
    });
    return this.require(input.id);
  }

  async getAnalysis(id: string): Promise<AnalysisRecord | undefined> {
    if (!this.analyses.has(id)) return undefined;
    return this.require(id);
  }

  async updateProgress(id: string, update: ProgressUpdate): Promise<void> {
    const state = this.requireState(id);
    state.record.status = update.status;
    state.record.progressStage = update.stage;
    state.record.progressPercent = update.percent;
    if (update.requiresReview !== undefined) state.record.requiresReview = update.requiresReview;
    state.record.updatedAt = now();
  }

  async failAnalysis(id: string, code: string, message: string): Promise<void> {
    const state = this.requireState(id);
    state.record.status = "failed";
    state.record.progressStage = "A análise não foi concluída";
    // Falha não é conclusão: preserve o último percentual observado para o
    // front mostrar onde o worker parou, sem uma barra enganosa em 100%.
    state.record.progressPercent = Math.min(99, state.record.progressPercent);
    state.record.errorCode = code;
    state.record.errorMessage = message;
    state.record.updatedAt = now();
  }

  async savePipelineOutput(id: string, output: PipelineOutput): Promise<void> {
    const state = this.requireState(id);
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
  }

  async getActiveItemIds(id: string): Promise<string[]> {
    return [...this.requireState(id).activeItemIds];
  }

  async listSheets(id: string): Promise<Sheet[]> {
    return this.requireState(id).sheets.map((sheet) => ({ ...sheet, excludedRegions: [...sheet.excludedRegions] }));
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

  async updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding> {
    const state = this.requireState(id);
    this.reopenIfApproved(state);
    const finding = state.findings.find((candidate) => candidate.id === findingId);
    if (!finding) throw new PlanvisionError("FINDING_NOT_FOUND", "Ocorrência não encontrada", 404);
    if (input.action === "accept") finding.reviewStatus = "accepted";
    if (input.action === "reject") finding.reviewStatus = "rejected";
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
    if (input.action === "reject") {
      candidate.status = "rejected";
      candidate.selectedItemId = undefined;
      if (linkedFinding) linkedFinding.reviewStatus = "rejected";
    } else {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item que corresponde ao candidato");
      catalogItemById(this.catalog, input.itemId);
      candidate.status = "classified";
      candidate.selectedItemId = input.itemId;
      candidate.alternatives = [{ itemId: input.itemId, confidence: "alta", reason: "Classificado durante a conferência" }];
      if (linkedFinding) {
        linkedFinding.itemId = input.itemId;
        linkedFinding.reviewStatus = "corrected";
        linkedFinding.confidence = "alta";
      } else {
        state.findings.push({
          id: randomUUID(),
          analysisId: id,
          sheetId: candidate.sheetId,
          itemId: input.itemId,
          bbox: { ...candidate.bbox },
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

  async recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot): Promise<void> {
    const state = this.requireState(id);
    if (snapshotSignature(before) === snapshotSignature(after)) return;
    state.history = state.history.filter((entry) => !entry.undone);
    state.history.push({
      id: ++this.historySequence,
      label,
      before: cloneSnapshot(before),
      after: cloneSnapshot(after),
      undone: false
    });
    if (state.history.length > 100) state.history.splice(0, state.history.length - 100);
  }

  async getReviewHistory(id: string): Promise<ReviewHistoryState> {
    const state = this.requireState(id);
    const undo = [...state.history].reverse().find((entry) => !entry.undone);
    const redo = state.history.find((entry) => entry.undone);
    return {
      canUndo: Boolean(undo),
      canRedo: Boolean(redo),
      undoLabel: undo?.label,
      redoLabel: redo?.label
    };
  }

  async undoReviewHistory(id: string): Promise<ReviewHistoryState> {
    const state = this.requireState(id);
    const entry = [...state.history].reverse().find((candidate) => !candidate.undone);
    if (!entry) throw new PlanvisionError("HISTORY_EMPTY", "Não há ação para desfazer", 409);
    this.restoreReviewSnapshot(state, entry.before);
    entry.undone = true;
    return this.getReviewHistory(id);
  }

  async redoReviewHistory(id: string): Promise<ReviewHistoryState> {
    const state = this.requireState(id);
    const entry = state.history.find((candidate) => candidate.undone);
    if (!entry) throw new PlanvisionError("HISTORY_EMPTY", "Não há ação para refazer", 409);
    this.restoreReviewSnapshot(state, entry.after);
    entry.undone = false;
    return this.getReviewHistory(id);
  }

  async approveAnalysis(id: string): Promise<AnalysisRecord> {
    const state = this.requireState(id);
    if (state.record.status !== "ready_for_review") {
      throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
    }
    const hasConfirmedItems = state.activeItemIds.length > 0 || state.findings.some((finding) => finding.reviewStatus !== "rejected");
    if (!hasConfirmedItems) {
      throw new PlanvisionError("SCOPE_UNCERTAIN", "A legenda da planta não foi associada ao catálogo. Revise antes de aprovar");
    }
    if (this.pendingReview(state) > 0) {
      throw new PlanvisionError("REVIEW_REQUIRED", "Ainda há ocorrências que precisam de conferência");
    }
    if (this.pendingCandidates(state) > 0) {
      throw new PlanvisionError("CANDIDATE_REVIEW_REQUIRED", "Ainda há candidatos visuais sem classificação ou com conflito");
    }
    for (const finding of state.findings) {
      if (finding.reviewStatus === "suggested") finding.reviewStatus = "accepted";
    }
    state.record.status = "approved";
    state.record.progressStage = "Análise aprovada";
    state.record.requiresReview = false;
    state.record.approvedAt = now();
    state.record.updatedAt = now();
    return this.require(id);
  }

  async replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[]): Promise<void> {
    const state = this.requireState(id);
    for (const artifact of artifacts) state.artifacts.set(artifact.kind, { path: artifact.path, sha256: artifact.sha256 });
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
