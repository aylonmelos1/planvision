import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { catalogItemById } from "../catalog";
import { qualifiesForAutomaticApproval } from "../../domain/confidence";
import { PlanvisionError } from "../../domain/errors";
import { currentReviewWarnings } from "../../application/review-warnings";
import { toHumanReviewedOccurrenceExample, toHumanReviewedRejectionExample } from "../../domain/review-learning";
import { visualProfileFromCuratedText, parseVisualProfile } from "../../domain/visual-description";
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
  Evidence,
  Finding,
  PipelineOutput,
  ProgressUpdate,
  ReviewHistoryState,
  ReviewFeedbackDraft,
  ReviewFeedbackEvent,
  ReviewFeedbackFilter,
  DiscardReasonCode,
  HumanReviewedOccurrenceExample,
  HumanReviewedOccurrenceExampleQuery,
  HumanReviewedRejectionExample,
  HumanReviewedRejectionExampleQuery,
  ReviewSnapshot,
  ReviewTransaction,
  ReviewStatus,
  RuntimeSettingRecord,
  Sheet,
  SymbolLibraryInput,
  SymbolLibraryRecord,
  SymbolLibraryVersion,
  SymbolImageUpload,
  SymbolReferenceImage,
  UpdateCandidateInput,
  UpdateFindingInput
} from "../../domain/types";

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
    name: String(row.display_name || row.name || ""),
    originalName: String(row.name || ""),
    renamed: Boolean(row.display_name),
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
    reviewStatus: row.review_status as Finding["reviewStatus"],
    discardReasonCode: row.discard_reason_code ? String(row.discard_reason_code) as DiscardReasonCode : undefined,
    discardReasonNote: row.discard_reason_note ? String(row.discard_reason_note) : undefined
  };
}

