import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { ReviewFeedbackDraft } from "../src/domain/types";
import { catalog, output } from "./fixtures";

function createRepository(): { repository: MemoryRepository; id: string } {
  return { repository: new MemoryRepository(catalog), id: randomUUID() };
}

describe("MemoryRepository", () => {
  it("mantém ocorrência sugerida separada do total aprovado", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    expect((await repository.getAnalysis(id))?.summary).toMatchObject({ totalFindings: 1, acceptedFindings: 0, pendingReview: 1, activeItems: 2 });
    await expect(repository.approveAnalysis(id)).rejects.toMatchObject({ code: "REVIEW_REQUIRED" });
    const finding = (await repository.listFindings(id))[0];
    await repository.updateFinding(id, finding.id, { action: "accept" });
    const approved = await repository.approveAnalysis(id);
    expect(approved.status).toBe("approved");
    expect(approved.summary.acceptedFindings).toBe(1);
  });

  it("aprova automaticamente somente confiança alta com nota de pelo menos 7/10", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Nota de confiança", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    const highAtThreshold = {
      ...output.findings[0],
      confidence: "alta" as const,
      evidence: { ...output.findings[0].evidence, confidenceScore: 0.75 }
    };
    const belowThreshold = {
      ...output.findings[0],
      itemId: "direcao_fluxo_rota",
      confidence: "alta" as const,
      evidence: { ...output.findings[0].evidence, confidenceScore: 0.74 }
    };
    await repository.savePipelineOutput(id, {
      ...output,
      findings: [highAtThreshold, belowThreshold]
    });
    const findings = await repository.listFindings(id);
    expect(findings.map((finding) => finding.reviewStatus)).toEqual(["accepted", "suggested"]);
    expect(findings[0].evidence.autoApproved).toBe(true);
    expect(findings[1].evidence.autoApproved).toBeUndefined();
  });

  it("permite corrigir classificação, posição e incluir ocorrência manual", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    await repository.updateFinding(id, finding.id, { action: "reclassify", itemId: "direcao_fluxo_rota" });
    const corrected = await repository.updateFinding(id, finding.id, { action: "move", bbox: { x: .5, y: .5, width: .02, height: .02, coordinateSpace: "normalized" } });
    expect(corrected.reviewStatus).toBe("corrected");
    expect(corrected.itemId).toBe("direcao_fluxo_rota");
    const resized = await repository.updateFinding(id, finding.id, { action: "resize", bbox: { x: .49, y: .49, width: .04, height: .05, coordinateSpace: "normalized" } });
    expect(resized.bbox).toMatchObject({ x: .49, y: .49, width: .04, height: .05 });
    await repository.addFinding(id, { sheetId: corrected.sheetId, itemId: "hidrante_simples", bbox: { x: .7, y: .7, width: .02, height: .02, coordinateSpace: "normalized" } });
    expect((await repository.listFindings(id)).length).toBe(2);
  });

  it("permite aprovar uma revisão sem depender da associação à legenda", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, { ...output, activeItemIds: [], warnings: ["escopo ausente"], findings: [] });
    expect(await repository.approveAnalysis(id)).toMatchObject({ status: "approved", activeItemIds: [] });
  });

  it("preserva o último percentual quando o processamento falha", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Falha", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.updateProgress(id, { status: "detecting", stage: "Comparando prancha 4 de 13", percent: 52 });
    await repository.failAnalysis(id, "QUEUE_JOB_STALLED", "O worker perdeu a comunicação");
    expect(await repository.getAnalysis(id)).toMatchObject({ status: "failed", progressPercent: 52, errorCode: "QUEUE_JOB_STALLED" });
    const failure = (await repository.listAnalysisDossierEvents(id)).find((event) => event.eventType === "analysis_failed");
    expect(failure?.payload).toMatchObject({ failedAtStage: "Comparando prancha 4 de 13", lastProgressPercent: 52 });
  });

  it("percorre o histórico por cursor sem repetir ou deslocar registros quando chega uma análise nova", async () => {
    const repository = new MemoryRepository(catalog);
    const originalIds = Array.from({ length: 5 }, () => randomUUID());
    for (const id of originalIds) {
      await repository.createAnalysis({ id, name: id, originalFilename: "planta.pdf", inputSha256: id, catalogVersion: catalog.version });
    }

    const firstPage = await repository.listAnalysesPage({ limit: 2 });
    expect(firstPage.analyses).toHaveLength(2);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 5));
    const insertedId = randomUUID();
    await repository.createAnalysis({ id: insertedId, name: insertedId, originalFilename: "nova.pdf", inputSha256: insertedId, catalogVersion: catalog.version });

    const secondPage = await repository.listAnalysesPage({ limit: 2, cursor: firstPage.nextCursor });
    const thirdPage = await repository.listAnalysesPage({ limit: 2, cursor: secondPage.nextCursor });
    const traversedIds = [...firstPage.analyses, ...secondPage.analyses, ...thirdPage.analyses].map((analysis) => analysis.id);
    expect(new Set(traversedIds).size).toBe(5);
    expect(new Set(traversedIds)).toEqual(new Set(originalIds));
    expect(traversedIds).not.toContain(insertedId);
    expect(thirdPage.hasMore).toBe(false);
  });

  it("não usa cursor de outra equipe para avançar a página filtrada", async () => {
    const repository = new MemoryRepository(catalog);
    const ownId = randomUUID();
    const otherId = randomUUID();
    await repository.createAnalysis({ id: ownId, ownerUserId: "owner-a", name: "Minha", originalFilename: "a.pdf", inputSha256: "a", catalogVersion: catalog.version });
    await repository.createAnalysis({ id: otherId, ownerUserId: "owner-b", name: "Outra", originalFilename: "b.pdf", inputSha256: "b", catalogVersion: catalog.version });

    const page = await repository.listAnalysesPage({ ownerUserId: "owner-a", cursor: { id: otherId }, limit: 10 });
    expect(page).toEqual({ analyses: [], hasMore: false });
  });

  it("reabre a revisão se uma ocorrência aprovada for alterada", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    await repository.updateFinding(id, finding.id, { action: "accept" });
    await repository.approveAnalysis(id);
    await repository.updateFinding(id, finding.id, { action: "reject" });
    expect((await repository.getAnalysis(id))?.status).toBe("ready_for_review");
  });

  it("preserva candidatos sem classe e permite resolver cada um na conferência", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Candidatos", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, {
      ...output,
      findings: [],
      candidates: [
        {
          pageNumber: 1,
          candidateId: "p001-c001",
          bbox: { x: .2, y: .3, width: .01, height: .01, coordinateSpace: "normalized" },
          status: "ambiguous",
          evidence: { source: "cv", candidateId: "p001-c001", anchorText: "E1", reason: "duas opções" },
          alternatives: [
            { itemId: "hidrante_simples", confidence: "media" },
            { itemId: "direcao_fluxo_rota", confidence: "media" }
          ]
        },
        {
          pageNumber: 1,
          candidateId: "p001-c002",
          bbox: { x: .4, y: .3, width: .01, height: .01, coordinateSpace: "normalized" },
          status: "unclassified",
          evidence: { source: "cv", candidateId: "p001-c002", reason: "sem classe" },
          alternatives: []
        }
      ]
    });
    expect((await repository.getAnalysis(id))?.summary).toMatchObject({ unclassifiedCandidates: 1, ambiguousCandidates: 1 });
    await repository.updateCandidate(id, "p001-c001", { action: "classify", itemId: "hidrante_simples" });
    await repository.updateCandidate(id, "p001-c002", { action: "reject" });
    expect((await repository.listCandidates(id)).map((candidate) => candidate.status)).toEqual(["classified", "rejected"]);
    expect((await repository.listFindings(id)).length).toBe(1);
    expect((await repository.getAnalysis(id))?.summary).toMatchObject({ unclassifiedCandidates: 0, ambiguousCandidates: 0, totalFindings: 1 });
  });

  it("mantém a conferência obrigatória ao incluir ocorrência manual com candidatos pendentes", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Candidatos pendentes", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, {
      ...output,
      candidates: [{
        pageNumber: 1,
        candidateId: "p001-c003",
        bbox: { x: .2, y: .3, width: .01, height: .01, coordinateSpace: "normalized" },
        status: "unclassified",
        evidence: { source: "cv", candidateId: "p001-c003", reason: "sem classe" },
        alternatives: []
      }]
    });
    const sheet = (await repository.listSheets(id))[0];
    await repository.addFinding(id, { sheetId: sheet.id, itemId: "hidrante_simples", bbox: { x: .7, y: .7, width: .02, height: .02, coordinateSpace: "normalized" } });
    expect((await repository.getAnalysis(id))?.requiresReview).toBe(true);
  });

  it("desfaz e refaz alterações da conferência", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Histórico", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    const before = await repository.getReviewSnapshot(id);
    await repository.updateFinding(id, finding.id, { action: "resize", bbox: { x: .4, y: .4, width: .05, height: .06, coordinateSpace: "normalized" } });
    const after = await repository.getReviewSnapshot(id);
    await repository.recordReviewHistory(id, "Ajustar área", before, after);

    expect(await repository.getReviewHistory(id)).toMatchObject({ canUndo: true, canRedo: false, undoLabel: "Ajustar área" });
    await repository.undoReviewHistory(id);
    expect((await repository.listFindings(id))[0].bbox).toMatchObject({ x: .2, y: .3, width: .03, height: .03 });
    expect(await repository.getReviewHistory(id)).toMatchObject({ canUndo: false, canRedo: true, redoLabel: "Ajustar área" });
    await repository.redoReviewHistory(id);
    expect((await repository.listFindings(id))[0].bbox).toMatchObject({ x: .4, y: .4, width: .05, height: .06 });
    expect(await repository.getReviewHistory(id)).toMatchObject({ canUndo: true, canRedo: false });
  });

  it("preserva motivo de descarte no feedback e no dossiê mesmo depois de desfazer", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Auditoria", originalFilename: "planta.pdf", inputSha256: "sha-test", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    const before = await repository.getReviewSnapshot(id);
    await repository.updateFinding(id, finding.id, {
      action: "reject",
      discardReasonCode: "outside_plan_area",
      discardReasonNote: "Símbolo está no carimbo da prancha"
    });
    const after = await repository.getReviewSnapshot(id);
    const feedback: ReviewFeedbackDraft = {
      action: "reject",
      targetType: "finding",
      targetId: finding.id,
      label: "false_positive",
      rejectedItemId: finding.itemId,
      discardReasonCode: "outside_plan_area",
      discardReasonNote: "Símbolo está no carimbo da prancha",
      features: { observedDescription: "marcação no carimbo", observedDescriptionSource: "local_geometry_and_text" }
    };
    await repository.recordReviewHistory(id, "Descartar ocorrência", before, after, feedback, "reviewer-1");

    expect((await repository.listFindings(id))[0]).toMatchObject({
      reviewStatus: "rejected",
      discardReasonCode: "outside_plan_area",
      discardReasonNote: "Símbolo está no carimbo da prancha"
    });
    expect((await repository.listReviewFeedback({ analysisId: id })).events[0]).toMatchObject({
      actorUserId: "reviewer-1",
      discardReasonCode: "outside_plan_area",
      discardReasonNote: "Símbolo está no carimbo da prancha",
      label: "false_positive"
    });

    await repository.undoReviewHistory(id, "reviewer-1");
    const events = await repository.listAnalysisDossierEvents(id);
    expect(events.map((event) => event.eventType)).toEqual([
      "analysis_created", "pipeline_result_recorded", "human_review_action", "human_review_action"
    ]);
    expect((events[2].payload.after as { findings: Array<Record<string, unknown>> }).findings[0]).toMatchObject({
      discardReasonCode: "outside_plan_area",
      discardReasonNote: "Símbolo está no carimbo da prancha"
    });
    expect(events[2].payload.historyId).toBe(events[3].payload.historyId);
    expect(events[3].actorUserId).toBe("reviewer-1");
  });
});
