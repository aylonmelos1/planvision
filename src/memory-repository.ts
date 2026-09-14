import { randomUUID } from "node:crypto";
import { catalogItemById } from "./catalog";
import { PlanvisionError } from "./errors";
import {
  AddFindingInput,
  AnalysisRecord,
  AnalysisRepository,
  AnalysisSummary,
  Catalog,
  CreateAnalysisInput,
  Finding,
  PipelineOutput,
  ProgressUpdate,
  ReviewStatus,
  Sheet,
  UpdateFindingInput
} from "./types";

type MemoryAnalysis = {
  record: Omit<AnalysisRecord, "summary" | "activeItemIds">;
  activeItemIds: string[];
  warnings: string[];
  sheets: Sheet[];
  findings: Finding[];
  artifacts: Map<"csv" | "md", { path: string; sha256: string }>;
};

const now = (): string => new Date().toISOString();

export class MemoryRepository implements AnalysisRepository {
  private readonly analyses = new Map<string, MemoryAnalysis>();
  private readonly catalog: Catalog;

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
    state.record.progressPercent = 100;
    state.record.errorCode = code;
    state.record.errorMessage = message;
    state.record.updatedAt = now();
  }

  async savePipelineOutput(id: string, output: PipelineOutput): Promise<void> {
    const state = this.requireState(id);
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
      return [{
        ...rest,
        id: randomUUID(),
        analysisId: id,
        sheetId,
        reviewStatus: "suggested"
      }];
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
    state.record.requiresReview = state.warnings.length > 0 || this.pendingReview(state) > 0;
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
    if (input.action === "move") {
      if (!input.bbox) throw new PlanvisionError("BBOX_REQUIRED", "Informe a posição corrigida da ocorrência");
      finding.bbox = input.bbox;
      finding.reviewStatus = "corrected";
    }
    if (input.action === "reclassify") {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item correto");
      catalogItemById(this.catalog, input.itemId);
      finding.itemId = input.itemId;
      finding.reviewStatus = "corrected";
    }
    state.record.requiresReview = this.pendingReview(state) > 0 || state.warnings.length > 0;
    state.record.updatedAt = now();
    return { ...finding, bbox: { ...finding.bbox }, evidence: { ...finding.evidence } };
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
    state.record.requiresReview = state.warnings.length > 0;
    state.record.updatedAt = now();
    return { ...finding, bbox: { ...finding.bbox }, evidence: { ...finding.evidence } };
  }

  async approveAnalysis(id: string): Promise<AnalysisRecord> {
    const state = this.requireState(id);
    if (state.record.status !== "ready_for_review") {
      throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
    }
    if (state.activeItemIds.length === 0) {
      throw new PlanvisionError("SCOPE_UNCERTAIN", "A legenda da planta não foi associada ao catálogo. Revise antes de aprovar");
    }
    if (this.pendingReview(state) > 0) {
      throw new PlanvisionError("REVIEW_REQUIRED", "Ainda há ocorrências que precisam de conferência");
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

  private reopenIfApproved(state: MemoryAnalysis): void {
    if (state.record.status !== "approved") return;
    state.record.status = "ready_for_review";
    state.record.progressStage = "Pronto para conferência";
    state.record.requiresReview = true;
    state.record.approvedAt = undefined;
  }

  private summary(state: MemoryAnalysis): AnalysisSummary {
    const current = state.findings.filter((finding) => finding.reviewStatus !== "rejected");
    return {
      totalFindings: current.length,
      acceptedFindings: current.filter((finding) => finding.reviewStatus === "accepted" || finding.reviewStatus === "corrected").length,
      pendingReview: this.pendingReview(state),
      activeItems: state.activeItemIds.length,
      countedSheets: state.sheets.filter((sheet) => sheet.sheetType === "plan").length,
      warnings: [...state.warnings]
    };
  }
}
