import { describe, expect, it } from "vitest";
import { findCatalogMatches, normalizeText } from "../src/catalog";
import { catalog } from "./fixtures";

describe("catálogo IT4", () => {
  it("normaliza acentos e pontuação dos rótulos", () => {
    expect(normalizeText("Hidrante simples — área 01")).toBe("HIDRANTE SIMPLES AREA 01");
  });

  it("encontra item por nome e alias", () => {
    expect(findCatalogMatches("HIDRANTE SIMPLES", catalog).map((item) => item.id)).toContain("hidrante_simples");
    expect(findCatalogMatches("direção do fluxo", catalog).map((item) => item.id)).toContain("direcao_fluxo_rota");
  });
});
