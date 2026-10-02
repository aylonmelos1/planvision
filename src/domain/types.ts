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
export type ReviewFeedbackAction = "accept" | "reject" | "move" | "resize" | "reclassify" | "classify_candidate" | "reject_candidate" | "add";
export type ReviewFeedbackTarget = "finding" | "candidate";
export type ReviewFeedbackLabel = "class_confirmed" | "class_corrected" | "false_positive" | "localization_corrected" | "manual_positive";
export type DetectionSource = "vector" | "ocr" | "cv" | "muse" | "jev" | "manual";
export type CandidateDetectionMethod = "project_code" | "safety_color" | "pdf_vector_geometry";
export type MeasurementType = "point" | "line_area";
export type CandidateStatus = "classified" | "ambiguous" | "unclassified" | "rejected";

export type BBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "normalized";
};

export type PageRegionKind = "building_plan" | "legend" | "technical_detail" | "notes" | "title_block" | "schedule" | "other";

export type PageRegion = {
  kind: PageRegionKind;
  bbox: BBox;
  confidence: number;
  reason?: string;
};

export type LayoutPageType = "plan" | "informational" | "mixed" | "unknown";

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
  detectionMethod?: CandidateDetectionMethod;
  candidateFamily?: "E" | "HID" | "S";
  anchorText?: string;
  nearbyCodeTexts?: string[];
  shapeDescription?: string;
  visualProfile?: VisualDescriptionProfile;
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
  /** Choice returned by Jev, including `manual_review`; not a class label. */
  jevChoice?: string;
  rawScore?: number;
  /** For `manual_review`, this is confidence in abstaining, not a class. */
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

/**
 * Layered, neutral visual profile shared by Muse drafts, the symbol library,
 * and Jev's textual comparison. Empty fields mean "not observed", not "absent".
 */
export type VisualDescriptionProfile = {
  schemaVersion: "planvision.visual-description.v1";
  source?: "muse_generated" | "curated_text" | "human_reviewed";
  globalForm: {
    silhouette: string;
    composition: string[];
  };
  appearance: {
    colors: string[];
    fillAndTexture: string[];
    lineStyle: string;
  };
  specificFeatures: string[];
  notObserved: string[];
  /** Confidence in seeing each layer, never confidence in the item class. */
  observationConfidence?: {
    globalForm?: number;
    appearance?: number;
    specificFeatures?: number;
  };
};

export type SymbolReferenceImage = {
  id: string;
  filename: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  caption?: string;
  sha256?: string;
  /** Present only inside a worker request; never returned by the public API. */
  dataBase64?: string;
};

export type CatalogItem = {
  id: string;
  name: string;
  /** Curator-authored meaning; sent as text to Jev. */
  description?: string;
  category: string;
  unit: string;
  measurementType: MeasurementType;
  aliases: string[];
  referencePage?: number;
  origin?: "it4" | "custom";
  itemVersion?: number;
  referenceImageIds?: string[];
  referenceImages?: SymbolReferenceImage[];
  /** Plain-language visual description transcribed from the IT4 symbol row. */
  visualDescription?: string;
  visualProfile?: VisualDescriptionProfile;
};

export type SymbolLibraryRecord = CatalogItem & {
  origin: "it4" | "custom";
  itemVersion: number;
  provenance: "it4_seed_original" | "it4_seed_edited" | "custom_original" | "custom_edited";
  active: boolean;
  createdAt: string;
  updatedAt: string;
  referenceImages: SymbolReferenceImage[];
};

export type SymbolLibraryVersion = {
  itemId: string;
  version: number;
  name: string;
  description: string;
  visualDescription?: string;
  visualProfile?: VisualDescriptionProfile;
  category: string;
  unit: string;
  measurementType: MeasurementType;
  aliases: string[];
  referencePage?: number;
  referenceImageIds: string[];
  changeNote: string;
  createdAt: string;
};

export type SymbolImageUpload = {
  filename: string;
  mediaType: SymbolReferenceImage["mediaType"];
  bytes: Uint8Array;
  caption?: string;
};

