import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { catalogItemById } from "../catalog";
import { qualifiesForAutomaticApproval } from "../../domain/confidence";
import { PlanvisionError } from "../../domain/errors";
import { currentReviewWarnings } from "../../application/review-warnings";
import { toHumanReviewedOccurrenceExample } from "../../domain/review-learning";
import { visualProfileFromCuratedText, parseVisualProfile } from "../../domain/visual-description";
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
  ReviewFeedbackDraft,
  ReviewFeedbackEvent,
  ReviewFeedbackFilter,
  HumanReviewedOccurrenceExample,
  HumanReviewedOccurrenceExampleQuery,
  ReviewSnapshot,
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

function rowToReviewFeedback(row: Record<string, unknown>): ReviewFeedbackEvent {
  return {
    id: String(row.id),
    analysisId: String(row.analysis_id),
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
  public constructor(public readonly pool: Pool, private readonly catalog: Catalog) {}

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
      "005_runtime_settings.sql": ["runtime_settings"]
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
    let seededCatalogChanged = false;
    for (const item of this.catalog.items) {
      const inserted = await this.pool.query(
        `INSERT INTO catalog_items (id,catalog_version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,reference_page,origin,item_version,reference_image_ids)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11,$12,1,'[]'::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [item.id, this.catalog.version, item.name, item.description || "", item.visualDescription || null,
          item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit,
          item.measurementType, JSON.stringify(item.aliases), item.referencePage, item.origin || "it4"]
      );
      if (inserted.rowCount) seededCatalogChanged = true;
      const hasVersion = await this.pool.query("SELECT 1 FROM symbol_library_versions WHERE item_id=$1 LIMIT 1", [item.id]);
      if (hasVersion.rowCount === 0) {
        // Existing catalog rows predate versioning. Seed their first immutable
        // version from the curated JSON once; later startups never overwrite
        // administrator edits or re-enable archived items.
        const stored = await this.pool.query("SELECT active,created_at FROM catalog_items WHERE id=$1", [item.id]);
        await this.pool.query(
          `UPDATE catalog_items SET catalog_version=$2,name=$3,description=$4,visual_description=$5,visual_profile=$6::jsonb,category=$7,unit=$8,
             measurement_type=$9,aliases=$10::jsonb,reference_page=$11,origin=$12,item_version=1,updated_at=now()
           WHERE id=$1`,
          [item.id, this.catalog.version, item.name, item.description || "", item.visualDescription || null,
            item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit,
            item.measurementType, JSON.stringify(item.aliases), item.referencePage, item.origin || "it4"]
        );
        await this.pool.query(
          `INSERT INTO symbol_library_versions(item_id,version,name,description,visual_description,visual_profile,category,unit,measurement_type,aliases,reference_page,reference_image_ids,change_note,created_at)
           VALUES ($1,1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,'[]'::jsonb,'Versão inicial importada do catálogo curado',$11)`,
          [item.id, item.name, item.description || "", item.visualDescription || null,
            item.visualProfile ? JSON.stringify(item.visualProfile) : null, item.category, item.unit, item.measurementType,
            JSON.stringify(item.aliases), item.referencePage, stored.rows[0]?.created_at || now()]
        );
        seededCatalogChanged = true;
      }
      if (item.visualProfile) {
        const backfilled = await this.pool.query(
          `UPDATE catalog_items SET visual_profile=$2::jsonb,catalog_version=$3
           WHERE id=$1 AND visual_profile IS NULL AND origin='it4' AND item_version=1`,
          [item.id, JSON.stringify(item.visualProfile), this.catalog.version]
        );
        if (backfilled.rowCount) {
          await this.pool.query(
            `UPDATE symbol_library_versions SET visual_profile=$2::jsonb
             WHERE item_id=$1 AND version=1 AND visual_profile IS NULL`,
            [item.id, JSON.stringify(item.visualProfile)]
          );
          seededCatalogChanged = true;
        }
      }
    }
    const [release, current] = await Promise.all([
      this.pool.query("SELECT 1 FROM symbol_library_catalog_releases LIMIT 1"),
      this.pool.query("SELECT 1 FROM symbol_library_state WHERE singleton=TRUE")
    ]);
    if (current.rowCount === 0 || seededCatalogChanged) {
      const version = release.rowCount === 0
        ? this.catalog.version
        : "it4-seed-" + this.catalog.version + "-" + Date.now() + "-" + randomUUID().slice(0, 8);
      await this.createCatalogRelease(this.pool, version, this.catalog.source);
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
    const client = await this.pool.connect();
    const itemId = `sym_${randomUUID()}`;
    try {
      await client.query("BEGIN");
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
      await client.query("COMMIT");
      return (await this.getSymbolLibrary(true)).find((entry) => entry.id === itemId)!;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async addSymbolToAnalysisCatalog(analysisId: string, itemId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysis = await client.query("SELECT catalog_version FROM analyses WHERE id=$1 FOR UPDATE", [analysisId]);
      if (analysis.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      const activeItem = await client.query("SELECT * FROM catalog_items WHERE id=$1 AND active=TRUE", [itemId]);
      if (activeItem.rowCount === 0) throw new PlanvisionError("SYMBOL_NOT_FOUND", "Símbolo ativo não encontrado", 404);

      const currentVersion = String(analysis.rows[0].catalog_version);
      const release = await client.query("SELECT version,source,items FROM symbol_library_catalog_releases WHERE version=$1", [currentVersion]);
      if (release.rowCount === 0) throw new PlanvisionError("CATALOG_SNAPSHOT_NOT_FOUND", "A versão da biblioteca desta análise não foi encontrada", 409);
      const items = json<Catalog["items"]>(release.rows[0].items, []);
      if (items.some((item) => item.id === itemId)) {
        await client.query("COMMIT");
        return;
      }

      const version = `analysis-${analysisId}-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const extendedItems = [...items, catalogItemFromRow(activeItem.rows[0] as Record<string, unknown>)];
      await client.query(
        "INSERT INTO symbol_library_catalog_releases(version,source,items) VALUES ($1,$2,$3::jsonb)",
        [version, `Revisão humana da análise ${analysisId}`, JSON.stringify(extendedItems)]
      );
      await client.query("UPDATE analyses SET catalog_version=$2,updated_at=$3 WHERE id=$1", [analysisId, version, now()]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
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
    const analysisCatalog = await this.getCatalogForAnalysis(id);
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
      catalogItemById(await this.getCatalogForAnalysis(id), input.itemId); itemId = input.itemId; reviewStatus = "corrected";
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
      catalogItemById(await this.getCatalogForAnalysis(id), input.itemId);
      const bbox = input.bbox || candidate.bbox;
      const alternatives = JSON.stringify([{ itemId: input.itemId, confidence: "alta", reason: "Classificado durante a conferência" }]);
      await this.pool.query("UPDATE analysis_candidates SET status='classified',selected_item_id=$3,bbox=$4::jsonb,alternatives=$5::jsonb,updated_at=$6 WHERE analysis_id=$1 AND candidate_id=$2", [id, candidateId, input.itemId, JSON.stringify(bbox), alternatives, now()]);
      if (findingId) {
        await this.pool.query("UPDATE findings SET item_id=$3,bbox=$4::jsonb,confidence='alta',review_status='corrected',updated_at=$5 WHERE analysis_id=$1 AND id=$2", [id, findingId, input.itemId, JSON.stringify(bbox), now()]);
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
    const updated = await this.listCandidates(id, { status: input.action === "reject" ? "rejected" : "classified" });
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

  async recordReviewHistory(id: string, label: string, before: ReviewSnapshot, after: ReviewSnapshot, feedback?: ReviewFeedbackDraft): Promise<void> {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const analysis = await this.getAnalysis(id);
    if (!analysis) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE review_feedback SET effective=FALSE,discarded=TRUE
         WHERE analysis_id=$1 AND history_id IN (SELECT id FROM review_history WHERE analysis_id=$1 AND undone=TRUE AND discarded=FALSE)`,
        [id]
      );
      await client.query("UPDATE review_history SET discarded=TRUE WHERE analysis_id=$1 AND undone=TRUE AND discarded=FALSE", [id]);
      const history = await client.query(
        `INSERT INTO review_history (analysis_id,label,before_state,after_state,undone)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,FALSE) RETURNING id`,
        [id, label, JSON.stringify(before), JSON.stringify(after)]
      );
      const historyId = Number(history.rows[0].id);
      if (feedback) {
        await client.query(
          "UPDATE review_feedback SET effective=FALSE WHERE analysis_id=$1 AND target_type=$2 AND target_id=$3 AND effective=TRUE",
          [id, feedback.targetType, feedback.targetId]
        );
        await client.query(
          `INSERT INTO review_feedback (
             id,analysis_id,history_id,action,target_type,target_id,sheet_id,page_number,finding_id,candidate_id,label,
           proposed_item_id,confirmed_item_id,rejected_item_id,proposed_bbox,corrected_bbox,features,
           catalog_version,input_sha256,provider,model_choice,model_confidence,class_support,effective,discarded
         ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,
             $18,$19,$20,$21,$22,$23,TRUE,FALSE
           )`,
          [
            randomUUID(), id, historyId, feedback.action, feedback.targetType, feedback.targetId,
            feedback.sheetId ?? null, feedback.pageNumber ?? null,
            feedback.findingId ?? null, feedback.candidateId ?? null, feedback.label,
            feedback.proposedItemId ?? null, feedback.confirmedItemId ?? null, feedback.rejectedItemId ?? null,
            JSON.stringify(feedback.proposedBbox ?? null), JSON.stringify(feedback.correctedBbox ?? null), JSON.stringify(feedback.features),
            analysis.catalogVersion, analysis.inputSha256, analysis.provider ?? null, feedback.features.jevChoice ?? null,
            feedback.features.modelConfidence ?? null, feedback.features.confidenceScore ?? null
          ]
        );
      }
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

  async undoReviewHistory(id: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "undo");
  }

  async redoReviewHistory(id: string): Promise<ReviewHistoryState> {
    return this.applyReviewHistory(id, "redo");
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

  async approveAnalysis(id: string): Promise<AnalysisRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const analysisResult = await client.query("SELECT status FROM analyses WHERE id=$1 FOR UPDATE", [id]);
      if (analysisResult.rowCount === 0) throw new PlanvisionError("ANALYSIS_NOT_FOUND", "Análise não encontrada", 404);
      if (analysisResult.rows[0].status !== "ready_for_review") throw new PlanvisionError("ANALYSIS_NOT_READY", "A análise ainda não está pronta para aprovação", 409);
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
