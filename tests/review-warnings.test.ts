import { describe, expect, it } from "vitest";
import { currentReviewWarnings } from "../src/application/review-warnings";

describe("currentReviewWarnings", () => {
  it("substitui a contagem gerada pelo pipeline pela contagem atual da revisão", () => {
    expect(currentReviewWarnings([
      "OCR não disponível",
      "15 candidato(s) visuais ficaram sem classificação; confira-os na planta ampliada.",
      "2 candidato(s) têm classificações conflitantes e não foram contabilizados automaticamente."
    ], 3, 0)).toEqual([
      "OCR não disponível",
      "3 candidato(s) visuais ficaram sem classificação; confira-os na planta ampliada."
    ]);
  });
});
