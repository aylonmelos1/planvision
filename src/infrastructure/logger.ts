import type { Storage } from "./storage";

export type LoggerLike = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

type LogLevel = "info" | "warn" | "error";
type LogRecord = Record<string, unknown>;

const SENSITIVE_KEY = /(authorization|api[_-]?key|password|secret|token|prompt|base64|image|pdf|content)/i;
const MAX_STRING_LENGTH = 500;

function sanitize(value: unknown, key = "", depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return "<redacted>";
  if (typeof value === "string") return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "<truncated>";
  if (Array.isArray(value)) return value.slice(0, 40).map((entry) => sanitize(entry, key, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 80).map(([childKey, childValue]) => [childKey, sanitize(childValue, childKey, depth + 1)]));
  }
  return String(value);
}

function normalizeArgs(args: unknown[]): { event: string; context: LogRecord } {
  const [first, ...rest] = args;
  const event = typeof first === "string" ? first : "log";
  const context: LogRecord = {};
  for (const value of typeof first === "string" ? rest : args) {
    if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(context, value);
    else if (value !== undefined) context.message = context.message ? `${context.message} ${String(value)}` : String(value);
  }
  return { event, context };
}

export class JsonLogger implements LoggerLike {
  public constructor(private readonly service: string, private readonly baseContext: LogRecord = {}) {}

  info(...args: unknown[]): void { this.write("info", args); }
  warn(...args: unknown[]): void { this.write("warn", args); }
  error(...args: unknown[]): void { this.write("error", args); }

  private write(level: LogLevel, args: unknown[]): void {
    const { event, context } = normalizeArgs(args);
    const record = sanitize({
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      event,
      ...this.baseContext,
      ...context
    }) as LogRecord;
    process.stderr.write(`${JSON.stringify(record)}\n`);
  }
}

export type TraceEvent = {
  timestamp: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
};

export type TraceContext = Record<string, unknown>;

export function createTraceEvent(level: LogLevel, event: string, analysisId: string, context: TraceContext = {}): TraceEvent {
  return sanitize({ timestamp: new Date().toISOString(), level, event, analysisId, ...context }) as TraceEvent;
}

/**
 * Mantém o log operacional no stdout/stderr e, ao mesmo tempo, guarda uma
 * trilha curta por análise para diagnóstico posterior. O conteúdo visual,
 * prompts, PDFs e credenciais nunca entram nessa trilha.
 */
export class AnalysisTraceLogger implements LoggerLike {
  public readonly events: TraceEvent[] = [];
  private persistedEventCount = 0;
  private persistQueue: Promise<void> = Promise.resolve();

  public constructor(private readonly delegate: LoggerLike, private readonly analysisId: string) {}

  info(...args: unknown[]): void { this.capture("info", args); }
  warn(...args: unknown[]): void { this.capture("warn", args); }
  error(...args: unknown[]): void { this.capture("error", args); }

  toJsonl(): string {
    return this.events.map((event) => JSON.stringify(sanitize(event))).join("\n") + (this.events.length ? "\n" : "");
  }

  /**
   * Persiste somente o trecho novo da trilha. A análise pode levar vários
   * minutos em uma única prancha; regravar o arquivo apenas no fim fazia o
   * navegador parecer parado e ainda permitia que uma falha da fila ficasse
   * sem evidência local.
   */
  async flush(analysisId: string, storage: Storage, logger: LoggerLike): Promise<void> {
    const operation = this.persistQueue.then(async () => {
      const pending = this.events.slice(this.persistedEventCount);
      if (!pending.length) return;
      const content = pending.map((event) => JSON.stringify(sanitize(event))).join("\n") + "\n";
      const tracePath = await storage.appendText(analysisId, "artifacts/analysis-trace.jsonl", content);
      this.persistedEventCount += pending.length;
      logger.info("analysis_trace_flushed", {
        analysisId,
        eventCount: this.events.length,
        appendedEvents: pending.length,
        tracePath: tracePath.replace(storage.jobDir(analysisId), "<job>")
      });
    });
    this.persistQueue = operation.catch(() => undefined);
    await operation;
  }

  private capture(level: LogLevel, args: unknown[]): void {
    const { event, context } = normalizeArgs(args);
    const record = createTraceEvent(level, event, this.analysisId, context);
    this.events.push(record);
    this.delegate[level](event, context);
  }
}

export async function appendAnalysisTraceEvent(
  storage: Storage,
  analysisId: string,
  level: LogLevel,
  event: string,
  context: TraceContext = {}
): Promise<void> {
  const record = createTraceEvent(level, event, analysisId, context);
  await storage.appendText(analysisId, "artifacts/analysis-trace.jsonl", `${JSON.stringify(record)}\n`);
}

export async function persistAnalysisTrace(
  trace: AnalysisTraceLogger,
  analysisId: string,
  storage: Storage,
  logger: LoggerLike
): Promise<void> {
  try {
    await trace.flush(analysisId, storage, logger);
  } catch (error) {
    // A failed diagnostic artifact must never turn a completed analysis into a
    // failed analysis.
    logger.warn("analysis_trace_failed", { analysisId, message: error instanceof Error ? error.message : "erro desconhecido" });
  }
}

export function createLogger(service: string): LoggerLike {
  return new JsonLogger(service);
}
