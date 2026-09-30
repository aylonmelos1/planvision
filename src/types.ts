export type AnalysisStatus =
  | "queued"
  | "inspecting"
  | "detecting"
  | "validating"
  | "ready_for_review"
  | "approved"
  | "failed";

export type SheetType = "plan" | "detail" | "legend" | "schedule" | "unknown";
export type Confidence = "alta" | "media" | "baixa";
export type ReviewStatus = "suggested" | "accepted" | "corrected" | "rejected";
export type DetectionSource = "vector" | "ocr" | "cv" | "muse" | "jev" | "manual";
export type MeasurementType = "point" | "line_area";
export type CandidateStatus = "classified" | "ambiguous" | "unclassified" | "rejected";

export type BBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "normalized";
};

export type SpatialTextRelation = {
  text: string;
  position: "above" | "below" | "left" | "right";
  source: "vector" | "ocr";
};

export type Evidence = {
  text?: string;
  source?: DetectionSource;
  reason?: string;
  previewPath?: string;
  tileId?: string;
  candidateId?: string;
  candidateKind?: "point" | "line_area" | "unknown";
  candidateFamily?: "E" | "HID" | "S";
  anchorText?: string;
  nearbyCodeTexts?: string[];
  shapeDescription?: string;
  spatialTextRelations?: SpatialTextRelation[];
  expandedShapeDescription?: string;
  retrySpatialTextRelations?: SpatialTextRelation[];
  jevAttempts?: Array<{
    attempt: 1 | 2;
    choice: string;
    suggestedItemId?: string;
    modelConfidence: number;
    probability: number;
    choiceProbability: number;
    score: number;
    autoAccepted: boolean;
  }>;
  jevSelectedAttempt?: 1 | 2;
  rawScore?: number;
  modelConfidence?: number;
  /** Operational confidence score from 0 to 1; display as a score out of ten. */
  confidenceScore?: number;
  autoApproved?: boolean;
  visualSimilarity?: number;
  colorSignal?: "red" | "green" | "red+green";
  redRatio?: number;
  greenRatio?: number;
  cropScale?: number;
  detailScale?: number;
  visualEmbeddingMethod?: string;
  visualScoreType?: string;
  visualMatches?: VisualMatch[];
  visualMatchMargin?: number;
};

export type VisualMatch = {
  itemId: string;
  similarity: number;
  legendText?: string;
};

export type CatalogItem = {
  id: string;
  name: string;
  category: string;
  unit: string;
  measurementType: MeasurementType;
  aliases: string[];
  referencePage?: number;
  /** Plain-language visual description transcribed from the IT4 symbol row. */
  visualDescription?: string;
};

export type Catalog = {
  version: string;
  source: string;
  items: CatalogItem[];
};

export type VisionTile = {
  id: string;
  path: string;
  x: number;
  y: number;
  width: number;
  height: number;
  referencePages?: number[];
  /** Caixa calculada pelo detector local; o Muse não pode alterá-la. */
  candidateBbox?: BBox;
  candidateKind?: "point" | "line_area" | "unknown";
  candidateFamily?: "E" | "HID" | "S";
  anchorText?: string;
  nearbyCodeTexts?: string[];
  shapeDescription?: string;
  spatialTextRelations?: SpatialTextRelation[];
  expandedShapeDescription?: string;
  retrySpatialTextRelations?: SpatialTextRelation[];
  colorSignal?: "red" | "green" | "red+green";
  redRatio?: number;
  greenRatio?: number;
  cropScale?: number;
  detailPath?: string;
  detailScale?: number;
  /** Local vector similarity against matched rows in the plan's own legend. */
  visualEmbeddingMethod?: string;
  /** Cosine similarity is a ranking signal, not calibrated confidence. */
  visualScoreType?: string;
  visualMatches?: VisualMatch[];
  visualMatchMargin?: number;
};

export type ProjectLegendReference = {
  itemId: string;
  path: string;
  labelText?: string;
};

export type Sheet = {
  id: string;
  pageNumber: number;
  widthPt: number;
  heightPt: number;
  rotation: number;
  sheetType: SheetType;
  name: string;
  text: string;
  previewPath?: string;
  ocrUsed?: boolean;
  countRegion?: BBox;
  excludedRegions: BBox[];
};

export type Finding = {
  id: string;
  analysisId: string;
  sheetId: string;
  itemId: string;
  bbox: BBox;
  source: DetectionSource;
  evidence: Evidence;
  confidence: Confidence;
  reviewStatus: ReviewStatus;
};

export type CandidateAlternative = {
  itemId: string;
  confidence: Confidence;
  reason?: string;
};

/**
 * Um candidato representa uma ocorrência física possível antes da
 * classificação. Ele existe mesmo quando o modelo não consegue dizer qual
 * item IT4 é, porque perder esse caso impede a revisão e mascara falsos
 * negativos.
 */
