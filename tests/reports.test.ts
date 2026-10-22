import { describe, expect, it } from "vitest";
import { buildCsv, buildMarkdown } from "../src/application/reports";
import { MemoryRepository } from "../src/infrastructure/persistence/memory-repository";
import { catalog, output } from "./fixtures";
import { randomUUID } from "node:crypto";

describe("relatórios", () => {
  it("gera linha total e linhas por prancha, incluindo item sem ocorrência", async () => {
    const id = randomUUID(); const repository = new MemoryRepository(catalog);
    await repository.createAnalysis({ id, name: "Relatório; teste", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const analysis = (await repository.getAnalysis(id))!;
    const sheets = await repository.listSheets(id); const findings = await repository.listFindings(id);
    const csv = buildCsv({ analysis, activeItemIds: await repository.getActiveItemIds(id), sheets, findings, catalog, provider: "test" });
    expect(csv).toContain("tipo_linha;item_id;item;");
    expect(csv).toContain("TOTAL;hidrante_simples;");
    expect(csv).toContain("PRANCHA;hidrante_simples;");
    expect(csv).toContain("TOTAL;direcao_fluxo_rota;");
    expect(csv).toContain("Pré-contagem inclui ocorrências aceitas automaticamente e sugestões não rejeitadas");
  });

  it("explica no markdown método, confiança e limitações lineares", async () => {
    const id = randomUUID(); const repository = new MemoryRepository(catalog);
    await repository.createAnalysis({ id, name: "Teste", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const markdown = buildMarkdown({ analysis: (await repository.getAnalysis(id))!, activeItemIds: await repository.getActiveItemIds(id), sheets: await repository.listSheets(id), findings: await repository.listFindings(id), catalog, provider: "test" });
    expect(markdown).toContain("## Como a análise foi feita");
    expect(markdown).toContain("linear/área");
    expect(markdown).toContain("confiança");
    expect(markdown).toContain("pré-contagem");
  });

  it("inclui item confirmado manualmente mesmo fora da legenda ativa", async () => {
    const extendedCatalog = {
      ...catalog,
      items: [...catalog.items, { id: "sinalizacao_s1", name: "Sinalização S1", category: "Sinalizações do projeto", unit: "un", measurementType: "point" as const, aliases: [] }]
    };
    const id = randomUUID(); const repository = new MemoryRepository(extendedCatalog);
    await repository.createAnalysis({ id, name: "Sinalização", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: extendedCatalog.version });
    await repository.savePipelineOutput(id, output);
    const sheet = (await repository.listSheets(id))[0];
    await repository.addFinding(id, { sheetId: sheet.id, itemId: "sinalizacao_s1", bbox: { x: .4, y: .4, width: .02, height: .02, coordinateSpace: "normalized" } });
    const input = { analysis: (await repository.getAnalysis(id))!, activeItemIds: await repository.getActiveItemIds(id), sheets: await repository.listSheets(id), findings: await repository.listFindings(id), catalog: extendedCatalog, provider: "test" };
    expect(buildCsv(input)).toContain("sinalizacao_s1");
    expect(buildMarkdown(input)).toContain("Sinalização S1");
  });

  it("separa o relatório aprovado da pré-contagem", async () => {
    const id = randomUUID(); const repository = new MemoryRepository(catalog);
    await repository.createAnalysis({ id, name: "Aprovado", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const finding = (await repository.listFindings(id))[0];
    await repository.updateFinding(id, finding.id, { action: "accept" });
    await repository.approveAnalysis(id);
    const analysis = (await repository.getAnalysis(id))!;
    const input = { analysis, activeItemIds: await repository.getActiveItemIds(id), sheets: await repository.listSheets(id), findings: await repository.listFindings(id), catalog, provider: "test" };
    expect(buildCsv(input)).toContain("APROVADO");
    expect(buildCsv(input)).toContain("Quantidade baseada nas ocorrências aceitas/corrigidas");
    expect(buildMarkdown(input)).toContain("O resultado foi aprovado pelo responsável");
  });

  it("protege o CSV contra fórmulas e escapa o Markdown em nomes de prancha", async () => {
    const id = randomUUID(); const repository = new MemoryRepository(catalog);
    await repository.createAnalysis({ id, name: "Injeção", originalFilename: "planta.pdf", inputSha256: "hash", catalogVersion: catalog.version });
    await repository.savePipelineOutput(id, output);
    const sheets = (await repository.listSheets(id)).map((sheet) => ({ ...sheet, sheetType: "plan" as const, name: "=HYPERLINK(\"x\")|<b>[a](u)*_`\\" }));
    const input = { analysis: (await repository.getAnalysis(id))!, activeItemIds: await repository.getActiveItemIds(id), sheets, findings: await repository.listFindings(id), catalog, provider: "test" };
    expect(buildCsv(input)).toContain("\"'=HYPERLINK(\"\"x\"\")|<b>[a](u)*_`\\\"");
    const markdown = buildMarkdown(input);
    expect(markdown).toContain("=HYPERLINK(\"x\")\\|\\<b\\>\\[a\\](u)\\*\\_\\`\\\\:");
    expect(markdown).not.toContain("<b>");
  });
});
