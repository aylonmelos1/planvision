import { describe, expect, it } from "vitest";
import path from "node:path";
import { findCatalogMatches, loadCatalog, normalizeText } from "../src/infrastructure/catalog";
import { catalog } from "./fixtures";

describe("catálogo IT4", () => {
  it("normaliza acentos e pontuação dos rótulos", () => {
    expect(normalizeText("Hidrante simples — área 01")).toBe("HIDRANTE SIMPLES AREA 01");
  });

  it("encontra item por nome e alias", () => {
    expect(findCatalogMatches("HIDRANTE SIMPLES", catalog).map((item) => item.id)).toContain("hidrante_simples");
    expect(findCatalogMatches("direção do fluxo", catalog).map((item) => item.id)).toContain("direcao_fluxo_rota");
  });

  it("mantém códigos de sinalização da planta disponíveis para a conferência manual", async () => {
    const realCatalog = await loadCatalog(path.resolve(process.cwd(), "data/catalog/it4-items.json"));
    const ids = ["S1", "S2", "S3", "E1", "E2", "E9"].flatMap((code) => findCatalogMatches(code, realCatalog).map((item) => item.id));
    expect(ids).toEqual(expect.arrayContaining([
      "sinalizacao_s1", "sinalizacao_s2", "sinalizacao_s3",
      "sinalizacao_e1", "sinalizacao_e2", "sinalizacao_e9"
    ]));
  });
});
