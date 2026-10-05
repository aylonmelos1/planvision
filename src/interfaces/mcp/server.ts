import { McpServer } from "@modelcontextprotocol/server";
import type { Catalog } from "../../domain/types";
import type { JevConfig } from "../../adapters/ai/jev";
import type { MuseConfig } from "../../adapters/ai/muse";
import { compareTextCandidate, listLibrary } from "./jev-comparison";
import { describeImageWithMuse } from "./muse-description";
import { candidateComparisonInputSchema, libraryListInputSchema, museImageInputSchema } from "./schemas";

export type PlanvisionMcpDependencies = {
  catalog: Catalog;
  jev?: JevConfig;
  muse?: MuseConfig;
};

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}

function safeError(error: unknown, provider: "Jev" | "Muse"): string {
  const original = error instanceof Error ? error.message : "";
  if (/excedeu o (?:tempo limite|limite)/i.test(original)) return original.slice(0, 180);
  if (/não (?:está configurado|está configurada|pôde ser alcançado|conseguiu)/i.test(original)) return original.slice(0, 180);
  const status = original.match(/respondeu HTTP \d{3}/i)?.[0];
  return status ? `${provider} ${status}` : `${provider} não conseguiu concluir a solicitação`;
}

function abstention(catalogVersion: string, justification: string) {
  return {
    catalogVersion,
    decision: "abstain" as const,
    item: null,
    modelChoice: "manual_review",
    score: null,
    scoreMeaning: "probabilidade estimada pelo Jev; não calibrada" as const,
    confidence: null,
    confidenceMeaning: "confiança declarada pelo Jev; estimativa, não acurácia" as const,
    justification,
    manual_review: true as const,
    abstained: true
  };
}

export function createPlanvisionMcpServer(dependencies: PlanvisionMcpDependencies): McpServer {
  const server = new McpServer({ name: "planvision", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.registerTool("planvision_list_library", {
    title: "Consultar biblioteca de símbolos do PlanVision",
    description: "Lista itens do catálogo carregado pelo PlanVision. Retorna apenas texto curado e metadados públicos; não inclui imagens, chaves ou caminhos locais.",
    inputSchema: libraryListInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async (input) => textResult(listLibrary(dependencies.catalog, input)));

  server.registerTool("planvision_compare_candidate", {
    title: "Comparar candidato com a biblioteca usando Jev",
    description: "Compara evidências textuais estruturadas de um candidato com os itens elegíveis da biblioteca. A resposta é uma estimativa, nunca uma aprovação automática; a revisão humana é sempre necessária. Não aceita imagem, arquivo ou caminho local.",
    inputSchema: candidateComparisonInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  }, async (input) => {
    const settings = dependencies.jev;
    if (!settings?.enabled || !settings.apiKey) {
      const result = abstention(dependencies.catalog.version, "Jev está desativado ou não configurado; revisar o candidato manualmente.");
      return { ...textResult(result), isError: true };
    }
    try {
      return textResult(await compareTextCandidate(dependencies.catalog, input, settings));
    } catch (error) {
      const result = abstention(dependencies.catalog.version, safeError(error, "Jev"));
      return { ...textResult(result), isError: true };
    }
  });

  if (dependencies.muse?.enabled && dependencies.muse.apiKey) {
    server.registerTool("planvision_describe_candidate_image", {
      title: "Descrever visualmente candidato usando Muse",
      description: "Produz uma descrição visual neutra de uma única imagem PNG, JPEG ou WebP enviada em base64 (até 4 MiB). A imagem é mantida em memória nesta chamada e enviada ao Muse configurado; não é classificada nem salva localmente.",
      inputSchema: museImageInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    }, async (input) => {
      try {
        const visualProfile = await describeImageWithMuse(dependencies.muse!, input);
        return textResult({
          visualProfile,
          observationConfidenceMeaning: "confiança da leitura visual, não probabilidade nem confiança de classe",
          classification: null,
          manual_review: true
        });
      } catch (error) {
        return {
          ...textResult({
            visualProfile: null,
            observationConfidenceMeaning: "confiança da leitura visual, não probabilidade nem confiança de classe",
            classification: null,
            manual_review: true,
            error: safeError(error, "Muse")
          }),
          isError: true
        };
      }
    });
  }

  return server;
}
