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
export type DetectionSource = "vector" | "ocr" | "cv" | "muse" | "manual";
export type MeasurementType = "point" | "line_area";

export type BBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "normalized";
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
  rawScore?: number;
  colorSignal?: "red" | "green" | "red+green";
  redRatio?: number;
  greenRatio?: number;
  cropScale?: number;
  detailScale?: number;
};

export type CatalogItem = {
  id: string;
  name: string;
  category: string;
  unit: string;
  measurementType: MeasurementType;
  aliases: string[];
  referencePage?: number;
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
  colorSignal?: "red" | "green" | "red+green";
  redRatio?: number;
  greenRatio?: number;
  cropScale?: number;
  detailPath?: string;
  detailScale?: number;
};

export type ProjectLegendReference = {
  itemId: string;
  path: string;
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

export type AnalysisSummary = {
  totalFindings: number;
  acceptedFindings: number;
  pendingReview: number;
  activeItems: number;
  countedSheets: number;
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
  action: "accept" | "reject" | "move" | "reclassify";
  itemId?: string;
  bbox?: BBox;
};

export type AddFindingInput = {
  sheetId: string;
  itemId: string;
  bbox: BBox;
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
  getFinding(id: string, findingId: string): Promise<Finding | undefined>;
  updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding>;
  addFinding(id: string, input: AddFindingInput): Promise<Finding>;
  approveAnalysis(id: string): Promise<AnalysisRecord>;
  replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[]): Promise<void>;
  getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined>;
}
