import { Catalog, PipelineOutput } from "../src/domain/types";

export const catalog: Catalog = {
  version: "test-catalog",
  source: "test",
  items: [
    { id: "hidrante_simples", name: "Hidrante simples", category: "Hidrantes", unit: "un", measurementType: "point", aliases: [] },
    { id: "direcao_fluxo_rota", name: "Direção do fluxo", category: "Saídas", unit: "n/a", measurementType: "line_area", aliases: [] }
  ]
};

export const output: PipelineOutput = {
  pages: [{
    pageNumber: 1, widthPt: 1188, heightPt: 841, rotation: 0, sheetType: "plan", name: "Pavimento térreo", text: "PLANTA", excludedRegions: [], countRegion: { x: 0, y: 0, width: 1, height: 1, coordinateSpace: "normalized" }
  }],
  findings: [{
    pageNumber: 1, itemId: "hidrante_simples", bbox: { x: .2, y: .3, width: .03, height: .03, coordinateSpace: "normalized" }, source: "vector", confidence: "media", evidence: { source: "vector", text: "HID-01", reason: "rótulo vetorial" }
  }],
  activeItemIds: ["hidrante_simples", "direcao_fluxo_rota"],
  warnings: [],
  provider: "test-provider"
};
