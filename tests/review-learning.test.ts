import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildReviewFeedbackDraft } from "../src/application/learning/review-feedback";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { catalog, output } from "./fixtures";

async function recordDiscard(repository: MemoryRepository, reason: "not_security_item" | "outside_plan_area" | "detection_artifact" | "duplicate" | "wrong_class" | "uncertain" | "other"): Promise<string> {
  const id = randomUUID();
  const testOutput = {
    ...output,
    findings: output.findings.map((finding) => ({
      ...finding,
      evidence: { source: "cv" as const, shapeDescription: "retângulo vermelho com círculo branco à esquerda" }
    }))
  };
  await repository.createAnalysis({ id, name: "Exemplo", originalFilename: "privado.pdf", inputSha256: "private-hash", catalogVersion: catalog.version });
  await repository.savePipelineOutput(id, testOutput);
  const before = await repository.getReviewSnapshot(id);
  const finding = before.findings[0];
  await repository.updateFinding(id, finding.id, { action: "reject", discardReasonCode: reason, discardReasonNote: "observação privada" });
  const after = await repository.getReviewSnapshot(id);
  const feedback = buildReviewFeedbackDraft({
    action: "reject",
    targetType: "finding",
    targetId: finding.id,
    before,
    after,
    pageNumbersBySheetId: new Map([[finding.sheetId, 1]]),
    discardReasonCode: reason,
    discardReasonNote: "observação privada"
  });
  await repository.recordReviewHistory(id, "Descartar ocorrência", before, after, feedback);
  return id;
}

describe("aprendizado por revisão humana", () => {
  it("recupera somente descartes explícitos e efetivos, sem notas livres ou motivos ambíguos", async () => {
    const repository = new MemoryRepository(catalog);
    const currentAnalysis = await recordDiscard(repository, "not_security_item");
    await recordDiscard(repository, "outside_plan_area");
    await recordDiscard(repository, "detection_artifact");
    await recordDiscard(repository, "duplicate");
    await recordDiscard(repository, "wrong_class");
    await recordDiscard(repository, "uncertain");
    await recordDiscard(repository, "other");

    const examples = await repository.listHumanReviewedRejectionExamples({
      excludeAnalysisId: currentAnalysis,
      limitPerReason: 1
    });

    expect(examples).toHaveLength(2);
    expect(new Set(examples.map((example) => example.reason))).toEqual(new Set(["outside_plan_area", "detection_artifact"]));
    expect(examples.every((example) => example.description.includes("retângulo vermelho"))).toBe(true);
    expect(JSON.stringify(examples)).not.toContain("observação privada");
    expect(JSON.stringify(examples)).not.toContain("private-hash");
    expect(JSON.stringify(examples)).not.toContain("privado.pdf");
  });
});