export type SymbolLibraryInput = {
  name: string;
  description: string;
  visualDescription?: string;
  visualProfile?: VisualDescriptionProfile;
  category: string;
  unit: string;
  measurementType: MeasurementType;
  aliases: string[];
  changeNote: string;
  removeImageIds?: string[];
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
  detectionMethod?: CandidateDetectionMethod;
  candidateFamily?: "E" | "HID" | "S";
  anchorText?: string;
  nearbyCodeTexts?: string[];
  shapeDescription?: string;
  /** Optional Muse description of this candidate, separate from its class. */
  visualProfile?: VisualDescriptionProfile;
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
  bbox?: BBox;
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

/**
 * Minimal, image-free evidence retained with a human review label. Paths and
 * page contents are deliberately excluded so this can become a safe training
 * example without retaining the source drawing.
 */
export type ReviewFeedbackFeatures = Pick<Evidence,
  | "source" | "candidateKind" | "detectionMethod" | "candidateFamily" | "anchorText" | "nearbyCodeTexts"
  | "shapeDescription" | "visualProfile" | "expandedShapeDescription" | "spatialTextRelations" | "retrySpatialTextRelations"
  | "colorSignal" | "redRatio" | "greenRatio" | "visualEmbeddingMethod" | "visualScoreType"
  | "visualMatches" | "visualMatchMargin" | "visualSimilarity" | "jevChoice" | "modelConfidence"
  | "confidenceScore" | "jevSelectedAttempt" | "jevAttempts"
> & {
  alternatives?: CandidateAlternative[];
  /** Neutral textual observation shown to Jev, preserved with the human label. */
  observedDescription?: string;
  observedDescriptionSource?: "local_geometry_and_text" | "local_geometry_muse_and_text";
};

export type ReviewFeedbackDraft = {
  action: ReviewFeedbackAction;
  targetType: ReviewFeedbackTarget;
  targetId: string;
  sheetId?: string;
  pageNumber?: number;
  findingId?: string;
  candidateId?: string;
  label: ReviewFeedbackLabel;
  proposedItemId?: string;
  confirmedItemId?: string;
  rejectedItemId?: string;
  proposedBbox?: BBox;
  correctedBbox?: BBox;
  features: ReviewFeedbackFeatures;
};

export type ReviewFeedbackEvent = ReviewFeedbackDraft & {
  id: string;
  analysisId: string;
  historyId?: number;
  catalogVersion: string;
  inputSha256: string;
  provider?: string;
  modelChoice?: string;
  modelConfidence?: number;
  classSupport?: number;
  effective: boolean;
  discarded: boolean;
  createdAt: string;
};

export type ReviewFeedbackFilter = {
  analysisId?: string;
  effectiveOnly?: boolean;
  limit?: number;
  offset?: number;
};

/** A compact, human-labeled occurrence example used only as Jev context. */
export type HumanReviewedOccurrenceExample = {
  id: string;
  itemId: string;
  description: string;
  candidateKind?: Evidence["candidateKind"];
  candidateFamily?: Evidence["candidateFamily"];
  anchorText?: string;
  label: Extract<ReviewFeedbackLabel, "class_confirmed" | "class_corrected" | "localization_corrected" | "manual_positive">;
  catalogVersion: string;
  createdAt: string;
  /** Historical Jev result is retained for audit, but never sent back to Jev. */
  jevDecision?: {
    choice?: string;
    suggestedItemId?: string;
    selectedAttempt?: 1 | 2;
    modelConfidence?: number;
    classProbability?: number;
    score?: number;
  };
};

export type HumanReviewedOccurrenceExampleQuery = {
  itemIds: string[];
  excludeAnalysisId: string;
  limitPerItem?: number;
};

/** Persisted application setting. Secret values are stored only as authenticated ciphertext. */
export type RuntimeSettingRecord = {
  key: string;
  value?: unknown;
  encryptedSecret?: {
    ciphertext: Uint8Array;
    iv: Uint8Array;
    authTag: Uint8Array;
  };
  secretCleared: boolean;
  updatedAt: string;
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
  /** Reduced full-page image used only to identify plan and information regions. */
  layoutPreviewPath?: string;
  /** Muse's content-based page segmentation; internal to the analysis pipeline. */
  scopeRegions?: PageRegion[];
  layoutPageType?: LayoutPageType;
  layoutConfidence?: number;
  scopeApplied?: boolean;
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
  listRuntimeSettings(): Promise<RuntimeSettingRecord[]>;
  saveRuntimeSettings(settings: RuntimeSettingRecord[], resetKeys?: string[]): Promise<void>;
  getCurrentCatalog(): Promise<Catalog>;
  getCatalogForAnalysis(id: string): Promise<Catalog>;
  getSymbolLibrary(includeInactive?: boolean): Promise<SymbolLibraryRecord[]>;
  getSymbolLibraryVersions(itemId: string): Promise<SymbolLibraryVersion[]>;
  createSymbolLibraryItem(input: SymbolLibraryInput, images: SymbolImageUpload[]): Promise<SymbolLibraryRecord>;
  addSymbolToAnalysisCatalog(analysisId: string, itemId: string): Promise<void>;
  updateSymbolLibraryItem(itemId: string, input: SymbolLibraryInput, images: SymbolImageUpload[]): Promise<SymbolLibraryRecord>;
  setSymbolLibraryItemActive(itemId: string, active: boolean): Promise<SymbolLibraryRecord>;
  getSymbolLibraryImage(imageId: string): Promise<SymbolReferenceImage & { bytes: Uint8Array }>;
  getSymbolReferenceImages(imageIds: string[]): Promise<SymbolReferenceImage[]>;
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
  recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft): Promise<void>;
  listReviewFeedback(filters?: ReviewFeedbackFilter): Promise<{ events: ReviewFeedbackEvent[]; total: number }>;
  listHumanReviewedOccurrenceExamples(query: HumanReviewedOccurrenceExampleQuery): Promise<HumanReviewedOccurrenceExample[]>;
  getReviewHistory(id: string): Promise<ReviewHistoryState>;
  undoReviewHistory(id: string): Promise<ReviewHistoryState>;
  redoReviewHistory(id: string): Promise<ReviewHistoryState>;
  approveAnalysis(id: string): Promise<AnalysisRecord>;
  replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[]): Promise<void>;
  getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined>;
}
