import { describe, expect, it } from "vitest";
import { normalizeProgressUpdate } from "../src/application/analysis/progress";

describe("progresso persistido da análise", () => {
  it("converte percentuais fracionários em inteiros limitados a 0–100", () => {
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: 50.4 }).percent).toBe(50);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: 101 }).percent).toBe(100);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: -1 }).percent).toBe(0);
    expect(normalizeProgressUpdate({ status: "detecting", stage: "Muse", percent: Number.NaN }).percent).toBe(0);
  });
});
