import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildAnalysisMemorial } from "../src/application/dossier/analysis-memorial";
import { buildAnalysisProvenance } from "../src/application/dossier/analysis-provenance";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { AppConfig } from "../src/config/index";
import { catalog, output } from "./fixtures";

describe("analysis memorial", () => {
  it("compõe um memorial factual com versão, resultado e ação humana", async () => {
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Planta de referência", originalFilename: "referencia.pdf", inputSha256: "sha-123", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    await repository.replaceArtifacts(id, [{ kind: "md", path: "/internal/jobs/report.md", sha256: "report-sha-456" }], { durationMs: 89 });
    const analysis = (await repository.getAnalysis(id))!;
    const events = await repository.listAnalysisDossierEvents(id);
    const memorial = buildAnalysisMemorial(analysis, events);

    expect(memorial).toContain("SHA-256 da entrada: sha-123");
    expect(memorial).toContain(`Catálogo: ${catalog.version}`);
    expect(memorial).toContain("Ocorrências classificadas: 1");
    expect(memorial).toContain("Arquivos de relatório gerados");
    expect(memorial).toContain("report-sha-456");
    expect(memorial).toContain("geração: 89 ms");
    expect(memorial).not.toContain("/internal/jobs/report.md");
    expect(memorial).toContain("Reflexão por IA");
    expect(memorial).toContain("Ainda não foi gerada");
  });

  it("não grava uma reflexão se um evento novo foi anexado enquanto a IA respondia", async () => {
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Análise concorrente", originalFilename: "referencia.pdf", inputSha256: "sha-456", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const events = await repository.listAnalysisDossierEvents(id);
    const latestSequence = events[events.length - 1].sequenceNumber;
    await expect(repository.recordAnalysisDossierReflection(id, {
      summary: "Resumo", observations: [], improvementOpportunities: [], limitations: [], sourceEventSequenceNumbers: [latestSequence]
    }, "muse", "test-model", latestSequence, latestSequence - 1)).rejects.toMatchObject({ code: "DOSSIER_REFLECTION_STALE" });
    expect((await repository.listAnalysisDossierEvents(id)).at(-1)?.eventType).toBe("pipeline_result_recorded");
  });

  it("registra a configuração segura no início e as regiões/evidências no resultado", async () => {
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Proveniência", originalFilename: "planta.pdf", inputSha256: "sha-safe", catalogVersion: catalog.version });
    const runtimeConfig: AppConfig = {
      port: 3000, host: "127.0.0.1", postgresAdminDatabase: "postgres", queueMaxAttempts: 3, queueBackoffMs: 5_000, storageRoot: "/tmp/data",
      maxConcurrentUploadsPerUser: 2, maxActiveAnalysesPerUser: 5, cacheTtlDays: 30,
      catalogPath: "/tmp/catalog.json", it4PdfPath: "/tmp/it4.pdf", maxUploadBytes: 1_000_000,
      maxPages: 40, analysisTimeoutMs: 120_000, previewDpi: 108, visionDpi: 180,
      pythonBinary: "python3", adminUsername: "admin", runEmbeddedWorker: false,
      visionProvider: "muse", gemini: { model: "gemini-test", layoutRetries: 1 },
      muse: { enabled: true, baseUrl: "https://private.example/secret-path", apiKey: "muse-secret", model: "muse-test", layoutRetries: 1 },
      jev: {
        enabled: true, imagesEnabled: true, apiKey: "jev-secret", endpoint: "https://private.example/jev-secret", model: "jev-test",
        batchSize: 8, useHumanReviewedExamples: true, autoAcceptMinConfidence: .75,
        autoAcceptMinProbability: .8, timeoutMs: 45_000
      }
    };
    const provenance = buildAnalysisProvenance(runtimeConfig, catalog, {
      usingJev: true, usingMuse: false, usingGemini: false,
      museForPageSegmentation: true, geminiForPageSegmentation: false,
      museAvailableForCandidateDescription: true, geminiAvailableForCandidateDescription: false
    }, "2026-10-05T12:00:00.000Z");
    expect(JSON.stringify(provenance)).not.toContain("muse-secret");
    expect(JSON.stringify(provenance)).not.toContain("jev-secret");
    expect(JSON.stringify(provenance)).not.toContain("secret-path");
    expect(provenance.models.decisionProvider).toBe("jev");
    expect(provenance.models.jev.imagesEnabled).toBe(true);
    expect(provenance.models.jev.model).toBe("jev-test");

    await repository.recordAnalysisExecutionStarted(id, provenance);
    await repository.savePipelineOutput(id, {
      ...output,
      provenance: { ...provenance, execution: {
        pagesInspected: 1, layoutPagesSubmitted: 1, layoutPagesSucceeded: 1, layoutScopesApplied: 1,
        layoutCandidatesPreservedOnUncertainty: 0, candidatesDetected: 2,
        candidatesSentToMuseDescription: 2, candidatesDescribedByMuse: 2,
        candidatesSentToMuseClassification: 0, museDecisionsReturned: 0, candidatesSentToMuseFallback: 0,
        candidatesSentToJev: 2, jevDecisionsReturned: 2, findingsReturned: 1, candidatesReturned: 2,
        stageDurationsMs: { pageSegmentation: 640, museVisualDescription: 1200, jevClassification: 3100 },
        stageFailures: { pageSegmentation: 1, jevClassification: 0 }
      } },
      pages: [{
        ...output.pages[0], layoutPageType: "mixed", layoutConfidence: .91, scopeApplied: true,
        scopeRegions: [{ kind: "building_plan", bbox: { x: .1, y: .1, width: .7, height: .7, coordinateSpace: "normalized" }, confidence: .91, reason: "texto potencialmente privado" }]
      }]
    });
    const events = await repository.listAnalysisDossierEvents(id);
    const startEvent = events.find((event) => event.eventType === "analysis_execution_started");
    const outputEvent = events.find((event) => event.eventType === "pipeline_result_recorded");
    expect(startEvent?.payload.provenance).toMatchObject({ schemaVersion: "planvision.analysis-provenance.v1" });
    expect(JSON.stringify(outputEvent?.payload)).not.toContain("texto potencialmente privado");
    expect(outputEvent?.payload.provenance).toMatchObject({ execution: { candidatesSentToJev: 2, jevDecisionsReturned: 2 } });
    const memorial = buildAnalysisMemorial((await repository.getAnalysis(id))!, events);
    expect(memorial).toContain("Configuração e proveniência da execução");
    expect(memorial).toContain("Entrada de imagens configurada no Jev: ativada · recurso experimental");
    expect(memorial).toContain("Resolução configurada: prévia 108 DPI · análise visual 180 DPI");
    expect(memorial).toContain("Muse: mixed · confiança 91%");
    expect(memorial).toContain("Duração por etapa (ms): pageSegmentation=640, museVisualDescription=1200, jevClassification=3100");
    expect(memorial).toContain("Falhas internas recuperadas por etapa: pageSegmentation=1");
  });

  it("resume no memorial as mudanças de área e situação entre snapshots humanos", async () => {
    const repository = new MemoryRepository(catalog);
    const id = randomUUID();
    await repository.createAnalysis({ id, name: "Mudança de área", originalFilename: "planta.pdf", inputSha256: "sha-change", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    const before = await repository.getReviewSnapshot(id);
    await repository.updateFinding(id, finding.id, {
      action: "resize",
      bbox: { x: .4, y: .4, width: .05, height: .06, coordinateSpace: "normalized" }
    });
    const after = await repository.getReviewSnapshot(id);
    await repository.recordReviewHistory(id, "Ajustar área", before, after);

    const events = await repository.listAnalysisDossierEvents(id);
    const action = events.find((event) => event.eventType === "human_review_action")!;
    const memorial = buildAnalysisMemorial((await repository.getAnalysis(id))!, events);

    expect(action.payload.historyId).toBeDefined();
    expect(memorial).toContain("Ajustar área");
    expect(memorial).toContain("área x=20.00%, y=30.00%, 3.00% × 3.00% → x=40.00%, y=40.00%, 5.00% × 6.00%");
  });
});
