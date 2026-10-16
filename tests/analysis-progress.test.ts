import { describe, expect, it } from "vitest";
import {
  legendClassificationHeartbeatStage,
  legendClassificationPercent,
  legendClassificationProgressStage,
  normalizeProgressUpdate,
  vectorMatchHeartbeatStage,
  vectorMatchInspectionStage
} from "../src/application/analysis/progress";
import { formatPrettyLog, shouldSuppressPrettyLog } from "../src/infrastructure/logger";

describe("progresso persistido da análise", () => {
  it("converte percentuais fracionários em inteiros limitados a 0–100", () => {
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: 50.4 }).percent).toBe(50);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: 101 }).percent).toBe(100);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: -1 }).percent).toBe(0);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: Number.NaN }).percent).toBe(0);
  });
});

describe("progresso da trilha vetorial e da legenda", () => {
  it("transforma os eventos jev_legend_* em etapas visíveis, só com contagens", () => {
    const started = legendClassificationProgressStage("jev_legend_batch_started", { page: 3, batchIndex: 1, batchCount: 2, rows: 20, text: "EXTINTOR PÓ ABC" });
    expect(started).toBe("Jev classificando o lote 1 de 2 da legenda da prancha 3 · 20 linhas");
    expect(legendClassificationProgressStage("jev_legend_batch_completed", { page: 3, batchIndex: 1, batchCount: 2, rows: 20, classified: 18 }))
      .toBe("Jev avaliou 18/20 linha(s) da legenda da prancha 3 com item da biblioteca · lote 1 de 2");
    expect(legendClassificationProgressStage("jev_legend_batch_failed", { page: 3, batchIndex: 2, batchCount: 2, rows: 4 }))
      .toContain("seguem para avaliação individual");
    expect(legendClassificationProgressStage("jev_legend_batches_planned", { page: 1, rows: 1, batchCount: 1 }))
      .toBe("Jev organizou 1 lote para 1 linha da legenda da prancha 1");
    expect(legendClassificationProgressStage("jev_legend_rows_classified", { page: 1, rows: 6, classified: 5 }))
      .toBe("Jev avaliou a legenda da prancha 1 · 5/6 linha(s) com item da biblioteca");
    expect(legendClassificationProgressStage("jev_legend_skipped", { page: 1, rows: 2 })).toContain("sem linhas classificáveis");
    expect(legendClassificationProgressStage("jev_batch_started", { page: 1 })).toBeUndefined();
    expect(started).not.toContain("EXTINTOR");
  });

  it("mantém as etapas legíveis no log e suprime os batimentos de espera", () => {
    for (const stage of [
      legendClassificationProgressStage("jev_legend_batch_started", { page: 2, batchIndex: 1, batchCount: 1, rows: 3 })!,
      vectorMatchInspectionStage({ layoutSegmentation: false }),
      vectorMatchInspectionStage({ layoutSegmentation: true, totalPages: 4, delimitedPages: 2 }),
      vectorMatchInspectionStage({ layoutSegmentation: true, totalPages: 1, delimitedPages: 0 })
    ]) {
      expect(formatPrettyLog("analysis_progress", { stage }).message).toContain(stage);
    }
    const heartbeat = legendClassificationHeartbeatStage(2, 31_500);
    expect(heartbeat).toBe("Jev aguardando o lote da legenda da prancha 2 · 31 s");
    expect(shouldSuppressPrettyLog("analysis_progress", { stage: heartbeat })).toBe(true);
    expect(vectorMatchHeartbeatStage(vectorMatchInspectionStage({ layoutSegmentation: false }), 45_000)).toMatch(/· 45 s$/);
  });

  it("descreve a leitura com comparação vetorial com e sem delimitação prévia", () => {
    expect(vectorMatchInspectionStage({ layoutSegmentation: false })).toBe("Lendo estrutura do PDF e comparando a geometria vetorial com a legenda de cada prancha");
    expect(vectorMatchInspectionStage({ layoutSegmentation: true, totalPages: 4, delimitedPages: 2 }))
      .toBe("Detector local procurando símbolos em 2 prancha(s) delimitada(s) e comparando 4 pranchas com a legenda vetorial");
    expect(vectorMatchInspectionStage({ layoutSegmentation: true, totalPages: 1, delimitedPages: 0 }))
      .toBe("Detector local comparando 1 prancha com a legenda vetorial");
  });

  it("avança o percentual da etapa da legenda por página e por lote, sem passar do limite", () => {
    const at = (pageIndex: number, batchesDone: number, batchCount = 2) =>
      legendClassificationPercent({ pageIndex, pageCount: 2, batchesDone, batchCount, start: 45, span: 4 });
    expect(at(0, 0)).toBe(45);
    expect(at(0, 1)).toBe(46);
    expect(at(0, 2)).toBe(47);
    expect(at(1, 2)).toBe(49);
    expect(at(1, 9)).toBe(49);
    const sequence = [at(0, 0), at(0, 1), at(0, 2), at(1, 0), at(1, 1), at(1, 2)];
    expect([...sequence].sort((left, right) => left - right)).toEqual(sequence);
  });
});
