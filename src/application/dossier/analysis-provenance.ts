import { Catalog, AnalysisProvenance } from "../../domain/types";
import { AppConfig } from "../../config/index";

export type AnalysisProviderSelection = {
  usingJev: boolean;
  usingMuse: boolean;
  usingGemini: boolean;
  museForPageSegmentation: boolean;
  geminiForPageSegmentation: boolean;
  museAvailableForCandidateDescription: boolean;
  geminiAvailableForCandidateDescription: boolean;
};

/**
 * Capture only non-secret settings needed to explain and reproduce the
 * analysis path. API keys, full endpoints, prompts, PDF text, and image bytes
 * deliberately stay out of the dossier.
 */
export function buildAnalysisProvenance(
  config: AppConfig,
  catalog: Catalog,
  selection: AnalysisProviderSelection,
  capturedAt = new Date().toISOString()
): AnalysisProvenance {
  const jevEnabled = Boolean(config.jev?.enabled);
  const museEnabled = config.visionProvider === "muse" && config.muse.enabled;
  const geminiEnabled = config.visionProvider === "gemini";
  return {
    schemaVersion: "planvision.analysis-provenance.v1",
    capturedAt,
    application: {
      version: process.env.PLANVISION_VERSION?.trim() || "0.1.0",
      ...(process.env.PLANVISION_BUILD_ID?.trim() ? { buildId: process.env.PLANVISION_BUILD_ID.trim() } : {})
    },
    catalog: {
      version: catalog.version,
      source: catalog.source,
      items: catalog.items.map((item) => ({
        id: item.id,
        version: Math.max(1, Math.floor(item.itemVersion || 1)),
        origin: item.origin || "it4"
      }))
    },
    pipeline: {
      detector: "planvision-vector-cv.v1",
      previewDpi: config.previewDpi,
      visionDpi: config.visionDpi,
      maxPages: config.maxPages,
      timeoutMs: config.analysisTimeoutMs,
      pageSegmentation: selection.museForPageSegmentation ? "muse_content_regions"
        : selection.geminiForPageSegmentation ? "gemini_content_regions" : "local_only",
      uncertainScopePolicy: "exclude_known_nonplan_regions_keep_unscoped_candidates_for_review",
      // Legend-guided vector matching (VECTOR_LEGEND_MATCH_ENABLED); recorded
      // either way so the dossier shows which detection lanes were active.
      vectorLegendMatch: { enabled: config.vectorLegendMatchEnabled === true }
    },
    models: {
      decisionProvider: selection.usingJev ? "jev" : selection.usingGemini ? "gemini" : selection.usingMuse ? "muse" : "baseline",
      jev: {
        enabled: jevEnabled,
        configured: Boolean(config.jev?.apiKey && config.jev?.endpoint && config.jev?.model),
        imagesEnabled: Boolean(config.jev?.imagesEnabled),
        ...(jevEnabled && config.jev ? {
          model: config.jev.model,
          batchSize: config.jev.batchSize,
          timeoutMs: config.jev.timeoutMs,
          humanReviewedExamplesEnabled: config.jev.useHumanReviewedExamples !== false,
          autoAcceptMinConfidence: config.jev.autoAcceptMinConfidence,
          autoAcceptMinProbability: config.jev.autoAcceptMinProbability
        } : {})
      },
      muse: {
        enabled: museEnabled,
        configured: Boolean(config.muse.apiKey && config.muse.baseUrl && config.muse.model),
        ...(museEnabled ? { model: config.muse.model, layoutRetries: config.muse.layoutRetries } : {}),
        usedForPageSegmentation: selection.museForPageSegmentation,
        availableForCandidateDescription: selection.museAvailableForCandidateDescription
      },
      gemini: {
        enabled: geminiEnabled,
        configured: Boolean(config.gemini.apiKey && config.gemini.model),
        ...(geminiEnabled ? { model: config.gemini.model, layoutRetries: config.gemini.layoutRetries } : {}),
        usedForPageSegmentation: selection.geminiForPageSegmentation,
        availableForCandidateDescription: selection.geminiAvailableForCandidateDescription
      }
    },
    contracts: {
      candidateDetector: "planvision.vector-cv.v1",
      pageSegmentation: "planvision.page-layout.v1",
      visualDescription: "planvision.visual-description.v1",
      jevDecision: "planvision.jev-decision.v1"
    }
  };
}
