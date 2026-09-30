import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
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

const now = (): string => new Date().toISOString();

function json<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" ? JSON.parse(value) as T : value as T;
}

function rowToSheet(row: Record<string, unknown>): Sheet {
  return {
    id: String(row.id),
    pageNumber: Number(row.page_number),
    widthPt: Number(row.width_pt),
    heightPt: Number(row.height_pt),
    rotation: Number(row.rotation),
    sheetType: row.sheet_type as Sheet["sheetType"],
    name: String(row.name || ""),
    text: String(row.text || ""),
    previewPath: row.preview_path ? String(row.preview_path) : undefined,
    countRegion: json<Sheet["countRegion"]>(row.count_region, undefined),
    excludedRegions: json<Sheet["excludedRegions"]>(row.excluded_regions, [])
  };
}

function rowToFinding(row: Record<string, unknown>): Finding {
  return {
    id: String(row.id),
    analysisId: String(row.analysis_id),
    sheetId: String(row.page_id),
    itemId: String(row.item_id),
    bbox: json<Finding["bbox"]>(row.bbox, { x: 0, y: 0, width: 0, height: 0, coordinateSpace: "normalized" }),
    source: row.source as Finding["source"],
    evidence: json<Finding["evidence"]>(row.evidence, {}),
    confidence: row.confidence as Finding["confidence"],
    reviewStatus: row.review_status as Finding["reviewStatus"]
  };
}

function rowToCandidate(row: Record<string, unknown>): AnalysisCandidate {
  return {
    id: String(row.id),
    analysisId: String(row.analysis_id),
    sheetId: String(row.page_id),
    candidateId: String(row.candidate_id),
    bbox: json<AnalysisCandidate["bbox"]>(row.bbox, { x: 0, y: 0, width: 0, height: 0, coordinateSpace: "normalized" }),
    contextBbox: json<AnalysisCandidate["contextBbox"]>(row.context_bbox, undefined),
    status: row.status as AnalysisCandidate["status"],
    evidence: json<AnalysisCandidate["evidence"]>(row.evidence, {}),
    alternatives: json<AnalysisCandidate["alternatives"]>(row.alternatives, []),
    selectedItemId: row.selected_item_id ? String(row.selected_item_id) : undefined
  };
}

function snapshotFromValue(value: unknown): ReviewSnapshot {
  return json<ReviewSnapshot>(value, {
    findings: [],
    candidates: [],
    status: "ready_for_review",
    progressStage: "Pronto para conferência",
    progressPercent: 100,
    requiresReview: true
  });
}

export class PostgresRepository implements AnalysisRepository {
  public constructor(public readonly pool: Pool, private readonly catalog: Catalog) {}