export type AnalysisCandidate = {
  id: string;
  analysisId: string;
  sheetId: string;
  candidateId: string;
  bbox: BBox;
  contextBbox?: BBox;
  status: CandidateStatus;
  evidence: Evidence;
  alternatives: CandidateAlternative[];
  selectedItemId?: string;
};

export type AnalysisSummary = {
  totalFindings: number;
  acceptedFindings: number;
  pendingReview: number;
  activeItems: number;
  countedSheets: number;
  unclassifiedCandidates: number;
  ambiguousCandidates: number;
  warnings: string[];
};

export type AnalysisRecord = {
  id: string;
  name: string;
  originalFilename: string;
  inputSha256: string;
  status: AnalysisStatus;
  progressStage: string;
  progressPercent: number;
  requiresReview: boolean;
  errorCode?: string;
  errorMessage?: string;
  catalogVersion: string;
  provider?: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  activeItemIds: string[];
  summary: AnalysisSummary;
};

export type CreateAnalysisInput = {
  id: string;
  name: string;
  originalFilename: string;
  inputSha256: string;
  catalogVersion: string;
};

export type UpdateFindingInput = {
  action: "accept" | "reject" | "move" | "resize" | "reclassify";
  itemId?: string;
  bbox?: BBox;
};

export type UpdateCandidateInput = {
  action: "classify" | "reject";
  itemId?: string;
};

export type AddFindingInput = {
  sheetId: string;
  itemId: string;
  bbox: BBox;
};

/** Estado completo da conferência necessário para desfazer uma alteração. */
export type ReviewSnapshot = {
  findings: Finding[];
  candidates: AnalysisCandidate[];
  status: AnalysisStatus;
  progressStage: string;
  progressPercent: number;
  requiresReview: boolean;
  approvedAt?: string;
};

export type ReviewHistoryState = {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
};

export type PipelinePage = {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
  rotation: number;
  sheetType: Sheet["sheetType"];
  name: string;
  text: string;
  previewPath?: string;
  /** Recortes internos de alta resolução; nunca devem ser enviados pela API. */
  visionTiles?: VisionTile[];
  /** Legenda visual da própria planta; uso interno do motor multimodal. */
  projectLegendPath?: string;
  /** Linhas individuais da legenda, para reduzir ambiguidades entre símbolos. */
  projectLegendItems?: ProjectLegendReference[];
  countRegion?: BBox;
  excludedRegions: BBox[];
};

export type PipelineOutput = {
  pages: PipelinePage[];
  findings: Array<Omit<Finding, "id" | "analysisId" | "sheetId" | "reviewStatus"> & { pageNumber: number }>;
  candidates?: Array<{
    pageNumber: number;
    candidateId: string;
    bbox: BBox;
    contextBbox?: BBox;
    status: CandidateStatus;
    evidence: Evidence;
    alternatives: CandidateAlternative[];
    selectedItemId?: string;
  }>;
  activeItemIds: string[];
  warnings: string[];
  provider: string;
};

export type ProgressUpdate = {
  status: AnalysisStatus;
  stage: string;
  percent: number;
  requiresReview?: boolean;
};

export interface AnalysisRepository {
  createAnalysis(input: CreateAnalysisInput): Promise<AnalysisRecord>;
  getAnalysis(id: string): Promise<AnalysisRecord | undefined>;
  updateProgress(id: string, update: ProgressUpdate): Promise<void>;
  failAnalysis(id: string, code: string, message: string): Promise<void>;
  savePipelineOutput(id: string, output: PipelineOutput): Promise<void>;
  getActiveItemIds(id: string): Promise<string[]>;
  listSheets(id: string): Promise<Sheet[]>;
  listFindings(id: string, filters?: { sheetId?: string; itemId?: string; reviewStatus?: ReviewStatus }): Promise<Finding[]>;
  listCandidates(id: string, filters?: { sheetId?: string; status?: CandidateStatus }): Promise<AnalysisCandidate[]>;
  getFinding(id: string, findingId: string): Promise<Finding | undefined>;
  updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding>;
  updateCandidate(id: string, candidateId: string, input: UpdateCandidateInput): Promise<AnalysisCandidate>;
  addFinding(id: string, input: AddFindingInput): Promise<Finding>;
  getReviewSnapshot(id: string): Promise<ReviewSnapshot>;
  recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot): Promise<void>;
  getReviewHistory(id: string): Promise<ReviewHistoryState>;
  undoReviewHistory(id: string): Promise<ReviewHistoryState>;
  redoReviewHistory(id: string): Promise<ReviewHistoryState>;
  approveAnalysis(id: string): Promise<AnalysisRecord>;
  replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[]): Promise<void>;
  getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined>;
}