function rowToDossierEvent(row: Record<string, unknown>): AnalysisDossierEvent {
  return {
    id: Number(row.id),
    analysisId: String(row.analysis_id),
    sequenceNumber: Number(row.sequence_number),
    eventType: row.event_type as AnalysisDossierEventType,
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : undefined,
    targetType: row.target_type ? row.target_type as AnalysisDossierEvent["targetType"] : undefined,
    targetId: row.target_id ? String(row.target_id) : undefined,
    payload: json<Record<string, unknown>>(row.payload, {}),
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function rowToAnalysisAiUsage(row: Record<string, unknown>): AnalysisAiUsageRecord {
  return {
    id: Number(row.id),
    analysisId: String(row.analysis_id),
    provider: String(row.provider),
    model: String(row.model),
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    latencyMs: Number(row.latency_ms),
    success: Boolean(row.success),
    fromCache: Boolean(row.from_cache),
    estimatedCostUsd: row.estimated_cost_usd === null ? null : Number(row.estimated_cost_usd),
    costStatus: String(row.cost_status) as AnalysisAiUsageRecord["costStatus"],
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function dossierEvidence(evidence: Evidence): Evidence {
  const { previewPath: _previewPath, ...safeEvidence } = evidence;
  return JSON.parse(JSON.stringify(safeEvidence)) as Evidence;
}

function dossierSnapshot(snapshot: ReviewSnapshot): ReviewSnapshot {
  return {
    ...snapshot,
    findings: snapshot.findings.map((finding) => ({ ...finding, evidence: dossierEvidence(finding.evidence) })),
    candidates: snapshot.candidates.map((candidate) => ({ ...candidate, evidence: dossierEvidence(candidate.evidence) }))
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
    selectedItemId: row.selected_item_id ? String(row.selected_item_id) : undefined,
    discardReasonCode: row.discard_reason_code ? String(row.discard_reason_code) as DiscardReasonCode : undefined,
    discardReasonNote: row.discard_reason_note ? String(row.discard_reason_note) : undefined
  };
}

function rowToReviewFeedback(row: Record<string, unknown>): ReviewFeedbackEvent {
  return {
    id: String(row.id),
    analysisId: String(row.analysis_id),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : undefined,
    historyId: row.history_id === null || row.history_id === undefined ? undefined : Number(row.history_id),
    action: row.action as ReviewFeedbackEvent["action"],
    targetType: row.target_type as ReviewFeedbackEvent["targetType"],
    targetId: String(row.target_id),
    sheetId: row.sheet_id ? String(row.sheet_id) : undefined,
    pageNumber: row.page_number === null || row.page_number === undefined ? undefined : Number(row.page_number),
    findingId: row.finding_id ? String(row.finding_id) : undefined,
    candidateId: row.candidate_id ? String(row.candidate_id) : undefined,
    label: row.label as ReviewFeedbackEvent["label"],
    proposedItemId: row.proposed_item_id ? String(row.proposed_item_id) : undefined,
    confirmedItemId: row.confirmed_item_id ? String(row.confirmed_item_id) : undefined,
    rejectedItemId: row.rejected_item_id ? String(row.rejected_item_id) : undefined,
    discardReasonCode: row.discard_reason_code ? String(row.discard_reason_code) as DiscardReasonCode : undefined,
    discardReasonNote: row.discard_reason_note ? String(row.discard_reason_note) : undefined,
    proposedBbox: json<ReviewFeedbackEvent["proposedBbox"]>(row.proposed_bbox, undefined),
    correctedBbox: json<ReviewFeedbackEvent["correctedBbox"]>(row.corrected_bbox, undefined),
    features: json<ReviewFeedbackEvent["features"]>(row.features, {}),
    catalogVersion: String(row.catalog_version),
    inputSha256: String(row.input_sha256),
    provider: row.provider ? String(row.provider) : undefined,
    modelChoice: row.model_choice ? String(row.model_choice) : undefined,
    modelConfidence: typeof row.model_confidence === "number" ? row.model_confidence : undefined,
    classSupport: typeof row.class_support === "number" ? row.class_support : undefined,
    effective: Boolean(row.effective),
    discarded: Boolean(row.discarded),
    createdAt: new Date(String(row.created_at)).toISOString()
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

function catalogItemFromRow(row: Record<string, unknown>): Catalog["items"][number] {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description || ""),
    visualDescription: row.visual_description ? String(row.visual_description) : undefined,
    visualProfile: parseVisualProfile(row.visual_profile)
      || visualProfileFromCuratedText(row.visual_description ? String(row.visual_description) : undefined),
    category: String(row.category),
    unit: String(row.unit),
    measurementType: row.measurement_type as Catalog["items"][number]["measurementType"],
    aliases: json<string[]>(row.aliases, []),
    referencePage: row.reference_page === null || row.reference_page === undefined ? undefined : Number(row.reference_page),
    origin: row.origin === "custom" ? "custom" : "it4",
    itemVersion: Number(row.item_version || 1),
    referenceImageIds: json<string[]>(row.reference_image_ids, [])
  };
}

function versionInputValues(input: SymbolLibraryInput): unknown[] {
  return [input.name, input.description, input.visualDescription || null,
    input.visualProfile ? JSON.stringify(input.visualProfile) : null,
    input.category, input.unit, input.measurementType, JSON.stringify(input.aliases), input.changeNote];
}

export class PostgresRepository implements AnalysisRepository {
  public constructor(public readonly pool: Pool, private readonly catalog: Catalog, private readonly transactionClient?: PoolClient) {}

  async initialize(migrationsPath = path.resolve(process.cwd(), "migrations")): Promise<void> {
    const migrationDirectory = path.extname(migrationsPath) === ".sql" ? path.dirname(migrationsPath) : migrationsPath;
    const migrationFiles = (await readdir(migrationDirectory))
      .filter((file) => /^\d+.*\.sql$/i.test(file))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    const requiredTables: Record<string, string[]> = {
      "001_initial.sql": ["analyses", "analysis_pages", "catalog_items", "findings", "analysis_candidates", "review_events", "review_history", "artifacts"],
      "002_review_learning.sql": ["review_feedback"],
      "003_symbol_library.sql": ["symbol_library_images", "symbol_library_versions", "symbol_library_catalog_releases", "symbol_library_state"],
      "004_review_example_lookup.sql": ["review_feedback_human_examples_idx"],
      "005_runtime_settings.sql": ["runtime_settings"],
      "007_user_access.sql": ["access_users", "access_sessions", "access_audit_events"],
      "008_review_discard_reasons.sql": ["review_feedback_discard_reason_idx"],
      "009_analysis_dossier_events.sql": ["analysis_dossier_events_order_idx"],
      "013_email_authentication.sql": ["auth_challenges", "auth_rate_limits", "access_users_email_normalized_uq"],
      "017_password_reset.sql": ["auth_challenges"],
      "016_totp_authentication.sql": ["access_totp_recovery_codes"],
      "015_analysis_execution_attempt.sql": ["analyses"],
      "019_analysis_storage_cleanup.sql": ["analysis_storage_cleanup"],
      "020_analysis_ai_usage.sql": ["analysis_ai_usage_analysis_created_idx"],
      "021_sheet_display_name.sql": ["analysis_pages"]
    };
    const migrationClient = await this.pool.connect();
    try {
      await migrationClient.query("SELECT pg_advisory_lock(hashtext($1)::bigint)", ["planvision:schema-migrations"]);
      await migrationClient.query("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      for (const file of migrationFiles) {
        const applied = await migrationClient.query("SELECT 1 FROM schema_migrations WHERE version=$1", [file]);
        if (applied.rowCount) {
          const tables = requiredTables[file] || [];
          const missing = tables.length
            ? await migrationClient.query("SELECT name FROM unnest($1::text[]) AS required(name) WHERE to_regclass(name) IS NULL", [tables])
            : { rowCount: 0 };
          if (!missing.rowCount) continue;
        }
        await migrationClient.query("BEGIN");
        try {
          await migrationClient.query(await readFile(path.join(migrationDirectory, file), "utf8"));
          await migrationClient.query("INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT (version) DO NOTHING", [file]);
          await migrationClient.query("COMMIT");
        } catch (error) {
          await migrationClient.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      await migrationClient.query("SELECT pg_advisory_unlock(hashtext($1)::bigint)", ["planvision:schema-migrations"]).catch(() => undefined);
      migrationClient.release();
    }
    // Multiple API/worker processes can cold-start together. Serialize and
    // transact the data bootstrap as one unit so they cannot both create the
    // same initial item version or publish duplicate seed releases. The
    // transaction also keeps the previous behavior: rows that already have a
    // version are left untouched, including administrator edits and inactive
    // items.
    const catalogClient = await this.pool.connect();
    try {
      await catalogClient.query("BEGIN");
      await catalogClient.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["planvision:catalog-bootstrap"]);

      let seededCatalogChanged = false;
      for (const item of this.catalog.items) {
        const inserted = await catalogClient.query(
          `INSERT INTO catalog_items (id,catalog_version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,reference_page,origin,item_version,reference_image_ids)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11,$12,1,'[]'::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [item.id, this.catalog.version, item.name, item.description || "", item.visualDescription || null,
            item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit,
            item.measurementType, JSON.stringify(item.aliases), item.referencePage, item.origin || "it4"]
        );
        if (inserted.rowCount) seededCatalogChanged = true;
        const hasVersion = await catalogClient.query("SELECT 1 FROM symbol_library_versions WHERE item_id=$1 LIMIT 1", [item.id]);
        if (hasVersion.rowCount === 0) {
          // Existing catalog rows predate versioning. Seed their first immutable
          // version from the curated JSON once; later startups never overwrite
          // administrator edits or re-enable archived items.
          const stored = await catalogClient.query("SELECT active,created_at FROM catalog_items WHERE id=$1", [item.id]);
          await catalogClient.query(
            `UPDATE catalog_items SET catalog_version=$2,name=$3,description=$4,visual_description=$5,visual_profile=$6::jsonb,category=$7,unit=$8,
               measurement_type=$9,aliases=$10::jsonb,reference_page=$11,origin=$12,item_version=1,updated_at=now()
             WHERE id=$1`,
            [item.id, this.catalog.version, item.name, item.description || "", item.visualDescription || null,
              item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit,
              item.measurementType, JSON.stringify(item.aliases), item.referencePage, item.origin || "it4"]
          );
          await catalogClient.query(
            `INSERT INTO symbol_library_versions(item_id,version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,reference_page,reference_image_ids,change_note,created_at)
             VALUES ($1,1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,'[]'::jsonb,'Versão inicial importada do catálogo curado',$11)`,
            [item.id, item.name, item.description || "", item.visualDescription || null,
              item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit, item.measurementType,
              JSON.stringify(item.aliases), item.referencePage, stored.rows[0]?.created_at || now()]
          );
          seededCatalogChanged = true;
        }
        if (item.visualProfile) {
          const backfilled = await catalogClient.query(
            `UPDATE catalog_items SET visual_profile=$2::jsonb,catalog_version=$3
             WHERE id=$1 AND visual_profile IS NULL AND origin='it4' AND item_version=1`,
            [item.id, JSON.stringify(item.visualProfile), this.catalog.version]
          );
          if (backfilled.rowCount) {
            await catalogClient.query(
              `UPDATE symbol_library_versions SET visual_profile=$2::jsonb
               WHERE item_id=$1 AND version=1 AND visual_profile IS NULL`,
              [item.id, JSON.stringify(item.visualProfile)]
            );
            seededCatalogChanged = true;
          }
        }
      }
      const [release, current] = await Promise.all([
        catalogClient.query("SELECT 1 FROM symbol_library_catalog_releases LIMIT 1"),
        catalogClient.query("SELECT 1 FROM symbol_library_state WHERE singleton=TRUE")
      ]);
      if (current.rowCount === 0 || seededCatalogChanged) {
        const version = release.rowCount === 0
          ? this.catalog.version
          : "it4-seed-" + this.catalog.version + "-" + Date.now() + "-" + randomUUID().slice(0, 8);
        await this.createCatalogRelease(catalogClient, version, this.catalog.source);
      }
      await catalogClient.query("COMMIT");
    } catch (error) {
      await catalogClient.query("ROLLBACK");
      throw error;
    } finally {
      catalogClient.release();
    }
  }

  async listRuntimeSettings(): Promise<RuntimeSettingRecord[]> {
    const result = await this.pool.query(
      `SELECT setting_key,value_json,secret_ciphertext,secret_iv,secret_auth_tag,secret_cleared,updated_at
       FROM runtime_settings ORDER BY setting_key`
    );
    return result.rows.map((row) => {
      const hasCiphertext = row.secret_ciphertext !== null;
      return {
        key: String(row.setting_key),
        value: row.value_json === null ? undefined : row.value_json,
        encryptedSecret: hasCiphertext ? {
          ciphertext: row.secret_ciphertext as Buffer,
          iv: row.secret_iv as Buffer,
          authTag: row.secret_auth_tag as Buffer
        } : undefined,
        secretCleared: Boolean(row.secret_cleared),
        updatedAt: new Date(String(row.updated_at)).toISOString()
      };
    });
  }

  async recordAnalysisAiUsage(analysisId: string, usage: AnalysisAiUsageInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO analysis_ai_usage
       (analysis_id,provider,model,input_tokens,output_tokens,latency_ms,success,from_cache,estimated_cost_usd,cost_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [analysisId, usage.provider, usage.model, usage.inputTokens, usage.outputTokens, usage.latencyMs,
        usage.success, usage.fromCache, usage.estimatedCostUsd, usage.costStatus]
    );
  }

  async listAnalysisAiUsage(analysisId: string): Promise<AnalysisAiUsageRecord[]> {
    const result = await this.pool.query("SELECT * FROM analysis_ai_usage WHERE analysis_id=$1 ORDER BY created_at,id", [analysisId]);
    return result.rows.map((row) => rowToAnalysisAiUsage(row));
  }

  async listAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsageRecord[]> {
    const result = await this.pool.query(
      "SELECT * FROM analysis_ai_usage WHERE created_at >= $1 AND created_at < $2 ORDER BY created_at,id",
      [from, to]
    );
    return result.rows.map((row) => rowToAnalysisAiUsage(row));
  }

  async summarizeAnalysisAiUsageBetween(from: string, to: string): Promise<AnalysisAiUsagePeriodSummary> {
    const result = await this.pool.query(
      `WITH filtered AS (
         SELECT analysis_id,provider,model,input_tokens,output_tokens,latency_ms,success,from_cache,estimated_cost_usd,cost_status
         FROM analysis_ai_usage WHERE created_at >= $1 AND created_at < $2
       ), totals AS (
         SELECT COUNT(DISTINCT analysis_id)::int AS period_analyses FROM filtered
       )
       SELECT totals.period_analyses, grouped.* FROM totals
       LEFT JOIN (
         SELECT provider,model,success,from_cache,cost_status,
           COUNT(*)::int AS calls,
           COUNT(DISTINCT analysis_id)::int AS group_analyses,
           CASE WHEN COUNT(input_tokens)=COUNT(*) THEN SUM(input_tokens)::bigint ELSE NULL END AS input_tokens,
           CASE WHEN COUNT(output_tokens)=COUNT(*) THEN SUM(output_tokens)::bigint ELSE NULL END AS output_tokens,
           COUNT(*) FILTER (WHERE input_tokens IS NULL OR output_tokens IS NULL)::int AS unknown_token_calls,
           SUM(latency_ms)::bigint AS latency_ms,
           CASE WHEN BOOL_AND(estimated_cost_usd IS NOT NULL) THEN SUM(estimated_cost_usd) ELSE NULL END AS estimated_cost_usd
         FROM filtered
         GROUP BY provider,model,success,from_cache,cost_status
       ) grouped ON TRUE
       ORDER BY grouped.provider,grouped.model,grouped.success,grouped.from_cache,grouped.cost_status`,
      [from, to]
    );
    const numberValue = (value: unknown): number => Number(value ?? 0);
    const groups = result.rows.filter((row) => row.provider !== null && row.provider !== undefined).map((row) => ({
      provider: String(row.provider),
      model: String(row.model),
      status: row.success ? "success" as const : "failure" as const,
      fromCache: Boolean(row.from_cache),
      costStatus: String(row.cost_status) as AnalysisAiUsagePeriodSummary["groups"][number]["costStatus"],
      calls: numberValue(row.calls),
      analyses: numberValue(row.group_analyses),
      inputTokens: row.input_tokens === null ? null : numberValue(row.input_tokens),
      outputTokens: row.output_tokens === null ? null : numberValue(row.output_tokens),
      unknownTokenCalls: numberValue(row.unknown_token_calls),
      latencyMs: numberValue(row.latency_ms),
      estimatedCostUsd: row.estimated_cost_usd === null ? null : numberValue(row.estimated_cost_usd)
    }));
    return { analyses: numberValue(result.rows[0]?.period_analyses), groups };
  }

  async saveRuntimeSettings(settings: RuntimeSettingRecord[], resetKeys: string[] = []): Promise<void> {
    if (settings.length === 0 && resetKeys.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const setting of settings) {
        const encrypted = setting.encryptedSecret;
        await client.query(
          `INSERT INTO runtime_settings(setting_key,value_json,secret_ciphertext,secret_iv,secret_auth_tag,secret_cleared)
           VALUES ($1,$2::jsonb,$3,$4,$5,$6)
           ON CONFLICT (setting_key) DO UPDATE SET value_json=EXCLUDED.value_json,
             secret_ciphertext=EXCLUDED.secret_ciphertext,secret_iv=EXCLUDED.secret_iv,
             secret_auth_tag=EXCLUDED.secret_auth_tag,secret_cleared=EXCLUDED.secret_cleared,updated_at=now()`,
          [setting.key, setting.value === undefined ? null : JSON.stringify(setting.value),
            encrypted?.ciphertext || null, encrypted?.iv || null, encrypted?.authTag || null, setting.secretCleared]
        );
      }
      if (resetKeys.length) await client.query("DELETE FROM runtime_settings WHERE setting_key=ANY($1::text[])", [resetKeys]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getCurrentCatalog(): Promise<Catalog> {
    const result = await this.pool.query(
      `SELECT r.version,r.source,r.items FROM symbol_library_state s
       JOIN symbol_library_catalog_releases r ON r.version=s.current_version WHERE s.singleton=TRUE`
    );
    if (result.rowCount === 0) return this.catalog;
    return this.catalogFromRelease(result.rows[0] as Record<string, unknown>);
  }

  async getCatalogForAnalysis(id: string): Promise<Catalog> {
    const analysis = await this.pool.query("SELECT catalog_version FROM analyses WHERE id=$1", [id]);
    if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const version = String(analysis.rows[0].catalog_version);
    const result = await this.pool.query("SELECT version,source,items FROM symbol_library_catalog_releases WHERE version=$1", [version]);
    if (result.rowCount === 0) return this.catalog;
    return this.catalogFromRelease(result.rows[0] as Record<string, unknown>);
  }

  async getSymbolLibrary(includeInactive = false): Promise<SymbolLibraryRecord[]> {
    const rows = await this.pool.query(
      `SELECT * FROM catalog_items ${includeInactive ? "" : "WHERE active=TRUE"} ORDER BY active DESC,category,name,id`
    );
    const ids = rows.rows.flatMap((row: Record<string, unknown>) => json<string[]>(row.reference_image_ids, []));
    const imageRows = ids.length
      ? await this.pool.query("SELECT id,filename,media_type,caption,sha256 FROM symbol_library_images WHERE id=ANY($1::uuid[])", [ids])
      : { rows: [] as Array<Record<string, unknown>> };
    const imagesById = new Map(imageRows.rows.map((row: Record<string, unknown>) => [String(row.id), {
      id: String(row.id), filename: String(row.filename), mediaType: String(row.media_type) as SymbolReferenceImage["mediaType"],
      caption: String(row.caption || ""), sha256: String(row.sha256)
    }] as const));
    return rows.rows.map((row: Record<string, unknown>) => {
      const origin = row.origin === "custom" ? "custom" as const : "it4" as const;
      const itemVersion = Number(row.item_version || 1);
      return {
        ...catalogItemFromRow(row),
        origin,
        itemVersion,
        provenance: origin === "it4"
          ? itemVersion > 1 ? "it4_seed_edited" as const : "it4_seed_original" as const
          : itemVersion > 1 ? "custom_edited" as const : "custom_original" as const,
        active: Boolean(row.active),
        createdAt: new Date(String(row.created_at)).toISOString(),
        updatedAt: new Date(String(row.updated_at)).toISOString(),
        referenceImages: json<string[]>(row.reference_image_ids, []).flatMap((imageId) => {
          const image = imagesById.get(imageId);
          return image ? [image] : [];
        })
      };
    });
  }

  async getSymbolLibraryVersions(itemId: string): Promise<SymbolLibraryVersion[]> {
    const result = await this.pool.query(
      `SELECT * FROM symbol_library_versions WHERE item_id=$1 ORDER BY version DESC`, [itemId]
    );
    if (result.rowCount === 0) {
      const exists = await this.pool.query("SELECT 1 FROM catalog_items WHERE id=$1", [itemId]);
      if (exists.rowCount === 0) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo não encontrado", 404);
    }
    return result.rows.map((row: Record<string, unknown>) => ({
      itemId: String(row.item_id), version: Number(row.version), name: String(row.name), description: String(row.description || ""),
      visualDescription: row.visual_description ? String(row.visual_description) : undefined,
      visualProfile: parseVisualProfile(row.visual_profile)
        || visualProfileFromCuratedText(row.visual_description ? String(row.visual_description) : undefined),
      category: String(row.category),
      unit: String(row.unit), measurementType: row.measurement_type as SymbolLibraryVersion["measurementType"],
      aliases: json<string[]>(row.aliases, []), referencePage: row.reference_page === null ? undefined : Number(row.reference_page),
      referenceImageIds: json<string[]>(row.reference_image_ids, []), changeNote: String(row.change_note || ""),
      createdAt: new Date(String(row.created_at)).toISOString()
    }));
  }

  async createSymbolLibraryItem(input: SymbolLibraryInput, images: SymbolImageUpload[]): Promise<SymbolLibraryRecord> {
    const ownsTransaction = !this.transactionClient;
    const client = this.transactionClient || await this.pool.connect();
    const itemId = `sym_${randomUUID()}`;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const created = await client.query(
        `INSERT INTO catalog_items(id,catalog_version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,origin,item_version,active)
         VALUES ($1,'symbol-library',$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,'custom',1,TRUE) RETURNING *`,
        [itemId, ...versionInputValues(input).slice(0, 8)]
      );
      const imageIds = await this.insertSymbolImages(client, itemId, images);
      await client.query("UPDATE catalog_items SET reference_image_ids=$2::jsonb WHERE id=$1", [itemId, JSON.stringify(imageIds)]);
      const item = created.rows[0] as Record<string, unknown>;
      await this.insertSymbolVersion(client, itemId, 1, input, imageIds);
      await this.createCatalogRelease(client, `symbol-library-${Date.now()}-${randomUUID().slice(0, 8)}`, "Biblioteca de símbolos");
      if (ownsTransaction) await client.query("COMMIT");
      return (await this.getSymbolLibrary(true)).find((entry) => entry.id === itemId)!;
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK");
      throw error;
    } finally { if (ownsTransaction) client.release(); }
  }

  async addSymbolToAnalysisCatalog(analysisId: string, itemId: string): Promise<void> {
    const ownsTransaction = !this.transactionClient;
    const client = this.transactionClient || await this.pool.connect();
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const analysis = await client.query("SELECT catalog_version FROM analyses WHERE id=$1 FOR UPDATE", [analysisId]);
      if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const activeItem = await client.query("SELECT * FROM catalog_items WHERE id=$1 AND active=TRUE", [itemId]);
      if (activeItem.rowCount === 0) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo ativo não encontrado", 404);

      const currentVersion = String(analysis.rows[0].catalog_version);
      const release = await client.query("SELECT version,source,items FROM symbol_library_catalog_releases WHERE version=$1", [currentVersion]);
      if (release.rowCount === 0) throw new PlanvisionError("CATALOG_SNAPSHOT_NOT_FOUND", "A versão da biblioteca desta análise não foi encontrada", 409);
      const items = json<Catalog["items"]>(release.rows[0].items, []);
      if (items.some((item) => item.id === itemId)) {
        if (ownsTransaction) await client.query("COMMIT");
        return;
      }

      const version = `analysis-${analysisId}-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const extendedItems = [...items, catalogItemFromRow(activeItem.rows[0] as Record<string, unknown>)];
      await client.query(
        "INSERT INTO symbol_library_catalog_releases(version,source,items) VALUES ($1,$2,$3::jsonb)",
        [version, `Revisão humana da análise ${analysisId}`, JSON.stringify(extendedItems)]
      );
      await client.query("UPDATE analyses SET catalog_version=$2,updated_at=$3 WHERE id=$1", [analysisId, version, now()]);
      if (ownsTransaction) await client.query("COMMIT");
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK");
      throw error;
    } finally { if (ownsTransaction) client.release(); }
  }

  async updateSymbolLibraryItem(itemId: string, input: SymbolLibraryInput, images: SymbolImageUpload[]): Promise<SymbolLibraryRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query("SELECT * FROM catalog_items WHERE id=$1 FOR UPDATE", [itemId]);
      if (found.rowCount === 0) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo não encontrado", 404);
      const current = found.rows[0] as Record<string, unknown>;
      const nextVersion = Number(current.item_version || 1) + 1;
      const oldImageIds = json<string[]>(current.reference_image_ids, []);
      const removed = new Set(input.removeImageIds || []);
      const imageIds = [...oldImageIds.filter((id) => !removed.has(id)), ...await this.insertSymbolImages(client, itemId, images)];
      await client.query(
        `UPDATE catalog_items SET catalog_version='symbol-library',name=$2,description=$3,visual_description=$4,visual_profile=$5::jsonb,category=$6,unit=$7,
         measurement_type=$8,aliases=$9::jsonb,item_version=$10,reference_image_ids=$11::jsonb,updated_at=now() WHERE id=$1`,
        [itemId, ...versionInputValues(input).slice(0, 8), nextVersion, JSON.stringify(imageIds)]
      );
      await this.insertSymbolVersion(client, itemId, nextVersion, input, imageIds);
      await this.createCatalogRelease(client, `symbol-library-${Date.now()}-${randomUUID().slice(0, 8)}`, "Biblioteca de símbolos");
      await client.query("COMMIT");
      return (await this.getSymbolLibrary(true)).find((entry) => entry.id === itemId)!;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async setSymbolLibraryItemActive(itemId: string, active: boolean): Promise<SymbolLibraryRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query("UPDATE catalog_items SET active=$2,updated_at=now() WHERE id=$1 RETURNING id", [itemId, active]);
      if (updated.rowCount === 0) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo não encontrado", 404);
      await this.createCatalogRelease(client, `symbol-library-${Date.now()}-${randomUUID().slice(0, 8)}`, "Biblioteca de símbolos");
      await client.query("COMMIT");
      return (await this.getSymbolLibrary(true)).find((entry) => entry.id === itemId)!;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async getSymbolLibraryImage(imageId: string): Promise<SymbolReferenceImage & { bytes: Uint8Array }> {
    const result = await this.pool.query("SELECT id,filename,media_type,caption,sha256,image_data FROM symbol_library_images WHERE id=$1", [imageId]);
    if (result.rowCount === 0) throw new PlanvisionError("SYMBOL_IMAGE_NOT_FOUND", "Imagem de referência não encontrada", 404);
    const row = result.rows[0] as Record<string, unknown>;
    return {
      id: String(row.id), filename: String(row.filename), mediaType: String(row.media_type) as SymbolReferenceImage["mediaType"],
      caption: String(row.caption || ""), sha256: String(row.sha256), bytes: row.image_data as Uint8Array
    };
  }

  async getSymbolReferenceImages(imageIds: string[]): Promise<SymbolReferenceImage[]> {
    const ids = [...new Set(imageIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (!ids.length) return [];
    const result = await this.pool.query("SELECT id,filename,media_type,caption,sha256,image_data FROM symbol_library_images WHERE id=ANY($1::uuid[])", [ids]);
    return result.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id), filename: String(row.filename), mediaType: String(row.media_type) as SymbolReferenceImage["mediaType"],
      caption: String(row.caption || ""), sha256: String(row.sha256), dataBase64: Buffer.from(row.image_data as Uint8Array).toString("base64")
    }));
  }

  private async insertSymbolImages(client: PoolClient, itemId: string, images: SymbolImageUpload[]): Promise<string[]> {
    const ids: string[] = [];
    for (const image of images) {
      const id = randomUUID();
      const bytes = Buffer.from(image.bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await client.query(
        `INSERT INTO symbol_library_images(id,item_id,filename,media_type,caption,sha256,image_data) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, itemId, path.basename(image.filename).slice(0, 180), image.mediaType, image.caption || "", sha256, bytes]
      );
      ids.push(id);
    }
    return ids;
  }

  private async insertSymbolVersion(client: PoolClient, itemId: string, version: number, input: SymbolLibraryInput, imageIds: string[]): Promise<void> {
    await client.query(
      `INSERT INTO symbol_library_versions(item_id,version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,reference_image_ids,change_note)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11::jsonb,$12)`,
      [itemId, version, input.name, input.description, input.visualDescription || null,
        input.visualProfile ? JSON.stringify(input.visualProfile) : null, input.category, input.unit,
        input.measurementType, JSON.stringify(input.aliases), JSON.stringify(imageIds), input.changeNote]
    );
  }

  private async createCatalogRelease(client: Pool | PoolClient, version: string, source: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["planvision:symbol-library-release"]);
    const rows = await client.query("SELECT * FROM catalog_items WHERE active=TRUE ORDER BY category,name,id");
    const items = rows.rows.map((row: Record<string, unknown>) => catalogItemFromRow(row));
    await client.query(
      "INSERT INTO symbol_library_catalog_releases(version,source,items) VALUES ($1,$2,$3::jsonb)",
      [version, source, JSON.stringify(items)]
    );
    await client.query(
      `INSERT INTO symbol_library_state(singleton,current_version) VALUES (TRUE,$1)
       ON CONFLICT (singleton) DO UPDATE SET current_version=EXCLUDED.current_version,updated_at=now()`,
      [version]
    );
  }

  private catalogFromRelease(row: Record<string, unknown>): Catalog {
    return {
      version: String(row.version),
      source: String(row.source),
      items: json<Catalog["items"]>(row.items, [])
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async appendDossierEvent(
    client: PoolClient,
    analysisId: string,
    eventType: AnalysisDossierEventType,
    payload: Record<string, unknown>,
    actorUserId?: string,
    targetType?: AnalysisDossierEvent["targetType"],
    targetId?: string
  ): Promise<void> {
    const analysis = await client.query("SELECT id FROM analyses WHERE id=$1 FOR UPDATE", [analysisId]);
    if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const sequence = await client.query("SELECT COALESCE(MAX(sequence_number),0)::int+1 AS next FROM analysis_dossier_events WHERE analysis_id=$1", [analysisId]);
    await client.query(
      `INSERT INTO analysis_dossier_events(analysis_id,sequence_number,event_type,actor_user_id,target_type,target_id,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [analysisId, Number(sequence.rows[0].next), eventType, actorUserId ?? null, targetType ?? null, targetId ?? null, JSON.stringify(payload)]
    );
  }

  async createAnalysis(input: CreateAnalysisInput): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO analyses (id, owner_user_id, name, original_filename, input_sha256, status, progress_stage, progress_percent, requires_review, catalog_version)
         VALUES ($1,$2,$3,$4,$5,'queued','Aguardando análise',0,TRUE,$6)`,
        [input.id, input.ownerUserId || null, input.name, input.originalFilename, input.inputSha256, input.catalogVersion]
      );
      await this.appendDossierEvent(client, input.id, "analysis_created", {
        name: input.name,
        originalFilename: input.originalFilename,
        inputSha256: input.inputSha256,
        catalogVersion: input.catalogVersion,
        ownerUserId: input.ownerUserId || null
      }, input.ownerUserId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return (await this.getAnalysis(input.id))!;
  }

  async listAnalyses(options: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<AnalysisRecord[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)));
    const offset = Math.max(0, Math.floor(options.offset || 0));
    const values: unknown[] = [];
    const where: string[] = [];
    if (options.ownerUserId !== undefined) { values.push(options.ownerUserId); where.push(`owner_user_id=$${values.length}`); }
    else if (options.ownerUserIds !== undefined) { values.push(options.ownerUserIds); where.push(`owner_user_id=ANY($${values.length}::uuid[])`); }
    if (options.status) { values.push(options.status); where.push(`status=$${values.length}`); }
    if (options.search?.trim()) { values.push(`%${options.search.trim()}%`); where.push(`(name ILIKE $${values.length} OR original_filename ILIKE $${values.length})`); }
    values.push(limit, offset);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const result = await this.pool.query(
      `SELECT id FROM analyses ${whereSql} ORDER BY created_at DESC,id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );
    const records = await Promise.all(result.rows.map((row) => this.getAnalysis(String((row as Record<string, unknown>).id))));
    return records.filter((record): record is AnalysisRecord => Boolean(record));
  }

  async listAnalysesPage(options: { ownerUserId?: string; ownerUserIds?: string[]; limit?: number; offset?: number; cursor?: { id: string }; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<{ analyses: AnalysisRecord[]; hasMore: boolean; nextCursor?: { id: string } }> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)));
    const offset = Math.max(0, Math.floor(options.offset || 0));
    const values: unknown[] = [];
    const where: string[] = [];
    let cursorScope: string | undefined;
    if (options.ownerUserId !== undefined) {
      values.push(options.ownerUserId);
      where.push(`owner_user_id=$${values.length}`);
      cursorScope = `cursor_analysis.owner_user_id=$${values.length}`;
    } else if (options.ownerUserIds !== undefined) {
      values.push(options.ownerUserIds);
      where.push(`owner_user_id=ANY($${values.length}::uuid[])`);
      cursorScope = `cursor_analysis.owner_user_id=ANY($${values.length}::uuid[])`;
    }
    if (options.status) { values.push(options.status); where.push(`status=$${values.length}`); }
    if (options.search?.trim()) { values.push(`%${options.search.trim()}%`); where.push(`(name ILIKE $${values.length} OR original_filename ILIKE $${values.length})`); }
    if (options.cursor) {
      values.push(options.cursor.id);
      const idParam = values.length;
      where.push(`(created_at,id)<(SELECT cursor_analysis.created_at,cursor_analysis.id FROM analyses cursor_analysis WHERE cursor_analysis.id=$${idParam}::uuid${cursorScope ? ` AND ${cursorScope}` : ""})`);
    }
    values.push(limit + 1);
    const limitParam = values.length;
    values.push(offset);
    const offsetParam = values.length;
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const result = await this.pool.query(
      `SELECT id FROM analyses ${whereSql} ORDER BY created_at DESC,id DESC LIMIT $${limitParam} OFFSET $${offsetParam}`,
      values
    );
    const pageRows = result.rows.slice(0, limit) as Array<Record<string, unknown>>;
    const records = await Promise.all(pageRows.map((row) => this.getAnalysis(String(row.id))));
    const analyses = records.filter((record): record is AnalysisRecord => Boolean(record));
    const last = pageRows[pageRows.length - 1];
    const hasMore = result.rows.length > limit;
    return {
      analyses,
      hasMore,
      ...(hasMore && last ? { nextCursor: { id: String(last.id) } } : {})
    };
  }

  async countAnalyses(options: { ownerUserId?: string; ownerUserIds?: string[]; search?: string; status?: AnalysisRecord["status"] } = {}): Promise<number> {
    const values: unknown[] = [];
    const where: string[] = [];
    if (options.ownerUserId !== undefined) { values.push(options.ownerUserId); where.push(`owner_user_id=$${values.length}`); }
    else if (options.ownerUserIds !== undefined) { values.push(options.ownerUserIds); where.push(`owner_user_id=ANY($${values.length}::uuid[])`); }
    if (options.status) { values.push(options.status); where.push(`status=$${values.length}`); }
    if (options.search?.trim()) { values.push(`%${options.search.trim()}%`); where.push(`(name ILIKE $${values.length} OR original_filename ILIKE $${values.length})`); }
    const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    const result = await this.pool.query(`SELECT count(*)::int AS total FROM analyses${whereSql}`, values);
    return Number(result.rows[0]?.total || 0);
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
      executionAttempt: Number(row.execution_attempt || 0),
      ownerUserId: row.owner_user_id ? String(row.owner_user_id) : undefined,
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

  async updateAnalysisName(id: string, name: string, actorUserId?: string): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT name FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (existing.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const previousName = String(existing.rows[0].name);
      await client.query("UPDATE analyses SET name=$2,updated_at=now() WHERE id=$1", [id, name]);
      await this.appendDossierEvent(client, id, "analysis_metadata_updated", { field: "name", previousValue: previousName, value: name }, actorUserId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return (await this.getAnalysis(id))!;
  }

  async deleteAnalysis(id: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT status FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (existing.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (["queued", "inspecting", "detecting", "validating"].includes(String(existing.rows[0].status))) {
        throw new PlanvisionError("ANALYSIS_IN_PROGRESS", "Uma análise em andamento não pode ser excluída", 409);
      }
      // Keep a durable cleanup intent in the same transaction as the cascade.
      // If filesystem cleanup or the process fails after COMMIT, the API retries
      // the job on startup and periodically without leaving untracked files.
      await client.query(
        "INSERT INTO analysis_storage_cleanup (analysis_id) VALUES ($1) ON CONFLICT (analysis_id) DO NOTHING",
        [id]
      );
      await client.query("DELETE FROM analyses WHERE id=$1", [id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listPendingAnalysisStorageCleanup(): Promise<string[]> {
    const result = await this.pool.query("SELECT analysis_id FROM analysis_storage_cleanup ORDER BY created_at, analysis_id");
    return result.rows.map((row) => String(row.analysis_id));
  }

  async completeAnalysisStorageCleanup(id: string): Promise<void> {
    await this.pool.query("DELETE FROM analysis_storage_cleanup WHERE analysis_id=$1", [id]);
  }

  async updateProgress(id: string, update: ProgressUpdate, executionAttempt?: number): Promise<void> {
    const result = await this.pool.query(
      `UPDATE analyses SET status=$2, progress_stage=$3, progress_percent=$4,
       requires_review=COALESCE($5, requires_review), updated_at=$6
       WHERE id=$1 AND status IN ('queued','inspecting','detecting','validating')
       AND ($7::integer IS NULL OR execution_attempt=$7)`,
      [id, update.status, update.stage, update.percent, update.requiresReview ?? null, now(), executionAttempt ?? null]
    );
    if (result.rowCount === 0) {
      const current = await this.pool.query("SELECT execution_attempt FROM analyses WHERE id=$1", [id]);
      if (!current.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (executionAttempt !== undefined && Number(current.rows[0].execution_attempt || 0) !== executionAttempt) {
        throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
      }
      throw new PlanvisionError("ANALYSIS_EXECUTION_NOT_ACTIVE", "A análise não está em uma etapa de processamento", 409);
    }
  }

  async failAnalysis(id: string, code: string, message: string, executionAttempt?: number): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const previousProgress = await client.query("SELECT status, execution_attempt, progress_stage, progress_percent FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (!previousProgress.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (executionAttempt !== undefined && Number(previousProgress.rows[0].execution_attempt || 0) !== executionAttempt) {
        await client.query("COMMIT");
        return false;
      }
      const currentStatus = String(previousProgress.rows[0].status);
      const processing = ["queued", "inspecting", "detecting", "validating"].includes(currentStatus);
      const reportFailure = executionAttempt !== undefined && currentStatus === "ready_for_review";
      if (!processing && !reportFailure) {
        await client.query("COMMIT");
        return false;
      }
      const result = await client.query(
        `UPDATE analyses SET status='failed', progress_stage='A análise não foi concluída', progress_percent=LEAST(progress_percent,99),
         error_code=$2, error_message=$3, updated_at=$4 WHERE id=$1
         AND (status IN ('queued','inspecting','detecting','validating') OR ($5::integer IS NOT NULL AND status='ready_for_review'))
         AND ($5::integer IS NULL OR execution_attempt=$5)`, [id, code, message, now(), executionAttempt ?? null]
      );
      if (!result.rowCount) {
        await client.query("COMMIT");
        return false;
      }
      await this.appendDossierEvent(client, id, "analysis_failed", {
        code,
        failedAtStage: String(previousProgress.rows[0].progress_stage || ""),
        lastProgressPercent: Number(previousProgress.rows[0].progress_percent || 0)
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async requestAnalysisRetry(id: string, actorUserId?: string): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT status,execution_attempt,error_code,progress_stage,progress_percent FROM analyses WHERE id=$1 FOR UPDATE",
        [id]
      );
      if (!previous.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (String(previous.rows[0].status) !== "failed") {
        throw new PlanvisionError("ANALYSIS_RETRY_NOT_ALLOWED", "Somente uma análise com falha pode ser reprocessada", 409);
      }
      const retries = await client.query(
        "SELECT COUNT(*)::int AS total FROM analysis_dossier_events WHERE analysis_id=$1 AND event_type='analysis_retry_requested'",
        [id]
      );
      const retryNumber = Number(previous.rows[0].execution_attempt || retries.rows[0]?.total || 0) + 1;
      const result = await client.query(
        `UPDATE analyses SET status='queued', progress_stage='Aguardando reprocessamento', progress_percent=0,
         requires_review=TRUE, error_code=NULL, error_message=NULL, approved_at=NULL,
         execution_attempt=$2, updated_at=$3 WHERE id=$1`,
        [id, retryNumber, now()]
      );
      if (!result.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      await client.query("DELETE FROM artifacts WHERE analysis_id=$1", [id]);
      await this.appendDossierEvent(client, id, "analysis_retry_requested", {
        retryNumber,
        previousErrorCode: previous.rows[0].error_code || null,
        previousProgressStage: String(previous.rows[0].progress_stage || ""),
        previousProgressPercent: Number(previous.rows[0].progress_percent || 0)
      }, actorUserId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    return analysis;
  }

  async savePipelineOutput(id: string, output: PipelineOutput, executionAttempt?: number): Promise<void> {
    const analysisCatalog = await this.getCatalogForAnalysis(id);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
    const pageIds = new Map<number, string>();
      const execution = await client.query("SELECT status,execution_attempt FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (!execution.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (executionAttempt !== undefined && Number(execution.rows[0].execution_attempt || 0) !== executionAttempt) {
        throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
      }
      if (!["queued", "inspecting", "detecting", "validating"].includes(String(execution.rows[0].status))) {
        throw new PlanvisionError("ANALYSIS_EXECUTION_NOT_ACTIVE", "A análise não está em uma etapa de processamento", 409);
      }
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
        if (candidate.selectedItemId) catalogItemById(analysisCatalog, candidate.selectedItemId);
        for (const alternative of candidate.alternatives) catalogItemById(analysisCatalog, alternative.itemId);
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
        catalogItemById(analysisCatalog, finding.itemId);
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
      await this.appendDossierEvent(client, id, "pipeline_result_recorded", {
        provider: output.provider,
        provenance: output.provenance || null,
        inputSha256: (await client.query("SELECT input_sha256 FROM analyses WHERE id=$1", [id])).rows[0]?.input_sha256,
        catalogVersion: analysisCatalog.version,
        activeItemIds: [...new Set(output.activeItemIds)],
        warnings: [...new Set(output.warnings)],
        sheets: output.pages.map(({ pageNumber, sheetType, name, widthPt, heightPt, rotation, countRegion, excludedRegions, layoutPageType, layoutConfidence, scopeApplied, scopeRegions }) => ({
          pageNumber, sheetType, name, widthPt, heightPt, rotation, countRegion, excludedRegions, layoutPageType, layoutConfidence, scopeApplied,
          scopeRegions: (scopeRegions || []).map(({ kind, bbox, confidence }) => ({ kind, bbox, confidence }))
        })),
        findings: output.findings.map((finding) => ({ ...finding, evidence: dossierEvidence(finding.evidence) })),
        candidates: (output.candidates || []).map((candidate) => ({ ...candidate, evidence: dossierEvidence(candidate.evidence) }))
      });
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

  async renameSheet(id: string, sheetId: string, name: string, actorUserId?: string): Promise<Sheet> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT * FROM analysis_pages WHERE analysis_id=$1 AND id=$2 FOR UPDATE", [id, sheetId]);
      if (existing.rowCount === 0) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
      const before = rowToSheet(existing.rows[0]);
      const original = String(existing.rows[0].name || "");
      const displayName = name === original ? null : name;
      await client.query("UPDATE analysis_pages SET display_name=$3 WHERE analysis_id=$1 AND id=$2", [id, sheetId, displayName]);
      await client.query("UPDATE analyses SET updated_at=now() WHERE id=$1", [id]);
      await this.appendDossierEvent(client, id, "analysis_metadata_updated", {
        field: "sheet_name", sheetId, pageNumber: before.pageNumber, previousValue: before.name, value: name
      }, actorUserId);
      await client.query("COMMIT");
      const updated = await this.pool.query("SELECT * FROM analysis_pages WHERE analysis_id=$1 AND id=$2", [id, sheetId]);
      return rowToSheet(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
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

  async withReviewTransaction<T>(id: string, operation: (transaction: ReviewTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysis = await client.query("SELECT id FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);

      const boundPool = {
        query: client.query.bind(client),
        connect: async () => ({ query: client.query.bind(client), release: () => undefined })
      } as unknown as Pool;
      const repository = new PostgresRepository(boundPool, this.catalog, client);
      const transaction: ReviewTransaction = {
        getSnapshot: () => repository.getReviewSnapshot(id),
        listSheets: () => repository.listSheets(id),
        updateFinding: (findingId, input) => repository.updateFinding(id, findingId, input),
        updateCandidate: (candidateId, input) => repository.updateCandidate(id, candidateId, input),
        addFinding: (input) => repository.addFinding(id, input),
        createSymbolLibraryItem: (input, images) => repository.createSymbolLibraryItem(input, images),
        addSymbolToAnalysisCatalog: (itemId) => repository.addSymbolToAnalysisCatalog(id, itemId),
        recordHistory: (label, before, after, feedback, actorUserId) => repository.recordReviewHistory(id, label, before, after, feedback, actorUserId)
      };
      const result = await operation(transaction);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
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
      catalogItemById(await this.getCatalogForAnalysis(id), input.itemId); itemId = input.itemId; reviewStatus = "corrected";
    }
    const discardReasonCode = input.action === "reject" ? input.discardReasonCode ?? null : null;
    const discardReasonNote = input.action === "reject" ? input.discardReasonNote?.trim() || null : null;
    await this.pool.query(
      `UPDATE findings SET item_id=$3,bbox=$4::jsonb,review_status=$5,
       discard_reason_code=$6,discard_reason_note=$7,updated_at=$8 WHERE analysis_id=$1 AND id=$2`,
      [id, findingId, itemId, JSON.stringify(bbox), reviewStatus, discardReasonCode, discardReasonNote, now()]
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
    if (input.action === "move" || input.action === "resize") {
      if (!input.bbox) throw new PlanvisionError("BBOX_REQUIRED", "Informe a área corrigida do candidato");
      await this.pool.query("UPDATE analysis_candidates SET bbox=$3::jsonb,updated_at=$4 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, JSON.stringify(input.bbox), now()]);
      if (findingId) await this.pool.query("UPDATE findings SET bbox=$3::jsonb,updated_at=$4 WHERE analysis_id=$1 AND id=$2", [id, findingId, JSON.stringify(input.bbox), now()]);
    } else if (input.action === "separate") {
      const evidence = JSON.stringify({ ...candidate.evidence, reviewGroupState: "separated" });
      await this.pool.query("UPDATE analysis_candidates SET status='unclassified',selected_item_id=NULL,evidence=$3::jsonb,discard_reason_code=NULL,discard_reason_note=NULL,updated_at=$4 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, evidence, now()]);
      if (findingId) await this.pool.query("UPDATE findings SET review_status='suggested',confidence='baixa',discard_reason_code=NULL,discard_reason_note=NULL,updated_at=$3 WHERE analysis_id=$1 AND id=$2", [id, findingId, now()]);
    } else if (input.action === "reject") {
      const discardReasonCode = input.discardReasonCode ?? null;
      const discardReasonNote = input.discardReasonNote?.trim() || null;
      const { reviewGroupState: _reviewGroupState, ...evidence } = candidate.evidence;
      await this.pool.query("UPDATE analysis_candidates SET status='rejected',selected_item_id=NULL,evidence=$5::jsonb,discard_reason_code=$3,discard_reason_note=$4,updated_at=$6 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, discardReasonCode, discardReasonNote, JSON.stringify(evidence), now()]);
      if (findingId) await this.pool.query("UPDATE findings SET review_status='rejected',discard_reason_code=$3,discard_reason_note=$4,updated_at=$5 WHERE analysis_id=$1 AND id=$2", [id, findingId, discardReasonCode, discardReasonNote, now()]);
    } else {
      if (!input.itemId) throw new PlanvisionError("ITEM_REQUIRED", "Escolha o item que corresponde ao candidato");
      catalogItemById(await this.getCatalogForAnalysis(id), input.itemId);
      const bbox = input.bbox || candidate.bbox;
      const alternatives = JSON.stringify([{ itemId: input.itemId, confidence: "alta", reason: "Classificado durante a conferência" }]);
      const { reviewGroupState: _reviewGroupState, ...evidence } = candidate.evidence;
      await this.pool.query("UPDATE analysis_candidates SET status='classified',selected_item_id=$3,bbox=$4::jsonb,alternatives=$5::jsonb,evidence=$6::jsonb,discard_reason_code=NULL,discard_reason_note=NULL,updated_at=$7 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, input.itemId, JSON.stringify(bbox), alternatives, JSON.stringify(evidence), now()]);
      if (findingId) {
        await this.pool.query("UPDATE findings SET item_id=$3,bbox=$4::jsonb,confidence='alta',review_status='corrected',discard_reason_code=NULL,discard_reason_note=NULL,updated_at=$5 WHERE analysis_id=$1 AND id=$2", [id, findingId, input.itemId, JSON.stringify(bbox), now()]);
      } else {
        const newFindingId = randomUUID();
        await this.pool.query(
          `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status)
           VALUES ($1,$2,$3,$4,$5::jsonb,'manual',$6::jsonb,'alta','corrected')`,
          [newFindingId, id, candidate.sheetId, input.itemId, JSON.stringify(bbox), JSON.stringify({ ...candidate.evidence, source: "manual", reason: "Classificado durante a conferência" })]
        );
      }
    }
    await this.pool.query("UPDATE analyses SET status='ready_for_review',requires_review=TRUE,approved_at=NULL,updated_at=$2 WHERE id=$1 AND status='approved'", [id, now()]);
    await this.pool.query("INSERT INTO review_events (analysis_id,finding_id,action,payload) VALUES ($1,$2,$3,$4::jsonb)", [id, findingId || null, `candidate_${input.action}`, JSON.stringify(input)]);
    const updated = await this.listCandidates(id);
    const result = updated.find((entry) => entry.candidateId === candidateId);
    if (!result) throw new PlanvisionError("CANDIDATE_NOT_FOUND", "Candidato visual não encontrado", 404);
    return result;
  }

  async addFinding(id: string, input: AddFindingInput): Promise<Finding> {
    const page = await this.pool.query("SELECT id FROM analysis_pages WHERE analysis_id=$1 AND id=$2", [id, input.sheetId]);
    if (page.rowCount === 0) throw new PlanvisionError("SHEET_NOT_FOUND", "Prancha não encontrada", 404);
    catalogItemById(await this.getCatalogForAnalysis(id), input.itemId);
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

  async listAnalysisDossierEvents(id: string): Promise<AnalysisDossierEvent[]> {
    const result = await this.pool.query("SELECT * FROM analysis_dossier_events WHERE analysis_id=$1 ORDER BY sequence_number", [id]);
    return result.rows.map((row: Record<string, unknown>) => rowToDossierEvent(row));
  }

  async recordAnalysisExecutionStarted(id: string, provenance: AnalysisProvenance, executionAttempt?: number): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("SELECT status,execution_attempt FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (!result.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const currentAttempt = Number(result.rows[0].execution_attempt || 0);
      if (executionAttempt !== undefined && currentAttempt !== executionAttempt) {
        throw new PlanvisionError("ANALYSIS_EXECUTION_SUPERSEDED", "Esta execução foi substituída por uma tentativa mais recente", 409);
      }
      if (!["queued", "inspecting", "detecting", "validating"].includes(String(result.rows[0].status))) {
        throw new PlanvisionError("ANALYSIS_EXECUTION_NOT_ACTIVE", "A análise não está em uma etapa de processamento", 409);
      }
      await this.appendDossierEvent(client, id, "analysis_execution_started", { executionAttempt: currentAttempt, provenance });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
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
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysis = await client.query("SELECT id FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const latest = await client.query("SELECT COALESCE(MAX(sequence_number),0)::int AS latest FROM analysis_dossier_events WHERE analysis_id=$1", [id]);
      if (Number(latest.rows[0]?.latest || 0) !== expectedLatestSequenceNumber) {
        throw new PlanvisionError("DOSSIER_REFLECTION_STALE", "A análise mudou enquanto a reflexão era gerada. Gere novamente para usar a conferência mais recente.", 409);
      }
      await this.appendDossierEvent(client, id, "ai_reflection_generated", {
        provider,
        model,
        generatedAt: now(),
        basedOnSequenceNumber,
        reflection
      }, actorUserId);
      const result = await client.query("SELECT * FROM analysis_dossier_events WHERE analysis_id=$1 ORDER BY sequence_number DESC LIMIT 1", [id]);
      await client.query("COMMIT");
      return rowToDossierEvent(result.rows[0] as Record<string, unknown>);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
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

  async recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft | ReviewFeedbackDraft[], actorUserId?: string): Promise<void> {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const ownsTransaction = !this.transactionClient;
    const client = this.transactionClient || await this.pool.connect();
    try {
      if (ownsTransaction) await client.query("BEGIN");
      await client.query(
        `UPDATE review_feedback SET effective=FALSE,discarded=TRUE
         WHERE analysis_id=$1 AND history_id IN (SELECT id FROM review_history WHERE analysis_id=$1 AND undone=TRUE AND discarded=FALSE)`,
        [id]
      );
      await client.query("UPDATE review_history SET discarded=TRUE WHERE analysis_id=$1 AND undone=TRUE AND discarded=FALSE", [id]);
      const history = await client.query(
        `INSERT INTO review_history (analysis_id,actor_user_id,label,before_state,after_state,undone)
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,FALSE) RETURNING id`,
        [id, actorUserId ?? null, label, JSON.stringify(before), JSON.stringify(after)]
      );
      const historyId = Number(history.rows[0].id);
      const feedbackItems = feedback ? (Array.isArray(feedback) ? feedback : [feedback]) : [];
      for (const feedbackItem of feedbackItems) {
        await client.query(
          "UPDATE review_feedback SET effective=FALSE WHERE analysis_id=$1 AND target_type=$2 AND target_id=$3 AND effective=TRUE",
          [id, feedbackItem.targetType, feedbackItem.targetId]
        );
        await client.query(
          `INSERT INTO review_feedback (
             id,analysis_id,history_id,action,target_type,target_id,sheet_id,page_number,finding_id,candidate_id,label,
             proposed_item_id,confirmed_item_id,rejected_item_id,discard_reason_code,discard_reason_note,proposed_bbox,corrected_bbox,features,
             catalog_version,input_sha256,provider,model_choice,model_confidence,class_support,actor_user_id,effective,discarded
         ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19::jsonb,
             $20,$21,$22,$23,$24,$25,$26,TRUE,FALSE
           )`,
          [
            randomUUID(), id, historyId, feedbackItem.action, feedbackItem.targetType, feedbackItem.targetId,
            feedbackItem.sheetId ?? null, feedbackItem.pageNumber ?? null,
            feedbackItem.findingId ?? null, feedbackItem.candidateId ?? null, feedbackItem.label,
            feedbackItem.proposedItemId ?? null, feedbackItem.confirmedItemId ?? null, feedbackItem.rejectedItemId ?? null,
            feedbackItem.discardReasonCode ?? null, feedbackItem.discardReasonNote?.trim() || null,
            JSON.stringify(feedbackItem.proposedBbox ?? null), JSON.stringify(feedbackItem.correctedBbox ?? null), JSON.stringify(feedbackItem.features),
            analysis.catalogVersion, analysis.inputSha256, analysis.provider ?? null, feedbackItem.features.jevChoice ?? null,
            feedbackItem.features.modelConfidence ?? null, feedbackItem.features.confidenceScore ?? null, actorUserId ?? null
          ]
        );
      }
      await this.appendDossierEvent(client, id, "human_review_action", {
        historyId,
        label,
        before: dossierSnapshot(before),
        after: dossierSnapshot(after),
        feedback: feedbackItems.length ? JSON.parse(JSON.stringify(feedbackItems)) as Record<string, unknown> : null
      }, actorUserId, feedbackItems[0]?.targetType, feedbackItems[0]?.targetId);
      await client.query(
        `DELETE FROM review_history
         WHERE analysis_id=$1
           AND id NOT IN (SELECT id FROM review_history WHERE analysis_id=$1 ORDER BY id DESC LIMIT 100)`,
        [id]
      );
      if (ownsTransaction) await client.query("COMMIT");
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  async getReviewHistory(id: string): Promise<ReviewHistoryState> {
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const result = await this.pool.query("SELECT label,undone FROM review_history WHERE analysis_id=$1 AND discarded=FALSE ORDER BY id", [id]);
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

  async undoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "undo", actorUserId);
  }

  async redoReviewHistory(id: string, actorUserId?: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "redo", actorUserId);
  }

  async listReviewFeedback(filters: ReviewFeedbackFilter = {}): Promise<{ events: ReviewFeedbackEvent[]; total: number }> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filters.analysisId) { values.push(filters.analysisId); where.push(`analysis_id=$${values.length}`); }
    if (filters.effectiveOnly) where.push("effective=TRUE AND discarded=FALSE");
    const condition = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const count = await this.pool.query(`SELECT count(*)::int AS total FROM review_feedback ${condition}`, values);
    const offset = Math.max(0, filters.offset || 0);
    const limit = Math.min(500, Math.max(1, filters.limit || 100));
    const pageValues = [...values, limit, offset];
    const events = await this.pool.query(
      `SELECT * FROM review_feedback ${condition} ORDER BY created_at DESC,id DESC LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
      pageValues
    );
    return { events: events.rows.map((row: Record<string, unknown>) => rowToReviewFeedback(row)), total: Number(count.rows[0].total) };
  }

  async listHumanReviewedOccurrenceExamples(query: HumanReviewedOccurrenceExampleQuery): Promise<HumanReviewedOccurrenceExample[]> {
    const itemIds = [...new Set(query.itemIds)];
    if (!itemIds.length) return [];
    const limitPerItem = Math.min(3, Math.max(1, query.limitPerItem || 2));
    const result = await this.pool.query(
      `WITH ranked AS (
         SELECT f.*,
                row_number() OVER (PARTITION BY f.confirmed_item_id ORDER BY f.created_at DESC,f.id DESC) AS item_rank
         FROM review_feedback f
         WHERE f.confirmed_item_id = ANY($1::text[])
           AND f.analysis_id <> $2
           AND f.label IN ('class_confirmed','class_corrected','localization_corrected','manual_positive')
           AND f.effective=TRUE AND f.discarded=FALSE
           AND (
             COALESCE(f.features->>'observedDescription','') <> ''
             OR COALESCE(f.features->>'shapeDescription','') <> ''
             OR COALESCE(f.features->>'expandedShapeDescription','') <> ''
             OR COALESCE(f.features->'spatialTextRelations','[]'::jsonb) <> '[]'::jsonb
           )
       )
       SELECT * FROM ranked WHERE item_rank <= $3
       ORDER BY created_at DESC,id DESC`,
      [itemIds, query.excludeAnalysisId, limitPerItem]
    );
    return result.rows.flatMap((row: Record<string, unknown>) => {
      const example = toHumanReviewedOccurrenceExample(rowToReviewFeedback(row));
      return example ? [example] : [];
    });
  }

  async listHumanReviewedRejectionExamples(query: HumanReviewedRejectionExampleQuery): Promise<HumanReviewedRejectionExample[]> {
    const limitPerReason = Math.min(3, Math.max(1, query.limitPerReason || 2));
    const allowedReasons = ["not_security_item", "outside_plan_area", "detection_artifact"];
    const result = await this.pool.query(
      `WITH ranked AS (
         SELECT f.*,
                row_number() OVER (PARTITION BY f.discard_reason_code ORDER BY f.created_at DESC,f.id DESC) AS reason_rank
         FROM review_feedback f
         WHERE f.analysis_id <> $1
           AND f.action IN ('reject','reject_candidate')
           AND f.label='false_positive'
           AND f.discard_reason_code = ANY($2::text[])
           AND f.effective=TRUE AND f.discarded=FALSE
           AND (
             COALESCE(f.features->>'observedDescription','') <> ''
             OR COALESCE(f.features->>'shapeDescription','') <> ''
             OR COALESCE(f.features->>'expandedShapeDescription','') <> ''
             OR COALESCE(f.features->'spatialTextRelations','[]'::jsonb) <> '[]'::jsonb
           )
       )
       SELECT * FROM ranked WHERE reason_rank <= $3 ORDER BY created_at DESC,id DESC`,
      [query.excludeAnalysisId, allowedReasons, limitPerReason]
    );
    return result.rows.flatMap((row: Record<string, unknown>) => {
      const example = toHumanReviewedRejectionExample(rowToReviewFeedback(row));
      return example ? [example] : [];
    });
  }

  async approveAnalysis(id: string, actorUserId?: string): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysisResult = await client.query("SELECT status FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (analysisResult.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (analysisResult.rows[0].status !== "ready_for_review") throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
      const pending = await client.query("SELECT count(*)::int AS count FROM findings WHERE analysis_id=$1 AND review_status='suggested' AND confidence <> 'alta'", [id]);
      if (Number(pending.rows[0].count) > 0) throw new PlanvisionError("REVIEW_REQUIRED", "Ainda há ocorrências que precisam de conferência");
      const pendingCandidates = await client.query("SELECT candidate_id FROM analysis_candidates WHERE analysis_id=$1 AND status IN ('unclassified','ambiguous') ORDER BY candidate_id", [id]);
      if (pendingCandidates.rows.length > 0) throw new PlanvisionError("CANDIDATE_REVIEW_REQUIRED", "Ainda há candidatos visuais sem classificação ou com conflito", 409, {
        pendingCandidateIds: pendingCandidates.rows.map((row: Record<string, unknown>) => String(row.candidate_id))
      });
      await client.query("UPDATE findings SET review_status='accepted',updated_at=$2 WHERE analysis_id=$1 AND review_status='suggested'", [id, now()]);
      const approvedAt = now();
      await client.query("UPDATE analyses SET status='approved',progress_stage='Análise aprovada',requires_review=FALSE,approved_at=$2,updated_at=$2 WHERE id=$1", [id, approvedAt]);
      const counts = await client.query(`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE review_status IN ('accepted','corrected'))::int AS accepted,
        count(*) FILTER (WHERE review_status='rejected')::int AS rejected
        FROM findings WHERE analysis_id=$1`, [id]);
      const candidateCount = await client.query("SELECT count(*)::int AS total FROM analysis_candidates WHERE analysis_id=$1", [id]);
      await this.appendDossierEvent(client, id, "analysis_approved", {
        approvedAt,
        totalFindings: Number(counts.rows[0].total),
        acceptedFindings: Number(counts.rows[0].accepted),
        rejectedFindings: Number(counts.rows[0].rejected),
        candidateCount: Number(candidateCount.rows[0].total)
      }, actorUserId);
      await client.query("COMMIT");
      return (await this.getAnalysis(id))!;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceArtifacts(id: string, artifacts: { kind: "csv" | "md"; path: string; sha256: string }[], metadata: { durationMs?: number } = {}): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysis = await client.query("SELECT status FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (!analysis.rowCount) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      for (const artifact of artifacts) {
        await client.query(
          `INSERT INTO artifacts (id,analysis_id,kind,path,sha256) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (analysis_id,kind) DO UPDATE SET path=EXCLUDED.path,sha256=EXCLUDED.sha256,created_at=now()`,
          [randomUUID(), id, artifact.kind, artifact.path, artifact.sha256]
        );
      }
      await this.appendDossierEvent(client, id, "reports_generated", {
        generatedAt: now(),
        statusAtGeneration: String(analysis.rows[0].status),
        durationMs: metadata.durationMs,
        artifacts: artifacts.map(({ kind, sha256 }) => ({ kind, sha256 }))
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getArtifact(id: string, kind: "csv" | "md"): Promise<{ path: string; sha256: string } | undefined> {
    const result = await this.pool.query("SELECT path,sha256 FROM artifacts WHERE analysis_id=$1 AND kind=$2", [id, kind]);
    return result.rowCount === 0 ? undefined : { path: String(result.rows[0].path), sha256: String(result.rows[0].sha256) };
  }

  private async getReviewSnapshotWithClient(client: PoolClient, id: string): Promise<ReviewSnapshot> {
    const analysisResult = await client.query("SELECT status,progress_stage,progress_percent,requires_review,approved_at FROM analyses WHERE id=$1", [id]);
    if (analysisResult.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const [findingResult, candidateResult] = await Promise.all([
      client.query("SELECT * FROM findings WHERE analysis_id=$1 ORDER BY created_at,id", [id]),
      client.query("SELECT * FROM analysis_candidates WHERE analysis_id=$1 ORDER BY created_at,candidate_id", [id])
    ]);
    const analysis = analysisResult.rows[0] as Record<string, unknown>;
    return {
      findings: findingResult.rows.map((row: Record<string, unknown>) => rowToFinding(row)),
      candidates: candidateResult.rows.map((row: Record<string, unknown>) => rowToCandidate(row)),
      status: analysis.status as AnalysisRecord["status"],
      progressStage: String(analysis.progress_stage),
      progressPercent: Number(analysis.progress_percent),
      requiresReview: Boolean(analysis.requires_review),
      approvedAt: analysis.approved_at ? new Date(String(analysis.approved_at)).toISOString() : undefined
    };
  }

  private async applyReviewHistory(id: string, direction: "undo" | "redo", actorUserId?: string): Promise<ReviewHistoryState> {
    if (!(await this.getAnalysis(id))) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const lockedAnalysis = await client.query("SELECT id FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (lockedAnalysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const before = await this.getReviewSnapshotWithClient(client, id);
      const result = await client.query(
        `SELECT id,before_state,after_state
         FROM review_history
         WHERE analysis_id=$1 AND undone=$2 AND discarded=FALSE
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
      await this.refreshReviewFeedback(client, id, Number(row.id));
      await this.appendDossierEvent(client, id, "human_review_action", {
        label: `${direction === "undo" ? "Desfazer" : "Refazer"}: ação ${String(row.id)}`,
        historyId: Number(row.id),
        before: dossierSnapshot(before),
        after: dossierSnapshot(snapshot)
      }, actorUserId);
      await client.query("COMMIT");
      return this.getReviewHistory(id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async refreshReviewFeedback(client: PoolClient, analysisId: string, historyId: number): Promise<void> {
    const targets = await client.query(
      "SELECT DISTINCT target_type,target_id FROM review_feedback WHERE analysis_id=$1 AND history_id=$2",
      [analysisId, historyId]
    );
    for (const target of targets.rows as Array<{ target_type: string; target_id: string }>) {
      await client.query(
        "UPDATE review_feedback SET effective=FALSE WHERE analysis_id=$1 AND target_type=$2 AND target_id=$3",
        [analysisId, target.target_type, target.target_id]
      );
      const latest = await client.query(
        `SELECT f.id
         FROM review_feedback f
         LEFT JOIN review_history h ON h.analysis_id=f.analysis_id AND h.id=f.history_id
         WHERE f.analysis_id=$1 AND f.target_type=$2 AND f.target_id=$3 AND f.discarded=FALSE
           AND (h.id IS NULL OR (h.undone=FALSE AND h.discarded=FALSE))
         ORDER BY f.created_at DESC,f.id DESC
         LIMIT 1`,
        [analysisId, target.target_type, target.target_id]
      );
      if (latest.rowCount) await client.query("UPDATE review_feedback SET effective=TRUE WHERE id=$1", [latest.rows[0].id]);
    }
  }

  private async restoreReviewSnapshot(client: PoolClient, id: string, snapshot: ReviewSnapshot): Promise<void> {
    await client.query("DELETE FROM findings WHERE analysis_id=$1", [id]);
    await client.query("DELETE FROM analysis_candidates WHERE analysis_id=$1", [id]);
    for (const candidate of snapshot.candidates) {
      await client.query(
        `INSERT INTO analysis_candidates (id,analysis_id,page_id,candidate_id,bbox,context_bbox,status,evidence,alternatives,selected_item_id,discard_reason_code,discard_reason_note)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10,$11,$12)`,
        [candidate.id, id, candidate.sheetId, candidate.candidateId, JSON.stringify(candidate.bbox), JSON.stringify(candidate.contextBbox ?? null), candidate.status,
          JSON.stringify(candidate.evidence), JSON.stringify(candidate.alternatives), candidate.selectedItemId ?? null, candidate.discardReasonCode ?? null, candidate.discardReasonNote ?? null]
      );
    }
    for (const finding of snapshot.findings) {
      await client.query(
        `INSERT INTO findings (id,analysis_id,page_id,item_id,bbox,source,evidence,confidence,review_status,discard_reason_code,discard_reason_note)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10,$11)`,
        [finding.id, id, finding.sheetId, finding.itemId, JSON.stringify(finding.bbox), finding.source, JSON.stringify(finding.evidence), finding.confidence, finding.reviewStatus, finding.discardReasonCode ?? null, finding.discardReasonNote ?? null]
      );
    }
    await client.query(
      `UPDATE analyses SET status=$2,progress_stage=$3,progress_percent=$4,requires_review=$5,approved_at=$6,updated_at=$7 WHERE id=$1`,
      [id, snapshot.status, snapshot.progressStage, snapshot.progressPercent, snapshot.requiresReview, snapshot.approvedAt ?? null, now()]
    );
  }
}
