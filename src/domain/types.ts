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
export type DiscardReasonCode = "not_security_item" | "outside_plan_area" | "duplicate" | "detection_artifact" | "wrong_class" | "uncertain" | "other";
export type ReviewFeedbackLabel = "class_confirmed" | "class_corrected" | "false_positive" | "localization_corrected" | "manual_positive";
export type DetectionSource = "vector" | "ocr" | "cv" | "muse" | "gemini" | "jev" | "vector-legend" | "manual";
export type CandidateDetectionMethod = "project_code" | "safety_color" | "pdf_vector_geometry" | "vector_legend_match";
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
  matchMethod?: "vector-match" | "red-text-code" | "layer-cluster";
  vectorMatch?: { score?: number; conflict?: boolean; balloon?: string };
  legendId?: string;
  legendText?: string;
  legendMatchScore?: number;
  legendClassSource?: "jev";
  /** Grupo de geometria idêntica (cluster vetorial) cuja classe foi decidida por um representante. */
  clusterGroupId?: string;
  /** Candidato representante cuja decisão foi copiada para esta ocorrência do mesmo grupo. */
  propagatedFromCandidateId?: string;
  /** Marca que o usuário retirou este candidato de um grupo para revisão individual. */
  reviewGroupState?: "separated";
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
  museAttempts?: Array<{
    attempt: 1 | 2;
    itemId?: string;
    alternatives: CandidateAlternative[];
    confidence: Confidence;
    reason: string;
  }>;
  museSelectedAttempt?: 1 | 2;
  visionAttempts?: Array<{
    attempt: 1 | 2;
    itemId?: string;
    alternatives: CandidateAlternative[];
    confidence: Confidence;
    reason: string;
  }>;
  visionSelectedAttempt?: 1 | 2;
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
 * Layered, neutral visual profile shared by visual-model drafts, the symbol library,
 * and Jev's textual comparison. Empty fields mean "not observed", not "absent".
 */
