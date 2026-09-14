import { catalogItemById } from "./catalog";
import { AnalysisRecord, Catalog, Finding, Sheet } from "./types";

type ReportInput = {
  analysis: AnalysisRecord;
  activeItemIds: string[];
  sheets: Sheet[];
  findings: Finding[];
  catalog: Catalog;
  provider: string;
};

const csvCell = (value: string | number | undefined): string => {
  const text = value === undefined ? "" : String(value);
  return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const confidenceRank: Record<string, number> = { sem_evidencia: 0, baixa: 1, media: 2, alta: 3 };

function confidenceFor(findings: Finding[]): string {
  if (findings.length === 0) return "sem_evidencia";
  return findings.reduce((best, finding) =>
    confidenceRank[finding.confidence] > confidenceRank[best] ? finding.confidence : best, "baixa");
}

function currentFindings(findings: Finding[], itemId: string, sheetId?: string): Finding[] {
  return findings.filter((finding) => finding.itemId === itemId && finding.reviewStatus !== "rejected" && (!sheetId || finding.sheetId === sheetId));
}

export function buildCsv(input: ReportInput): string {
  const planSheets = input.sheets.filter((sheet) => sheet.sheetType === "plan");
  const rows: Array<Array<string | number | undefined>> = [[
    "tipo_linha", "item_id", "item", "categoria", "unidade", "tipo_medicao", "prancha", "quantidade", "ocorrencias", "status", "confianca", "observacao"
  ]];
  const reportStatus = input.analysis.status === "approved" ? "APROVADO" : "RASCUNHO_REVISAR";
  const isApproved = input.analysis.status === "approved";

  for (const itemId of input.activeItemIds) {
    const item = catalogItemById(input.catalog, itemId);
    const all = currentFindings(input.findings, itemId);
    const total = item.measurementType === "point" ? all.filter((finding) => finding.reviewStatus !== "rejected").length : "";
    const observation = item.measurementType === "line_area"
      ? "Item linear/área: medir ou validar manualmente; o sistema não converteu em metros ou m²."
      : all.length === 0
        ? "Nenhuma ocorrência sugerida no conjunto revisado."
        : isApproved
          ? "Quantidade baseada nas ocorrências aceitas/corrigidas."
          : "Pré-contagem baseada nas ocorrências sugeridas e não rejeitadas; revise antes de aprovar.";
    rows.push(["TOTAL", item.id, item.name, item.category, item.unit, item.measurementType, "", total, all.length, reportStatus, confidenceFor(all), observation]);
    for (const sheet of planSheets) {
      const sheetFindings = currentFindings(input.findings, itemId, sheet.id);
      const quantity = item.measurementType === "point" ? sheetFindings.length : "";
      rows.push(["PRANCHA", item.id, item.name, item.category, item.unit, item.measurementType, sheet.name || `Prancha ${sheet.pageNumber}`, quantity, sheetFindings.length, reportStatus, confidenceFor(sheetFindings), observation]);
    }
  }

  if (input.activeItemIds.length === 0) {
    rows.push(["ALERTA", "", "Escopo não identificado", "", "", "", "", "", "", "REVISAR", "baixa", "A legenda da planta não foi associada ao catálogo IT4."]);
  }
  return `\ufeff${rows.map((row) => row.map(csvCell).join(";")).join("\r\n")}\r\n`;
}

export function buildMarkdown(input: ReportInput): string {
  const planSheets = input.sheets.filter((sheet) => sheet.sheetType === "plan");
  const current = input.findings.filter((finding) => finding.reviewStatus !== "rejected");
  const accepted = current.filter((finding) => finding.reviewStatus === "accepted" || finding.reviewStatus === "corrected");
  const pending = current.filter((finding) => finding.reviewStatus === "suggested" && finding.confidence !== "alta");
  const lines: string[] = [
    `# Relatório de quantificação — ${input.analysis.name}`,
    "",
    `- **Arquivo:** ${input.analysis.originalFilename}`,
    `- **Status:** ${input.analysis.status === "approved" ? "Aprovado para uso interno" : "Rascunho — requer conferência"}`,
    `- **Gerado em:** ${new Date().toLocaleString("pt-BR")}`,
    `- **Catálogo:** ${input.catalog.version} (IT4 + legenda da planta)`,
    `- **Provedor:** ${input.provider}`,
    "",
    "## Resumo",
    "",
    `- Pranchas classificadas como planta: **${planSheets.length}**`,
    `- Itens ativos na legenda: **${input.activeItemIds.length}**`,
    `- Ocorrências atuais: **${current.length}**`,
    `- Ocorrências aceitas/corrigidas: **${accepted.length}**`,
    `- Ocorrências pendentes de conferência: **${pending.length}**`,
    "",
    "## Como a análise foi feita",
    "",
    "1. O PDF foi validado e separado por prancha.",
    "2. A legenda da própria planta foi comparada com o catálogo de símbolos da IT4; rótulos vetoriais são priorizados e, quando disponível, o OCR examina a página e uma camada vermelha ampliada para recuperar códigos pequenos.",
    "3. A cor vermelha foi usada como pista principal e o verde saturado como pista secundária da camada de segurança contra incêndio, nunca como identificação isolada do item.",
    "4. A camada colorida da planta foi separada em candidatos individuais em alta resolução; partes próximas do mesmo símbolo foram agrupadas, cada candidato recebeu contexto e detalhe ampliado, a posição ficou presa ao detector local e, quando habilitado, o Muse Spark 1.3 classificou cada candidato usando a legenda do projeto.",
    input.analysis.status === "approved"
      ? "5. O total aprovado foi calculado no servidor a partir das ocorrências aceitas ou corrigidas; o modelo não informa o total diretamente."
      : "5. A pré-contagem foi calculada no servidor a partir das ocorrências sugeridas e não rejeitadas; ela ainda não é um total aprovado e o modelo não informa o total diretamente.",
    input.analysis.status === "approved"
      ? "6. O resultado foi aprovado pelo responsável e pode ser usado como quantificação interna."
      : "6. O resultado permanece em rascunho até a conferência/aprovação do responsável.",
    "7. Itens marcados no catálogo como `line_area` permanecem sem conversão automática de medida.",
    "",
    "## Quantificação",
    "",
    "| Item | Categoria | Unidade | Medição | Total | Por prancha | Confiança | Situação |",
    "|---|---|---:|---|---:|---|---|---|"
  ];

  for (const itemId of input.activeItemIds) {
    const item = catalogItemById(input.catalog, itemId);
    const itemFindings = currentFindings(input.findings, itemId);
    const total = item.measurementType === "point" ? String(itemFindings.length) : "—";
    const bySheet = planSheets.map((sheet) => {
      const quantity = currentFindings(input.findings, itemId, sheet.id).length;
      return `${sheet.name || `Prancha ${sheet.pageNumber}`}: ${item.measurementType === "point" ? quantity : "revisar"}`;
    }).join("; ") || "—";
    lines.push(`| ${item.name} | ${item.category} | ${item.unit} | ${item.measurementType === "point" ? "unidades" : "linear/área"} | ${total} | ${bySheet} | ${confidenceFor(itemFindings)} | ${input.analysis.status === "approved" ? "Aprovado" : "Revisar"} |`);
  }

  lines.push("", "## Alertas e limitações", "");
  if (input.analysis.summary.warnings.length === 0) {
    lines.push("- Nenhum alerta técnico foi registrado pelo pipeline.");
  } else {
    for (const warning of input.analysis.summary.warnings) lines.push(`- ${warning}`);
  }
  lines.push(
    "- Itens lineares ou de área não são convertidos automaticamente em metros ou m² nesta versão.",
    "- Elementos de legenda, detalhes construtivos e carimbo são excluídos da contagem sempre que identificados.",
    "- Uma sugestão exclusiva do Muse não recebe confiança alta antes da conferência humana ou de uma segunda evidência.",
    "- A confiança é uma indicação operacional da evidência encontrada, não uma garantia de conformidade do projeto.",
    "",
    "## Rastreabilidade",
    "",
    `- Hash SHA-256 do PDF: \`${input.analysis.inputSha256}\``,
    `- Cada ocorrência mantém a fonte (${input.findings.map((finding) => finding.source).filter((value, index, array) => array.indexOf(value) === index).join(", ") || "nenhuma"}), coordenadas normalizadas e estado de revisão.`,
    ""
  );
  return `${lines.join("\n")}\n`;
}
