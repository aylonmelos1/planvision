import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/vector-legend-planta-exemplo.json";
import { buildReviewGroups, buildReviewGroupsDetailed } from "../src/application/review-groups";
import type { AnalysisCandidate, BBox, Catalog, Sheet } from "../src/domain/types";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { output } from "./fixtures";

const catalog: Catalog = { version: "test", source: "test", items: [{ id: "acionador_manual", name: "Acionador manual", category: "Alarme", unit: "un", measurementType: "point", aliases: [] }] };
const sheet: Sheet = { id: "sheet-1", pageNumber: 1, widthPt: 1000, heightPt: 700, rotation: 0, sheetType: "plan", name: "Planta", text: "", excludedRegions: [] };

describe("conferência por grupos", () => {
  const candidate = (id: string, evidence: AnalysisCandidate["evidence"], selectedItemId?: string): AnalysisCandidate => ({
    id, analysisId: "analysis-1", sheetId: sheet.id, candidateId: id,
    bbox: { x: .1, y: .1, width: .02, height: .02, coordinateSpace: "normalized" }, status: "ambiguous", selectedItemId,
    alternatives: [{ itemId: "acionador_manual", confidence: "media" }], evidence: { candidateId: id, ...evidence }
  });

  it("classifica um grupo por código compartilhado exato como code e alta confiança", () => {
    const entries = ["a", "b", "c"].map((id) => candidate(id, { anchorText: "ACIONADOR MANUAL" }));
    const [page] = buildReviewGroups({ analysisId: "analysis-1", sheets: [sheet], candidates: entries, findings: [], catalog });
    expect(page.groups[0]).toMatchObject({ kind: "code", confidence: "alta", members: [{ candidateId: "a" }, { candidateId: "b" }, { candidateId: "c" }] });
  });

  it("mantém single somente quando há um membro", () => {
    const [page] = buildReviewGroups({ analysisId: "analysis-1", sheets: [sheet], candidates: [candidate("a", {})], findings: [], catalog });
    expect(page.groups[0].kind).toBe("single");
  });

  it("publica a caixa do próprio candidato membro e aponta o cropUrl para esse mesmo candidato", () => {
    const bbox: BBox = { x: .731, y: .284, width: .037, height: .052, coordinateSpace: "normalized" };
    const entry = { ...candidate("E5-member-17", { anchorText: "E5 200" }), bbox };
    const [page] = buildReviewGroups({ analysisId: "analysis-1", sheets: [sheet], candidates: [entry], findings: [], catalog });
    const member = page.groups[0].members[0];
    expect(member.bbox).toBe(entry.bbox);
    expect(member.cropUrl).toBe(`/api/v1/analyses/analysis-1/candidates/${encodeURIComponent(entry.candidateId)}/crop`);
  });

  it("reconhece código exato em grupos vetoriais code:<código>", () => {
    const entries = ["a", "b"].map((id) => candidate(id, { detectionMethod: "vector_legend_match", legendId: "code:acionador_manual", matchMethod: "red-text-code" }));
    const [page] = buildReviewGroups({ analysisId: "analysis-1", sheets: [sheet], candidates: entries, findings: [], catalog });
    expect(page.groups[0]).toMatchObject({ kind: "code", confidence: "alta" });
  });

  it("conta os quatro acionadores L10 do cluster U3 uma vez cada", () => {
    const members = fixture.visionTiles.filter((tile) => tile.clusterGroupId === "U3");
    expect(members).toHaveLength(4);
    const candidates: AnalysisCandidate[] = members.map((tile) => ({
      id: tile.id, analysisId: "analysis-1", sheetId: sheet.id, candidateId: tile.id,
      bbox: tile.candidateBbox as BBox, status: "ambiguous", selectedItemId: undefined,
      alternatives: [{ itemId: "acionador_manual", confidence: "media" }],
      evidence: { candidateId: tile.id, detectionMethod: "vector_legend_match", legendId: "L10", legendText: "ACIONADOR MANUAL", clusterGroupId: "U3", matchMethod: "layer-cluster", legendMatchScore: 0 }
    }));
    const [page] = buildReviewGroups({ analysisId: "analysis-1", sheets: [sheet], candidates, findings: [], catalog });
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]).toMatchObject({ kind: "legend", groupId: "sheet-1:L10" });
    expect(page.groups[0].members).toHaveLength(4);
    expect(page.groups.reduce((sum, group) => sum + group.members.length, 0)).toBe(4);
  });

  it("omite sobreposições dos membros e as vincula como duplicatas ao principal", () => {
    const candidates = [
      candidate("legend", { legendId: "L1", legendText: "ACIONADOR" }),
      candidate("single", { detectionMethod: "pdf_vector_geometry" })
    ];
    candidates[1].bbox = { ...candidates[0].bbox };
    const { pages: [page], duplicates } = buildReviewGroupsDetailed({ analysisId: "analysis-1", sheets: [sheet], candidates, findings: [], catalog });
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0].groupId).toBe("sheet-1:L1");
    expect(page.groups[0].members.map((member) => member.candidateId)).toEqual(["legend"]);
    expect(duplicates).toEqual([{ candidateId: "single", mergedIntoCandidateId: "legend", groupId: "sheet-1:L1", sheetId: "sheet-1" }]);
  });

  it("fecha o fixture U3 com quatro acionadores contados e duplicatas mescladas", async () => {
    const tiles = fixture.visionTiles.filter((tile) => tile.clusterGroupId === "U3");
    const candidates: AnalysisCandidate[] = tiles.flatMap((tile) => [
      { id: `${tile.id}-legend`, analysisId: "analysis-1", sheetId: sheet.id, candidateId: `${tile.id}-legend`, bbox: tile.candidateBbox as BBox, status: "unclassified", selectedItemId: undefined, alternatives: [], evidence: { candidateId: `${tile.id}-legend`, legendId: "L10", legendText: "ACIONADOR MANUAL", detectionMethod: "vector_legend_match" } },
      { id: `${tile.id}-cluster`, analysisId: "analysis-1", sheetId: sheet.id, candidateId: `${tile.id}-cluster`, bbox: tile.candidateBbox as BBox, status: "unclassified", selectedItemId: undefined, alternatives: [], evidence: { candidateId: `${tile.id}-cluster`, clusterGroupId: "U3", detectionMethod: "pdf_vector_geometry" } }
    ]);
    const { pages: [page], duplicates } = buildReviewGroupsDetailed({ analysisId: "analysis-1", sheets: [sheet], candidates, findings: [], catalog });
    const l10 = page.groups.find((group) => group.groupId === "sheet-1:L10");
    expect(l10?.members).toHaveLength(4);
    expect(duplicates).toHaveLength(4);
    expect(duplicates.every((duplicate) => duplicate.groupId === "sheet-1:L10")).toBe(true);

    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Fixture U3", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, { ...output, findings: [], candidates: candidates.map((entry) => ({
      pageNumber: 1, candidateId: entry.candidateId, bbox: entry.bbox, status: entry.status,
      evidence: entry.evidence, alternatives: entry.alternatives
    })) });
    const [actualSheet] = await repository.listSheets(analysisId);
    const actualCandidates = await repository.listCandidates(analysisId);
    const { pages, duplicates: actualDuplicates } = buildReviewGroupsDetailed({ analysisId, sheets: [actualSheet], candidates: actualCandidates, findings: [], catalog });
    const actualGroup = pages[0].groups.find((group) => group.groupId.endsWith(":L10"))!;
    await repository.withReviewTransaction(analysisId, async (transaction) => {
      const before = await transaction.getSnapshot();
      for (const member of actualGroup.members) await transaction.updateCandidate(member.candidateId, { action: "classify", itemId: "acionador_manual" });
      for (const duplicate of actualDuplicates) await transaction.updateCandidate(duplicate.candidateId, {
        action: "reject", discardReasonCode: "duplicate", discardReasonNote: `duplicata de ${duplicate.mergedIntoCandidateId}`
      });
      await transaction.recordHistory("Confirmar L10", before, await transaction.getSnapshot());
    });
    expect((await repository.listFindings(analysisId)).filter((finding) => finding.reviewStatus !== "rejected")).toHaveLength(4);
    expect((await repository.listCandidates(analysisId)).filter((candidate) => candidate.discardReasonCode === "duplicate" && candidate.discardReasonNote?.startsWith("duplicata de "))).toHaveLength(4);
    expect(await repository.approveAnalysis(analysisId)).toMatchObject({ status: "approved" });
  });

  it("fecha grupos de candidatos pendentes, bloqueia com ids e desfaz o estado", async () => {
    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Grupos", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, {
      ...output,
      findings: [],
      candidates: [
        { pageNumber: 1, candidateId: "ambiguous", bbox: { x: .2, y: .2, width: .02, height: .02, coordinateSpace: "normalized" }, status: "ambiguous", evidence: { source: "vector", candidateId: "ambiguous", legendId: "L1", legendText: "ACIONADOR", vectorMatch: { conflict: true } }, alternatives: [{ itemId: "acionador_manual", confidence: "media" }] },
        { pageNumber: 1, candidateId: "unclassified", bbox: { x: .3, y: .2, width: .02, height: .02, coordinateSpace: "normalized" }, status: "unclassified", evidence: { source: "vector", candidateId: "unclassified", legendId: "L1", legendText: "ACIONADOR" }, alternatives: [] },
        { pageNumber: 1, candidateId: "conflict", bbox: { x: .7, y: .2, width: .02, height: .02, coordinateSpace: "normalized" }, status: "ambiguous", evidence: { source: "vector", candidateId: "conflict", detectionMethod: "pdf_vector_geometry", vectorMatch: { conflict: true } }, alternatives: [{ itemId: "acionador_manual", confidence: "media" }] }
      ]
    });
    const sheets = await repository.listSheets(analysisId);
    const initialCandidates = await repository.listCandidates(analysisId);
    const groups = buildReviewGroups({ analysisId, sheets, candidates: initialCandidates, findings: [], catalog }).flatMap((page) => page.groups);
    expect(groups.flatMap((group) => group.members.map((member) => member.candidateId)).sort()).toEqual(["ambiguous", "conflict", "unclassified"]);

    await expect(repository.approveAnalysis(analysisId)).rejects.toMatchObject({
      code: "CANDIDATE_REVIEW_REQUIRED",
      details: { pendingCandidateIds: expect.arrayContaining(["ambiguous", "unclassified", "conflict"]) }
    });

    for (const group of groups) {
      await repository.withReviewTransaction(analysisId, async (transaction) => {
        const before = await transaction.getSnapshot();
        for (const member of group.members) await transaction.updateCandidate(member.candidateId, { action: "classify", itemId: "acionador_manual" });
        await transaction.recordHistory(`Confirmar grupo: ${group.title}`, before, await transaction.getSnapshot());
      });
    }
    expect((await repository.listCandidates(analysisId)).every((entry) => entry.status === "classified")).toBe(true);
    expect(await repository.approveAnalysis(analysisId)).toMatchObject({ status: "approved" });

    await repository.undoReviewHistory(analysisId);
    expect((await repository.listCandidates(analysisId)).some((entry) => entry.status === "ambiguous" || entry.status === "unclassified")).toBe(true);
  });

  it("separa um membro em pergunta individual pendente e desfaz a separação", async () => {
    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Separados", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, { ...output, findings: [], candidates: [
      { pageNumber: 1, candidateId: "separado", bbox: { x: .2, y: .2, width: .02, height: .02, coordinateSpace: "normalized" }, status: "ambiguous", evidence: { source: "vector", candidateId: "separado", legendId: "L1" }, alternatives: [{ itemId: "acionador_manual", confidence: "media" }] },
      { pageNumber: 1, candidateId: "outro", bbox: { x: .5, y: .5, width: .02, height: .02, coordinateSpace: "normalized" }, status: "ambiguous", evidence: { source: "vector", candidateId: "outro", legendId: "L1" }, alternatives: [] }
    ] });
    await repository.withReviewTransaction(analysisId, async (transaction) => {
      const before = await transaction.getSnapshot();
      await transaction.updateCandidate("separado", { action: "separate" });
      await transaction.recordHistory("Separar item", before, await transaction.getSnapshot());
    });
    const candidates = await repository.listCandidates(analysisId);
    const pages = buildReviewGroups({ analysisId, sheets: await repository.listSheets(analysisId), candidates, findings: [], catalog });
    expect(pages[0].groups.find((group) => group.kind === "removed")).toMatchObject({
      groupId: expect.stringContaining("removed:separado"), status: "pending", members: [{ candidateId: "separado", status: "unclassified" }]
    });
    expect(pages[0].questionsOpen).toBe(2);
    await expect(repository.approveAnalysis(analysisId)).rejects.toMatchObject({ details: { pendingCandidateIds: expect.arrayContaining(["separado"]) } });
    await repository.undoReviewHistory(analysisId);
    expect((await repository.listCandidates(analysisId)).find((candidate) => candidate.candidateId === "separado")?.evidence.reviewGroupState).toBeUndefined();
  });

  it("persiste ajuste de caixa sem ocorrência e inclui o ajuste no desfazer", async () => {
    const repository = new MemoryRepository(catalog);
    const analysisId = randomUUID();
    await repository.createAnalysis({ id: analysisId, name: "Caixa", originalFilename: "planta.pdf", inputSha256: "abc", catalogVersion: catalog.version });
    await repository.savePipelineOutput(analysisId, { ...output, findings: [], candidates: [
      { pageNumber: 1, candidateId: "caixa", bbox: { x: .2, y: .2, width: .02, height: .02, coordinateSpace: "normalized" }, status: "unclassified", evidence: { source: "vector", candidateId: "caixa" }, alternatives: [] }
    ] });
    const beforeBbox = (await repository.listCandidates(analysisId))[0].bbox;
    await repository.withReviewTransaction(analysisId, async (transaction) => {
      const before = await transaction.getSnapshot();
      await transaction.updateCandidate("caixa", { action: "resize", bbox: { x: .4, y: .4, width: .05, height: .06, coordinateSpace: "normalized" } });
      await transaction.recordHistory("Ajustar caixa", before, await transaction.getSnapshot());
    });
    expect((await repository.listCandidates(analysisId))[0].bbox).toMatchObject({ x: .4, y: .4, width: .05, height: .06 });
    await repository.undoReviewHistory(analysisId);
    expect((await repository.listCandidates(analysisId))[0].bbox).toEqual(beforeBbox);
  });
});