  async initialize(migrationPath = "migrations/001_initial.sql"): Promise<void> {
    await this.pool.query(await readFile(migrationPath, "utf8"));
    for (const item of this.catalog.items) {
      await this.pool.query(
        `INSERT INTO catalog_items (id, catalog_version, name, category, unit, measurement_type, aliases, reference_page)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
         ON CONFLICT (id) DO UPDATE SET catalog_version=EXCLUDED.catalog_version, name=EXCLUDED.name,
           category=EXCLUDED.category, unit=EXCLUDED.unit, measurement_type=EXCLUDED.measurement_type,
           aliases=EXCLUDED.aliases, reference_page=EXCLUDED.reference_page, active=TRUE`,
        [item.id, this.catalog.version, item.name, item.category, item.unit, item.measurementType, JSON.stringify(item.aliases), item.referencePage]
      );
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createAnalysis(input: CreateAnalysisInput): Promise<AnalysisRecord> {
    await this.pool.query(
      `INSERT INTO analyses (id, name, original_filename, input_sha256, status, progress_stage, progress_percent, requires_review, catalog_version)
       VALUES ($1,$2,$3,$4,'queued','Aguardando análise',0,TRUE,$5)`,
      [input.id, input.name, input.originalFilename, input.inputSha256, input.catalogVersion]
    );
    return (await this.getAnalysis(input.id))!;
  }

  async getAnalysis(id: string): Promise<AnalysisRecord | undefined> {
    const result = await this.pool.query(`
      SELECT a.*,
        (SELECT count(*)::int FROM findings f WHERE f.analysis_id=a.id AND f.review_status <> 'rejected') AS total_findings,
        (SELECT count(*)::int FROM findings f WHERE f.analysis_id=a.id AND f.review_status IN ('accepted','corrected')) AS accepted_findings,
        (SELECT count(*)::int FROM findings f WHERE f.analysis_id=a.id AND f.review_status='suggested' AND f.confidence <> 'alta') AS pending_review,
        (SELECT count(*)::int FROM analysis_candidates c WHERE c.analysis_id=a.id AND c.status='unclassified') AS unclassified_candidates,
        (SELECT count(*)::int FROM analysis_candidates c WHERE c.analysis_id=a.id AND c.status='ambiguous') AS ambiguous_candidates,
        (SELECT count(*)::int FROM analysis_pages p WHERE p.analysis_id=a.id AND p.sheet_type='plan') AS counted_sheets
      FROM analyses a WHERE a.id=$1`, [id]);
    if (result.rowCount === 0) return undefined;
    const row = result.rows[0] as Record<string, unknown>;
    const unclassifiedCandidates = Number(row.unclassified_candidates || 0);
    const ambiguousCandidates = Number(row.ambiguous_candidates || 0);
    return {
      id: String(row.id),
      name: String(row.name),
      originalFilename: String(row.original_filename),
      inputSha256: String(row.input_sha256),
      status: row.status as AnalysisRecord["status"],
      progressStage: String(row.progress_stage),
      progressPercent: Number(row.progress_percent),
      requiresReview: Boolean(row.requires_review),
      errorCode: row.error_code ? String(row.error_code) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      catalogVersion: String(row.catalog_version),
      provider: String(row.provider || "baseline-vector-cv"),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
      approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : undefined,
      activeItemIds: json<string[]>(row.active_item_ids, []),
      summary: {
        totalFindings: Number(row.total_findings || 0),
        acceptedFindings: Number(row.accepted_findings || 0),
        pendingReview: Number(row.pending_review || 0),
        activeItems: json<string[]>(row.active_item_ids, []).length,
        countedSheets: Number(row.counted_sheets || 0),
        unclassifiedCandidates,
        ambiguousCandidates,
        warnings: currentReviewWarnings(json<string[]>(row.warnings, []), unclassifiedCandidates, ambiguousCandidates)
      }
    };
  }

  async updateProgress(id: string, update: ProgressUpdate): Promise<void> {
    const result = await this.pool.query(
      `UPDATE analyses SET status=$2, progress_stage=$3, progress_percent=$4,
       requires_review=COALESCE($5, requires_review), updated_at=$6 WHERE id=$1`,
      [id, update.status, update.stage, update.percent, update.requiresReview ?? null, now()]
    );
    if (result.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
  }

  async failAnalysis(id: string, code: string, message: string): Promise<void> {
    await this.pool.query(
      `UPDATE analyses SET status='failed', progress_stage='A análise não foi concluída', progress_percent=LEAST(progress_percent,99),
       error_code=$2, error_message=$3, updated_at=$4 WHERE id=$1`, [id, code, message, now()]
    );
  }

  async savePipelineOutput(id: string, output: PipelineOutput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const pageIds = new Map<number, string>();
      await client.query("DELETE FROM review_history WHERE analysis_id=$1", [id]);
      await client.query("DELETE FROM findings WHERE analysis_id=$1", [id]);
      await client.query("DELETE FROM analysis_candidates WHERE analysis_id=$1", [id]);
      await client.query("DELETE FROM analysis_pages WHERE analysis_id=$1", [id]);
      for (const page of output.pages) {
        const pageId = randomUUID();
        pageIds.set(page.pageNumber, pageId);
        await client.query(
          `INSERT INTO analysis_pages (id,analysis_id,page_number,width_pt,height_pt,rotation,sheet_type,name,text,count_region,excluded_regions,preview_path)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)`,
          [pageId, id, page.pageNumber, page.widthPt, page.heightPt, page.rotation, page.sheetType, page.name, page.text,
            JSON.stringify(page.countRegion ?? null), JSON.stringify(page.excludedRegions), page.previewPath ?? null]
        );
      }
      for (const candidate of output.candidates || []) {
        const pageId = pageIds.get(candidate.pageNumber);
        if (!pageId) continue;
        if (candidate.selectedItemId) catalogItemById(this.catalog, candidate.selectedItemId);
        for (const alternative of candidate.alternatives) catalogItemById(this.catalog, alternative.itemId);
        await client.query(
          `INSERT INTO analysis_candidates (id,analysis_id,page_id,candidate_id,bbox,context_bbox,status,evidence,alternatives,selected_item_id)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10)`,
          [randomUUID(), id, pageId, candidate.candidateId, JSON.stringify(candidate.bbox), JSON.stringify(candidate.contextBbox ?? null), candidate.status,
            JSON.stringify(candidate.evidence), JSON.stringify(candidate.alternatives), candidate.selectedItemId ?? null]
        );
      }
      for (const finding of output.findings) {
        const pageId = pageIds.get(finding.pageNumber);
        if (!pageId) continue;
        catalogItemById(this.catalog, finding.itemId);
        const autoApproved = qualifiesForAutomaticApproval(finding);
        const evidence = { ...finding.evidence, ...(autoApproved ? { autoApproved: true } : {}) };
        await client.query(
          `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9)`,
          [randomUUID(), id, pageId, finding.itemId, JSON.stringify(finding.bbox), finding.source, JSON.stringify(evidence), finding.confidence, autoApproved ? "accepted" : "suggested"]
        );
      }
      const requiresReview = output.warnings.length > 0 || output.findings.some((finding) => !qualifiesForAutomaticApproval(finding))
        || (output.candidates || []).some((candidate) => candidate.status === "unclassified" || candidate.status === "ambiguous");
      await client.query(
        `UPDATE analyses SET status='ready_for_review', progress_stage='Pronto para conferência', progress_percent=100,
         requires_review=$2, active_item_ids=$3::jsonb, warnings=$4::jsonb, provider=$5, error_code=NULL, error_message=NULL, updated_at=$6 WHERE id=$1`,
        [id, requiresReview, JSON.stringify([...new Set(output.activeItemIds)]), JSON.stringify([...new Set(output.warnings)]), output.provider, now()]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getActiveItemIds(id: string): Promise<string[]> {
    const result = await this.pool.query("SELECT active_item_ids FROM analyses WHERE id=$1", [id]);
    if (result.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    return json(result.rows[0].active_item_ids, []);
  }

  async listSheets(id: string): Promise<Sheet[]> {
    const result = await this.pool.query("SELECT * FROM analysis_pages WHERE analysis_id=$1 ORDER BY page_number", [id]);
    return result.rows.map((row: Record<string, unknown>) => rowToSheet(row));
  }

  async listFindings(id: string, filters?: { sheetId?: string; itemId?: string; reviewStatus?: ReviewStatus }): Promise<Finding[]> {
    const values: unknown[] = [id];
    const where = ["f.analysis_id=$1"];
    if (filters?.sheetId) { values.push(filters.sheetId); where.push(`f.page_id=$${values.length}`); }
    if (filters?.itemId) { values.push(filters.itemId); where.push(`f.item_id=$${values.length}`); }
    if (filters?.reviewStatus) { values.push(filters.reviewStatus); where.push(`f.review_status=$${values.length}`); }
    const result = await this.pool.query(`SELECT f.* FROM findings f WHERE ${where.join(" AND ")} ORDER BY f.created_at`, values);
    return result.rows.map((row: Record<string, unknown>) => rowToFinding(row));
  }

  async listCandidates(id: string, filters?: { sheetId?: string; status?: AnalysisCandidate["status"] }): Promise<AnalysisCandidate[]> {
    const values: unknown[] = [id];
    const where = ["c.analysis_id=$1"];
    if (filters?.sheetId) { values.push(filters.sheetId); where.push(`c.page_id=$${values.length}`); }
    if (filters?.status) { values.push(filters.status); where.push(`c.status=$${values.length}`); }
    const result = await this.pool.query(`SELECT c.* FROM analysis_candidates c WHERE ${where.join(" AND ")} ORDER BY c.created_at`, values);
    return result.rows.map((row: Record<string, unknown>) => rowToCandidate(row));
  }

  async getFinding(id: string, findingId: string): Promise<Finding | undefined> {
    const result = await this.pool.query("SELECT * FROM findings WHERE analysis_id=$1 AND id=$2", [id, findingId]);
    return result.rowCount === 0 ? undefined : rowToFinding(result.rows[0]);
  }

  async updateFinding(id: string, findingId: string, input: UpdateFindingInput): Promise<Finding> {
    const current = await this.getFinding(id, findingId);
    if (!current) throw new PlanvisionError("FINDING_NOT_FOUND", "Ocorrência não encontrada", 404);
    let itemId = current.itemId;
    let bbox = current.bbox;
    let reviewStatus: Finding["reviewStatus"] = current.reviewStatus;
    if (input.action === "accept") reviewStatus = "accepted";
    if (input.action === "reject") reviewStatus = "rejected";
    if (input.action === "move" || input.action === "resize") {
      if (!input.bbox) throw new PlanvisionError("BBOX_REQUIRED", input.action === "resize" ? "Informe a área corrigida da ocorrência" : "Informe a posição corrigida da ocorrência");
      bbox = input.bbox; reviewStatus = "corrected";
    }
    if (input.action === "reclassify") {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item correto");
      catalogItemById(this.catalog, input.itemId); itemId = input.itemId; reviewStatus = "corrected";
    }
    await this.pool.query(
      `UPDATE findings SET item_id=$3,bbox=$4::jsonb,review_status=$5,updated_at=$6 WHERE analysis_id=$1 AND id=$2`,
      [id, findingId, itemId, JSON.stringify(bbox), reviewStatus, now()]
    );
    await this.pool.query("UPDATE analyses SET status='ready_for_review',requires_review=TRUE,approved_at=NULL,updated_at=$2 WHERE id=$1 AND status='approved'", [id, now()]);
    await this.pool.query("INSERT INTO review_events (analysis_id,finding_id,action,payload) VALUES ($1,$2,$3,$4::jsonb)", [id, findingId, input.action, JSON.stringify(input)]);
    return (await this.getFinding(id, findingId))!;
  }

  async updateCandidate(id: string, candidateId: string, input: UpdateCandidateInput): Promise<AnalysisCandidate> {
    const candidateResult = await this.pool.query("SELECT * FROM analysis_candidates WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId]);
    if (candidateResult.rowCount === 0) throw new PlanvisionError("CANDIDATE_NOT_FOUND", "Candidato visual não encontrado", 404);
    const candidate = rowToCandidate(candidateResult.rows[0]);
    const linked = await this.pool.query(
      "SELECT id FROM findings WHERE analysis_id=$1 AND page_id=$2 AND evidence->>'candidateId'=$3 LIMIT 1",
      [id, candidate.sheetId, candidate.candidateId]
    );
    const findingId = linked.rowCount ? String(linked.rows[0].id) : undefined;
    if (input.action === "reject") {
      await this.pool.query("UPDATE analysis_candidates SET status='rejected',selected_item_id=NULL,updated_at=$3 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, now()]);
      if (findingId) await this.pool.query("UPDATE findings SET review_status='rejected',updated_at=$3 WHERE analysis_id=$1 AND id=$2", [id, findingId, now()]);
    } else {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item que corresponde ao candidato");
      catalogItemById(this.catalog, input.itemId);
      const alternatives = JSON.stringify([{ itemId: input.itemId, confidence: "alta", reason: "Classificado durante a conferência" }]);
      await this.pool.query("UPDATE analysis_candidates SET status='classified',selected_item_id=$3,alternatives=$4::jsonb,updated_at=$5 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, input.itemId, alternatives, now()]);
      if (findingId) {
        await this.pool.query("UPDATE findings SET item_id=$3,confidence='alta',review_status='corrected',updated_at=$4 WHERE analysis_id=$1 AND id=$2", [id, findingId, input.itemId, now()]);
      } else {
        const newFindingId = randomUUID();
        await this.pool.query(
          `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status)
           VALUES ($1,$2,$3,$4,$5::jsonb,'manual',$6::jsonb,'alta','corrected')`,
          [newFindingId, id, candidate.sheetId, input.itemId, JSON.stringify(candidate.bbox), JSON.stringify({ ...candidate.evidence, source: "manual", reason: "Classificado durante a conferência" })]
        );
      }
    }
    await this.pool.query("UPDATE analyses SET status='ready_for_review',requires_review=TRUE,approved_at=NULL,updated_at=$2 WHERE id=$1 AND status='approved'", [id, now()]);
    await this.pool.query("INSERT INTO review_events (analysis_id,finding_id,action,payload) VALUES ($1,$2,$3,$4::jsonb)", [id, findingId || null, `candidate_${input.action}`, JSON.stringify(input)]);
    const updated = await this.listCandidates(id, { status: input.action === "reject" ? "rejected" : "classified" });
    const result = updated.find((entry) => entry.candidateId === candidateId);
    if (!result) throw new PlanvisionError("CANDIDATE_NOT_FOUND", "Candidato visual não encontrado", 404);
    return result;
  }

  async addFinding(id: string, input: AddFindingInput): Promise<Finding> {
    const page = await this.pool.query("SELECT id FROM analysis_pages WHERE analysis_id=$1 AND id=$2", [id, input.sheetId]);
    if (page.rowCount === 0) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
    catalogItemById(this.catalog, input.itemId);
    const findingId = randomUUID();
    await this.pool.query(
      `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status)
       VALUES ($1,$2,$3,$4,$5::jsonb,'manual',$6::jsonb,'alta','corrected')`,
      [findingId, id, input.sheetId, input.itemId, JSON.stringify(input.bbox), JSON.stringify({ source: "manual", reason: "Incluído durante a conferência" })]
    );
    await this.pool.query("UPDATE analyses SET status='ready_for_review',requires_review=TRUE,approved_at=NULL,updated_at=$2 WHERE id=$1 AND status='approved'", [id, now()]);
    await this.pool.query("INSERT INTO review_events (analysis_id,finding_id,action,payload) VALUES ($1,$2,'add',$3::jsonb)", [id, findingId, JSON.stringify(input)]);
    return (await this.getFinding(id, findingId))!;
  }

  async getReviewSnapshot(id: string): Promise<ReviewSnapshot> {
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const [findings, candidates] = await Promise.all([this.listFindings(id), this.listCandidates(id)]);
    return {
      findings,
      candidates,
      status: analysis.status,
      progressStage: analysis.progressStage,
      progressPercent: analysis.progressPercent,
      requiresReview: analysis.requiresReview,
      approvedAt: analysis.approvedAt
    };
  }

  async recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot): Promise<void> {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM review_history WHERE analysis_id=$1 AND undone=TRUE", [id]);
      await client.query(
        `INSERT INTO review_history (analysis_id,label,before_state,after_state,undone)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,FALSE)`,
        [id, label, JSON.stringify(before), JSON.stringify(after)]
      );
      await client.query(
        `DELETE FROM review_history
         WHERE analysis_id=$1
           AND id NOT IN (SELECT id FROM review_history WHERE analysis_id=$1 ORDER BY id DESC LIMIT 100)`,
        [id]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getReviewHistory(id: string): Promise<ReviewHistoryState> {
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const result = await this.pool.query("SELECT label,undone FROM review_history WHERE analysis_id=$1 ORDER BY id", [id]);
    const rows = result.rows as Array<{ label: string; undone: boolean }>;
    const undo = [...rows].reverse().find((entry) => !entry.undone);
    const redo = rows.find((entry) => entry.undone);
    return {
      canUndo: Boolean(undo),
      canRedo: Boolean(redo),
      undoLabel: undo?.label,
      redoLabel: redo?.label
    };
  }

  async undoReviewHistory(id: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "undo");
  }

  async redoReviewHistory(id: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "redo");
  }

  async approveAnalysis(id: string): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysisResult = await client.query("SELECT active_item_ids,status FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (analysisResult.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const active = json<string[]>(analysisResult.rows[0].active_item_ids, []);
      if (analysisResult.rows[0].status !== "ready_for_review") throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
      if (active.length === 0) {
        const confirmed = await client.query("SELECT count(*)::int AS count FROM findings WHERE analysis_id=$1 AND review_status <> 'rejected'", [id]);
        if (Number(confirmed.rows[0].count) === 0) throw new PlanvisionError("SCOPE_UNCERTAIN", "A legenda da planta não foi associada ao catálogo. Revise antes de aprovar");
      }
      const pending = await client.query("SELECT count(*)::int AS count FROM findings WHERE analysis_id=$1 AND review_status='suggested' AND confidence <> 'alta'", [id]);
      if (Number(pending.rows[0].count) > 0) throw new PlanvisionError("REVIEW_REQUIRED", "Ainda há ocorrências que precisam de conferência");
      const pendingCandidates = await client.query("SELECT count(*)::int AS count FROM analysis_candidates WHERE analysis_id=$1 AND status IN ('unclassified','ambiguous')", [id]);
      if (Number(pendingCandidates.rows[0].count) > 0) throw new PlanvisionError("CANDIDATE_REVIEW_REQUIRED", "Ainda há candidatos visuais sem classificação ou com conflito");
      await client.query("UPDATE findings SET review_status='accepted',updated_at=$2 WHERE analysis_id=$1 AND review_status='suggested'", [id, now()]);
      await client.query("UPDATE analyses SET status='approved',progress_stage='Análise aprovada',requires_review=FALSE,approved_at=$2,updated_at=$2 WHERE id=$1", [id, now()]);
      await client.query("COMMIT");
      return (await this.getAnalysis(id))!;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[]): Promise<void> {
    for (const artifact of artifacts) {
      await this.pool.query(
        `INSERT INTO artifacts (id,analysis_id,kind,path,sha256) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (analysis_id,kind) DO UPDATE SET path=EXCLUDED.path,sha256=EXCLUDED.sha256,created_at=now()`,
        [randomUUID(), id, artifact.kind, artifact.path, artifact.sha256]
      );
    }
  }

  async getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined> {
    const result = await this.pool.query("SELECT path,sha256 FROM artifacts WHERE analysis_id=$1 AND kind=$2", [id, kind]);
    return result.rowCount === 0 ? undefined : { path: String(result.rows[0].path), sha256: String(result.rows[0].sha256) };
  }

  private async applyReviewHistory(id: string, direction: "undo" | "redo"): Promise<ReviewHistoryState> {
    if (!(await this.getAnalysis(id))) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT id,before_state,after_state
         FROM review_history
         WHERE analysis_id=$1 AND undone=$2
         ORDER BY id ${direction === "undo" ? "DESC" : "ASC"}
         LIMIT 1
         FOR UPDATE`,
        [id, direction === "redo"]
      );
      if (result.rowCount === 0) {
        throw new PlanvisionError("HISTORY_EMPTY", direction === "undo" ? "Não há ação para desfazer" : "Não há ação para refazer", 409);
      }
      const row = result.rows[0] as Record<string, unknown>;
      const snapshot = snapshotFromValue(direction === "undo" ? row.before_state : row.after_state);
      await this.restoreReviewSnapshot(client, id, snapshot);
      await client.query("UPDATE review_history SET undone=$3 WHERE analysis_id=$1 AND id=$2", [id, row.id, direction === "undo"]);
      await client.query("COMMIT");
      return this.getReviewHistory(id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async restoreReviewSnapshot(client: PoolClient, id: string, snapshot: ReviewSnapshot): Promise<void> {
    await client.query("DELETE FROM findings WHERE analysis_id=$1", [id]);
    await client.query("DELETE FROM analysis_candidates WHERE analysis_id=$1", [id]);
    for (const candidate of snapshot.candidates) {
      await client.query(
        `INSERT INTO analysis_candidates (id,analysis_id,page_id,candidate_id,bbox,context_bbox,status,evidence,alternatives,selected_item_id)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10)`,
        [candidate.id, id, candidate.sheetId, candidate.candidateId, JSON.stringify(candidate.bbox), JSON.stringify(candidate.contextBbox ?? null), candidate.status,
          JSON.stringify(candidate.evidence), JSON.stringify(candidate.alternatives), candidate.selectedItemId ?? null]
      );
    }
    for (const finding of snapshot.findings) {
      await client.query(
        `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9)`,
        [finding.id, id, finding.sheetId, finding.itemId, JSON.stringify(finding.bbox), finding.source, JSON.stringify(finding.evidence), finding.confidence, finding.reviewStatus]
      );
    }
    await client.query(
      `UPDATE analyses SET status=$2,progress_stage=$3,progress_percent=$4,requires_review=$5,approved_at=$6,updated_at=$7 WHERE id=$1`,
      [id, snapshot.status, snapshot.progressStage, snapshot.progressPercent, snapshot.requiresReview, snapshot.approvedAt ?? null, now()]
    );
  }
}
