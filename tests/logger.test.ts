import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisTraceLogger, formatPrettyLog, shouldSuppressPrettyLog, TslogAdapter } from "../src/infrastructure/logger";
import { Storage } from "../src/infrastructure/storage";

afterEach(() => vi.restoreAllMocks());

describe("logs pretty", () => {
  it("narra o recebimento do PDF sem expor o nome do arquivo", () => {
    const pretty = formatPrettyLog("analysis_created", {
      analysisId: "74de27d5-4252-45a2-85aa-f850801dab97",
      filename: "cliente-confidencial.pdf",
      bytes: 2048
    });

    expect(pretty.message).toBe("PDF recebido e análise criada. · análise 74de27d5");
    expect(pretty.context).toMatchObject({
      analysisId: "74de27d5-4252-45a2-85aa-f850801dab97",
      bytes: 2048
    });
    expect(JSON.stringify(pretty)).not.toContain("cliente-confidencial");
  });

  it("narra a separação das áreas, a descrição do Muse e a classificação do Jev", () => {
    const layout = formatPrettyLog("muse_page_layout_completed", {
      page: 1,
      regions: 2,
      regionKinds: { building_plan: 1, legend: 1 },
      candidatesBefore: 20,
      candidatesInPlanAreas: 12
    });
    const description = formatPrettyLog("muse_visual_description_batch_completed", {
      page: 1,
      batch: 1,
      batchCount: 2,
      candidates: 10,
      described: 8,
      durationMs: 3200
    });
    const classification = formatPrettyLog("jev_batch_completed", {
      page: 1,
      batchIndex: 2,
      batchCount: 3,
      decisions: 20,
      classified: 12,
      durationMs: 4100
    });

    expect(formatPrettyLog("muse_page_layout_started", { page: 1 }).message)
      .toBe("Muse está analisando a prancha 1 para separar suas áreas.");
    expect(layout.message).toBe("Muse delimitou planta e legenda na prancha 1, mantendo 12 de 20 candidatos na área da planta.");
    expect(description.message).toBe("Muse descreveu 8 de 10 candidatos na prancha 1. · lote 1/2 · 3,2 s");
    expect(description.context).toMatchObject({ page: 1, batch: 1, candidates: 10, described: 8, durationMs: 3200 });
    expect(classification.message).toBe("Jev classificou 12 de 20 candidatos na prancha 1. · lote 2/3 · 4,1 s");
    expect(classification.context).toMatchObject({ page: 1, batchIndex: 2, batchCount: 3, decisions: 20, classified: 12, durationMs: 4100 });
    expect(formatPrettyLog("reports_generated", {}).message).toBe("Relatórios gerados.");
  });

  it("usa fallback em português e não inclui mensagens, conteúdo ou identificadores pessoais", () => {
    const pretty = formatPrettyLog("custom_customer_email@example.com", {
      message: "Bearer secret-token prompt confidencial",
      prompt: "texto de prompt confidencial",
      content: "conteúdo integral do PDF",
      filename: "pessoa@example.com.pdf"
    });

    expect(pretty.message).toBe("A aplicação registrou uma etapa do processamento.");
    expect(JSON.stringify(pretty)).not.toMatch(/customer_email|example\.com|secret-token|confidencial|conteúdo integral/);
  });

  it("limpa texto dinâmico da etapa antes de exibi-lo", () => {
    const pretty = formatPrettyLog("analysis_progress", {
      stage: "Muse delimitou planta para pessoa@example.com",
      percent: 45
    });

    expect(pretty.message).toBe("Muse delimitou planta para <redacted>. · 45%");
    expect(JSON.stringify(pretty)).not.toContain("pessoa@example.com");
  });

  it("mostra falhas com código seguro e descarta texto bruto do erro", () => {
    const pretty = formatPrettyLog("analysis_failed", {
      analysisId: "74de27d5-4252-45a2-85aa-f850801dab97",
      code: "QUEUE_JOB_STALLED",
      message: "Bearer secret-token; falha no arquivo pessoa@example.com.pdf"
    }, "error");

    expect(pretty.message).toBe("Análise falhou. Código seguro: QUEUE_JOB_STALLED. · análise 74de27d5");
    expect(JSON.stringify(pretty)).not.toMatch(/secret-token|pessoa@example\.com|Bearer/);
  });

  it("suprime heartbeats e mensagens de espera repetidas no modo pretty", () => {
    expect(shouldSuppressPrettyLog("jev_batch_heartbeat", { page: 1, elapsedMs: 10_000 })).toBe(true);
    expect(shouldSuppressPrettyLog("analysis_worker_heartbeat", { analysisId: "74de27d5-4252-45a2-85aa-f850801dab97" })).toBe(true);
    expect(shouldSuppressPrettyLog("analysis_progress", { stage: "Jev aguardando resposta do lote 1", percent: 40 })).toBe(true);
    expect(shouldSuppressPrettyLog("analysis_progress", { stage: "Jev avaliou 8/20 candidatos", percent: 40 })).toBe(false);
  });

  it("envia uma linha narrativa ao pretty do tslog sem despejar o objeto de contexto", () => {
    const chunks: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => chunks.push(args.map(String).join(" ")));
    const logger = new TslogAdapter("planvision-test", {}, { format: "pretty", level: "INFO" });

    logger.info("analysis_created", {
      analysisId: "74de27d5-4252-45a2-85aa-f850801dab97",
      filename: "pessoa@example.com.pdf",
      bytes: 1234
    });

    const output = chunks.join(" ");
    expect(output).toContain("PDF recebido e análise criada.");
    expect(output).toContain("análise 74de27d5");
    expect(output).not.toContain("eventCode");
    expect(output).not.toContain("74de27d5-4252-45a2-85aa-f850801dab97");
    expect(output).not.toContain("pessoa@example.com");
  });

  it("compacta atualizações de progresso repetidas no pretty", () => {
    const chunks: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => chunks.push(args.map(String).join(" ")));
    const logger = new TslogAdapter("planvision-test", {}, { format: "pretty", level: "INFO" });
    const analysisId = "74de27d5-4252-45a2-85aa-f850801dab97";

    logger.info("analysis_progress", { analysisId, status: "detecting", stage: "Muse descrevendo os candidatos", percent: 20 });
    logger.info("analysis_progress", { analysisId, status: "detecting", stage: "Jev avaliou 8/20 candidatos", percent: 22 });
    logger.info("analysis_progress", { analysisId, status: "detecting", stage: "Jev avaliou 12/20 candidatos", percent: 25 });

    expect(chunks).toHaveLength(2);
    expect(chunks.join(" ")).toContain("Muse descrevendo os candidatos.");
    expect(chunks.join(" ")).toContain("Jev avaliou 12/20 candidatos.");
    expect(chunks.join(" ")).not.toContain("Jev avaliou 8/20 candidatos.");
  });

  it("mantém evento e campos estruturados no transporte JSON do tslog", () => {
    const chunks: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => chunks.push(String(args[0])));
    const logger = new TslogAdapter("planvision-test", {}, { format: "json", level: "INFO" });

    logger.info("reports_generated", {
      analysisId: "74de27d5-4252-45a2-85aa-f850801dab97",
      durationMs: 2400,
      email: "pessoa@example.com",
      message: "Bearer secret-token"
    });

    const output = JSON.parse(chunks[0]) as Record<string, unknown>;
    expect(output).toMatchObject({
      event: "reports_generated",
      level: "info",
      service: "planvision-test",
      durationMs: 2400
    });
    expect(output._meta).not.toHaveProperty("path.fullFilePath");
    expect(output._meta).not.toHaveProperty("path.filePath");
    expect(output.email).toBe("<redacted>");
    expect(output.message).toBe("<redacted>");
    expect(chunks[0]).not.toMatch(/pessoa@example\.com|secret-token/);
  });
});

