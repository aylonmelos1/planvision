import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../src/memory-repository";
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

  it("permite corrigir classificação, posição e incluir ocorrência manual", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    await repository.updateFinding(id, finding.id, { action: "reclassify", itemId: "direcao_fluxo_rota" });
    const corrected = await repository.updateFinding(id, finding.id, { action: "move", bbox: { x: .5, y: .5, width: .02, height: .02, coordinateSpace: "normalized" } });
    expect(corrected.reviewStatus).toBe("corrected");
    expect(corrected.itemId).toBe("direcao_fluxo_rota");
    await repository.addFinding(id, { sheetId: corrected.sheetId, itemId: "hidrante_simples", bbox: { x: .7, y: .7, width: .02, height: .02, coordinateSpace: "normalized" } });
    expect((await repository.listFindings(id)).length).toBe(2);
  });

  it("não aprova uma análise sem escopo identificado", async () => {
    const { repository, id } = createRepository();
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "teste.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, { ...output, activeItemIds: [], warnings: ["escopo ausente"], findings: [] });
    await expect(repository.approveAnalysis(id)).rejects.toMatchObject({ code: "SCOPE_UNCERTAIN" });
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
});
