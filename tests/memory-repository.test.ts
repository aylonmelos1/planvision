import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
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
});