describe("trilha operacional", () => {
  it("inclui o identificador da análise nos logs operacionais delegados", () => {
    const analysisId = "74de27d5-4252-45a2-85aa-f850801dab97";
    const calls: unknown[][] = [];
    const delegate = {
      info: (...args: unknown[]) => calls.push(args),
      warn: (...args: unknown[]) => calls.push(args),
      error: (...args: unknown[]) => calls.push(args)
    };
    const trace = new AnalysisTraceLogger(delegate, analysisId);

    trace.info("jev_batch_completed", { page: 1, classified: 12 });

    expect(calls[0]).toEqual(["jev_batch_completed", { page: 1, classified: 12, analysisId }]);
  });

  it("mantém eventos úteis sem guardar prompt ou segredo", () => {
    const trace = new AnalysisTraceLogger({ info: () => undefined, warn: () => undefined, error: () => undefined }, "analysis-1");
    trace.info("muse_batch_completed", {
      page: 1,
      candidates: 4,
      prompt: "texto confidencial",
      apiKey: "secret",
      email: "pessoa@example.com",
      filename: "pessoa-identificada.pdf",
      message: "Bearer secret-token"
    });
    const output = trace.toJsonl();
    expect(output).toContain("muse_batch_completed");
    expect(output).toContain('"candidates":4');
    expect(output).not.toContain("texto confidencial");
    expect(output).not.toContain("secret");
    expect(output).not.toContain("pessoa@example.com");
    expect(output).not.toContain("pessoa-identificada.pdf");
  });

  it("anexa somente os eventos novos quando a análise ainda está rodando", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "planvision-trace-"));
    const storage = new Storage(root);
    await storage.init();
    const analysisId = randomUUID();
    const trace = new AnalysisTraceLogger({ info: () => undefined, warn: () => undefined, error: () => undefined }, analysisId);
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    trace.info("muse_batch_started", { page: 1, batch: 1 });
    await trace.flush(analysisId, storage, logger);
    trace.info("muse_batch_heartbeat", { page: 1, elapsedMs: 15000 });
    await trace.flush(analysisId, storage, logger);
    const lines = (await storage.readJobText(analysisId, "artifacts/analysis-trace.jsonl")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("muse_batch_started");
    expect(lines[1]).toContain("muse_batch_heartbeat");
  });
});