export type VisualDescriptionProfile = {
  schemaVersion: "planvision.visual-description.v1";
  source?: "muse_generated" | "gemini_generated" | "curated_text" | "human_reviewed";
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
  /** Caixa calculada pelo detector local; modelos visuais não podem alterá-la. */
  candidateBbox?: BBox;
  candidateKind?: "point" | "line_area" | "unknown";
  detectionMethod?: CandidateDetectionMethod;
  /** Linha da legenda da prancha à qual o candidato vetorial foi casado. */
  legendId?: string;
  legendMatchScore?: number;
  matchMethod?: "vector-match" | "red-text-code" | "layer-cluster";
  vectorMatch?: { score?: number; conflict?: boolean; balloon?: string };
  layer?: string;
  /** Grupo de clusters sem legenda com geometria idêntica (ex.: "U1"), emitido pelo worker. */
  clusterGroupId?: string;
  /** Cluster sem legenda isolado, sem repetição na prancha. */
  singleton?: boolean;
  /** Descrição opcional do código vermelho (ex.: texto de tabela próxima), quando o worker a encontra. */
  codeDescription?: string;
  candidateFamily?: "E" | "HID" | "S";
  anchorText?: string;
  nearbyCodeTexts?: string[];
  shapeDescription?: string;
  /** Optional model-generated description of this candidate, separate from its class. */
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

export type LegendRow = {
  legendId: string;
  text: string;
  code?: string;
  bbox: [number, number, number, number];
  layer?: string;
  /** "code" marca pseudo-linhas criadas a partir de códigos vermelhos sem linha na legenda. */
  kind?: "symbol" | "code";
};

export type LegendRowDecision = {
  itemId?: string;
  confidence: number;
  probability: number;
  autoAccepted: boolean;
  alternatives: { itemId: string; probability: number }[];
  reason: string;
  /**
   * classified: Jev escolheu um item do catálogo (herda só se autoAccepted);
   * manual_review: Jev respondeu validamente manual_review;
   * failed: falha HTTP/validação, resposta inválida ou linha sem texto.
   */
  outcome: "classified" | "manual_review" | "failed";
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
  /** Nome exibido: o definido pelo usuário ou, na falta dele, o detectado. */
  name: string;
  /** Nome detectado na análise, preservado após renomeações. */
  originalName?: string;
  /** Verdadeiro quando o nome foi definido pelo usuário. */
  renamed?: boolean;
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
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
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
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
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
  /** Monotonic generation used to prevent stale workers overwriting retries. */
  executionAttempt?: number;
  ownerUserId?: string;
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

export type AnalysisDossierEventType = "analysis_created" | "analysis_execution_started" | "pipeline_result_recorded" | "human_review_action" | "analysis_approved" | "analysis_failed" | "analysis_retry_requested" | "ai_reflection_generated" | "reports_generated" | "analysis_metadata_updated";

/** Configuração não secreta efetivamente usada numa execução. */
export type AnalysisProvenance = {
  schemaVersion: "planvision.analysis-provenance.v1";
  capturedAt: string;
  application: { version: string; buildId?: string };
  catalog: {
    version: string;
    source: string;
    items: Array<{ id: string; version: number; origin: "it4" | "custom" }>;
  };
  pipeline: {
    detector: "planvision-vector-cv.v1";
    previewDpi: number;
    visionDpi: number;
    maxPages: number;
    timeoutMs: number;
    pageSegmentation: "muse_content_regions" | "gemini_content_regions" | "local_only";
    uncertainScopePolicy: "exclude_known_nonplan_regions_keep_unscoped_candidates_for_review";
    vectorLegendMatch?: { enabled: boolean };
  };
  models: {
    decisionProvider: "jev" | "muse" | "gemini" | "baseline";
    jev: {
      enabled: boolean;
      configured: boolean;
      imagesEnabled?: boolean;
      model?: string;
      batchSize?: number;
      timeoutMs?: number;
      humanReviewedExamplesEnabled?: boolean;
      autoAcceptMinConfidence?: number;
      autoAcceptMinProbability?: number;
    };
    muse: {
      enabled: boolean;
      configured: boolean;
      model?: string;
      layoutRetries?: number;
      usedForPageSegmentation: boolean;
      availableForCandidateDescription: boolean;
    };
    gemini: {
      enabled: boolean;
      configured: boolean;
      model?: string;
      layoutRetries?: number;
      usedForPageSegmentation: boolean;
      availableForCandidateDescription: boolean;
    };
  };
  contracts: {
    candidateDetector: "planvision.vector-cv.v1";
    pageSegmentation: "planvision.page-layout.v1";
    visualDescription: "planvision.visual-description.v1";
    jevDecision: "planvision.jev-decision.v1";
  };
  execution?: {
    pagesInspected: number;
    layoutPagesSubmitted: number;
    layoutPagesSucceeded: number;
    layoutScopesApplied: number;
    layoutCandidatesPreservedOnUncertainty: number;
    candidatesDetected: number;
    candidatesSentToMuseDescription: number;
    candidatesDescribedByMuse: number;
    candidatesSentToMuseClassification: number;
    museDecisionsReturned: number;
    candidatesSentToMuseFallback: number;
    candidatesSentToGeminiDescription?: number;
    candidatesDescribedByGemini?: number;
    candidatesSentToGeminiClassification?: number;
    geminiDecisionsReturned?: number;
    candidatesSentToGeminiFallback?: number;
    legendRowsDetected?: number;
    legendRowsClassified?: number;
    vectorCandidates?: number;
    candidatesFallbackToImages?: number;
    /** Páginas com geometria vetorial utilizável (kind "vector" ou "mixed"). */
    vectorPages?: number;
    /** Páginas sem geometria vetorial utilizável (kind "raster", tipicamente escaneadas). */
    nonVectorPages?: number;
    clusterGroups?: number;
    propagatedCandidates?: number;
    candidatesSentToJev: number;
    jevDecisionsReturned: number;
    findingsReturned: number;
    candidatesReturned: number;
    stageDurationsMs?: {
      pdfInspection?: number;
      pageSegmentation?: number;
      localDetection?: number;
      museVisualDescription?: number;
      jevClassification?: number;
      legendClassification?: number;
      museClassification?: number;
      legacyVisualFallback?: number;
      geminiVisualDescription?: number;
      geminiClassification?: number;
      geminiFallback?: number;
    };
    stageFailures?: {
      pageSegmentation?: number;
      jevClassification?: number;
      museClassification?: number;
      legacyVisualFallback?: number;
      geminiClassification?: number;
      geminiFallback?: number;
      legendClassification?: number;
    };
  };
};

export type AnalysisDossierReflection = {
  summary: string;
  observations: string[];
  improvementOpportunities: string[];
  limitations: string[];
  sourceEventSequenceNumbers: number[];
};

export type DossierReflectionFacts = {
  analysis: {
    status: string;
    statusEventSequenceNumber?: number;
    catalogVersion: string;
    provider: string;
    progressPercent: number;
    summary: {
      totalFindings: number;
      acceptedFindings: number;
      pendingReview: number;
      activeItems: number;
      countedSheets: number;
      unclassifiedCandidates: number;
      ambiguousCandidates: number;
    };
  };
  pipeline: {
    evidenceSequenceNumber?: number;
    sheetTypes: Record<string, number>;
    findingConfidence: Record<string, number>;
    autoApprovedFindings: number;
    candidateStatuses: Record<string, number>;
    warningsCount: number;
  };
  humanReview: {
    actionCounts: Partial<Record<ReviewFeedbackAction, number>>;
    discardReasonCounts: Partial<Record<DiscardReasonCode, number>>;
    recordedActions: number;
    historyInterpretation: "event_volume_not_net_state";
    recentActions: Array<{
      sequenceNumber: number;
      action: ReviewFeedbackAction;
      discardReasonCode?: DiscardReasonCode;
      proposedItemId?: string;
      confirmedItemId?: string;
      rejectedItemId?: string;
      modelConfidence?: number;
      confidenceScore?: number;
    }>;
  };
  evidenceSequenceNumbers: number[];
  evidenceBoundary: string;
};

/** Registro cronológico de auditoria, separado da pilha reversível de undo/redo. */
export type AnalysisDossierEvent = {
  id: number;
  analysisId: string;
  sequenceNumber: number;
  eventType: AnalysisDossierEventType;
  actorUserId?: string;
  targetType?: ReviewFeedbackTarget;
  targetId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type CreateAnalysisInput = {
  id: string;
  ownerUserId?: string;
  name: string;
  originalFilename: string;
  inputSha256: string;
  catalogVersion: string;
};

export type UpdateFindingInput = {
  action: "accept" | "reject" | "move" | "resize" | "reclassify";
  itemId?: string;
  bbox?: BBox;
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
};

export type UpdateCandidateInput = {
  action: "classify" | "reject" | "separate" | "move" | "resize";
  itemId?: string;
  bbox?: BBox;
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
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
  actorUserId?: string;
  label: ReviewFeedbackLabel;
  proposedItemId?: string;
  confirmedItemId?: string;
  rejectedItemId?: string;
  discardReasonCode?: DiscardReasonCode;
  discardReasonNote?: string;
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

export type HumanReviewedRejectionReason = Extract<DiscardReasonCode, "not_security_item" | "outside_plan_area" | "detection_artifact">;
export type HumanReviewedRejectionExample = {
  description: string;
  reason: HumanReviewedRejectionReason;
  candidateKind?: Evidence["candidateKind"];
  candidateFamily?: Evidence["candidateFamily"];
};
export type HumanReviewedRejectionExampleQuery = {
  excludeAnalysisId: string;
  limitPerReason?: number;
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

export type AnalysisAiUsageInput = {
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  success: boolean;
  fromCache: boolean;
  estimatedCostUsd: number | null;
  costStatus: "estimated" | "not_configured" | "tokens_unknown" | "cache_zero";
};

export type AnalysisAiUsageRecord = AnalysisAiUsageInput & {
  id: number;
  analysisId: string;
  createdAt: string;
};

export type AnalysisAiUsageSummary = {
  calls: number;
  successes: number;
  failures: number;
  cacheHits: number;
  inputTokens: number | null;
  outputTokens: number | null;
  unknownTokenCalls: number;
  latencyMs: number;
  estimatedCostUsd: number | null;
  costStatus: AnalysisAiUsageInput["costStatus"];
};

export type AnalysisAiUsagePeriodGroup = {
  provider: string;
  model: string;
  status: "success" | "failure";
  fromCache: boolean;
  costStatus: AnalysisAiUsageInput["costStatus"];
  calls: number;
  analyses: number;
  inputTokens: number | null;
  outputTokens: number | null;
  unknownTokenCalls: number;
  latencyMs: number;
  estimatedCostUsd: number | null;
};

export type AnalysisAiUsagePeriodSummary = {
  analyses: number;
  groups: AnalysisAiUsagePeriodGroup[];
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
  /** Content-based page segmentation; internal to the analysis pipeline. */
  scopeRegions?: PageRegion[];
  layoutPageType?: LayoutPageType;
  layoutConfidence?: number;
  scopeApplied?: boolean;
  vectorLegend?: { rows: LegendRow[]; regions?: { legend: [number, number, number, number] | null; excluded: [number, number, number, number][] } };
  vectorLegendAvailable?: boolean;
  /** Tipo de conteúdo da página, emitido pelo worker com --vector-legend-match. */
  vectorContent?: { drawings: number; textWords: number; kind: "vector" | "raster" | "mixed" };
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
  provenance?: AnalysisProvenance;
};

export type ProgressUpdate = {
  status: AnalysisStatus;
  stage: string;
  percent: number;
  requiresReview?: boolean;
};

export type AnalysisListCursor = { id: string };
export type AnalysisListPage = {
  analyses: AnalysisRecord[];
  hasMore: boolean;
  nextCursor?: AnalysisListCursor;
};

export interface AnalysisRepository {
  listRuntimeSettings(): Promise<RuntimeSettingRecord[]>;
  saveRuntimeSettings(settings: RuntimeSettingRecord[], resetKeys?: string[]): Promise<void>;
  recordAnalysisAiUsage(analysisId: string, usage: AnalysisAiUsageInput): Promise<void>;
  listAnalysisAiUsage(analysisId: string): Promise<AnalysisAiUsageRecord[]>;
  listAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsageRecord[]>;
  summarizeAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsagePeriodSummary>;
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
  listAnalyses(options?: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; search?: string; status?: AnalysisStatus }): Promise<AnalysisRecord[]>;
  listAnalysesPage(options?: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; cursor?: AnalysisListCursor; search?: string; status?: AnalysisStatus }): Promise<AnalysisListPage>;
  countAnalyses(options?: { ownerUserId?: string; ownerUserIds?: string[]; search?: string; status?: AnalysisStatus }): Promise<number>;
  getAnalysis(id: string): Promise<AnalysisRecord | undefined>;
  updateAnalysisName(id: string, name: string, actorUserId?: string): Promise<AnalysisRecord>;
  deleteAnalysis(id: string): Promise<void>;
  listPendingAnalysisStorageCleanup(): Promise<string[]>;
  completeAnalysisStorageCleanup(id: string): Promise<void>;
  requestAnalysisRetry(id: string, actorUserId?: string): Promise<AnalysisRecord>;
  updateProgress(id: string, update: ProgressUpdate, executionAttempt?: number): Promise<void>;
  failAnalysis(id: string, code: string, message: string, executionAttempt?: number): Promise<boolean>;
  savePipelineOutput(id: string, output: PipelineOutput, executionAttempt?: number): Promise<void>;
  getActiveItemIds(id: string): Promise<string[]>;
  listSheets(id: string): Promise<Sheet[]>;
  renameSheet(id: string, sheetId: string, name: string, actorUserId?: string): Promise<Sheet>;
  listFindings(id: string, filters?: { sheetId?: string; itemId?: string; reviewStatus?: ReviewStatus }): Promise<Finding[]>;
  listCandidates(id: string, filters?: { sheetId?: string; status?: CandidateStatus }): Promise<AnalysisCandidate[]>;
  getFinding(id: string, findingId: string): Promise<Finding | undefined>;
  recordAnalysisExecutionStarted(id: string, provenance: AnalysisProvenance, executionAttempt?: number): Promise<void>;
  withReviewTransaction<T>(id: string, operation: (transaction: ReviewTransaction) => Promise<T>): Promise<T>;
  updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding>;
  updateCandidate(id: string, candidateId: string, input: UpdateCandidateInput): Promise<AnalysisCandidate>;
  addFinding(id: string, input: AddFindingInput): Promise<Finding>;
  listAnalysisDossierEvents(id: string): Promise<AnalysisDossierEvent[]>;
  recordAnalysisDossierReflection(id: string, reflection: AnalysisDossierReflection, provider: string, model: string, basedOnSequenceNumber: number, expectedLatestSequenceNumber: number, actorUserId?: string): Promise<AnalysisDossierEvent>;
  getReviewSnapshot(id: string): Promise<ReviewSnapshot>;
  recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft | ReviewFeedbackDraft[], actorUserId?: string): Promise<void>;
  listReviewFeedback(filters?: ReviewFeedbackFilter): Promise<{ events: ReviewFeedbackEvent[]; total: number }>;
  listHumanReviewedOccurrenceExamples(query: HumanReviewedOccurrenceExampleQuery): Promise<HumanReviewedOccurrenceExample[]>;
  listHumanReviewedRejectionExamples(query: HumanReviewedRejectionExampleQuery): Promise<HumanReviewedRejectionExample[]>;
  getReviewHistory(id: string): Promise<ReviewHistoryState>;
  undoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState>;
  redoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState>;
  approveAnalysis(id: string, actorUserId?: string): Promise<AnalysisRecord>;
  replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[], metadata?: { durationMs?: number }): Promise<void>;
  getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined>;
}

export interface ReviewTransaction {
  getSnapshot(): Promise<ReviewSnapshot>;
  listSheets(): Promise<Sheet[]>;
  updateFinding(findingId: string, input: UpdateFindingInput): Promise<Finding>;
  updateCandidate(candidateId: string, input: UpdateCandidateInput): Promise<AnalysisCandidate>;
  addFinding(input: AddFindingInput): Promise<Finding>;
  createSymbolLibraryItem(input: SymbolLibraryInput, images: SymbolImageUpload[]): Promise<SymbolLibraryRecord>;
  addSymbolToAnalysisCatalog(itemId: string): Promise<void>;
  recordHistory(label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft | ReviewFeedbackDraft[], actorUserId?: string): Promise<void>;
}
