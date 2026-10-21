import * as Sentry from "@sentry/node";
import { config } from "../config/index";

type ErrorTrackingOptions = {
  dsn?: string;
  environment?: string;
  tracesSampleRate?: number;
};

let activeDsn: string | undefined;

const sensitiveKey = /(?:^|[_-])(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|apikey|key|email|challenge|code|csrf|xsrf|session|ip[_-]?address)(?:$|[_-])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return sensitiveKey.test(normalized);
}

function redactQueryString(value: string): string {
  return value.replace(/([?&;])([^?&;=]+)=([^&#;\s]*)/g, (match, separator: string, rawKey: string) => {
    let key = rawKey;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch { /* mantém o nome bruto inválido */ }
    return isSensitiveKey(key.replace(/^\?+/, "")) ? `${separator}${rawKey}=<redacted>` : match;
  });
}

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(/\b(\?[^\s#]*)/g, (query) => redactQueryString(query))
    .replace(/([?&;])([^?&;=\s]+)=([^&#;\s]*)/g, (match, separator: string, rawKey: string) => {
      let key = rawKey;
      try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch { /* mantém o nome bruto inválido */ }
      return isSensitiveKey(key) ? `${separator}${rawKey}=<redacted>` : match;
    })
    .replace(/([\w.-]+)\s*[:=]\s*([^\s,;"']+)/g, (match, key: string) => isSensitiveKey(key) ? `${key}=<redacted>` : match);
}

function redactUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch { return value.split(/[?#]/, 1)[0]; }
}

function redact(value: unknown, key = "", depth = 0): unknown {
  if (isSensitiveKey(key)) return "<redacted>";
  if (typeof value === "string") {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    return normalized === "url" ? redactUrl(value) : normalized === "query" ? redactQueryString(redactString(value)) : redactString(value);
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => redact(entry, key, depth + 1));
  if (!value || typeof value !== "object" || depth >= 8) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [childKey, redact(childValue, childKey, depth + 1)]));
}

export function sanitizeSentryEvent(event: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...event };
  const request = copy.request;
  if (request && typeof request === "object" && !Array.isArray(request)) {
    const safeRequest = { ...(request as Record<string, unknown>) };
    delete safeRequest.data;
    delete safeRequest.cookies;
    delete safeRequest.query_string;
    if (typeof safeRequest.url === "string") {
      try {
        const parsed = new URL(safeRequest.url);
        safeRequest.url = `${parsed.origin}${parsed.pathname}`;
      } catch { safeRequest.url = "<redacted>"; }
    }
    copy.request = safeRequest;
  }
  return redact(copy) as Record<string, unknown>;
}

export function initializeErrorTracking(options: ErrorTrackingOptions = {}): boolean {
  if (!options.dsn) {
    activeDsn = undefined;
    return false;
  }
  if (activeDsn === options.dsn) return true;
  activeDsn = options.dsn;
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment || "development",
    tracesSampleRate: options.tracesSampleRate ?? 0,
    integrations: (integrations) => [
      ...integrations.filter((integration) => integration.name !== "Http.Server"),
      Sentry.httpServerIntegration({ sessions: false, maxRequestBodySize: "none" })
    ],
    beforeSend: (event) => sanitizeSentryEvent(event as unknown as Record<string, unknown>) as unknown as typeof event
  });
  return true;
}

export function captureHttpException(error: unknown, context: { requestId?: string; correlationId?: string; code?: string } = {}): void {
  if (!activeDsn) return;
  Sentry.withScope((scope) => {
    scope.setTag("source", "http");
    if (context.code) scope.setTag("error_code", context.code);
    if (context.requestId) scope.setTag("request_id", context.requestId);
    if (context.correlationId) scope.setTag("correlation_id", context.correlationId);
    Sentry.captureException(error);
  });
}

export function captureQueueException(error: unknown, context: { analysisId?: string; executionAttempt?: number; jobId?: string; code?: string } = {}): void {
  if (!activeDsn) return;
  Sentry.withScope((scope) => {
    scope.setTag("source", "analysis_queue");
    if (context.code) scope.setTag("error_code", context.code);
    if (context.analysisId) scope.setTag("analysis_id", context.analysisId);
    if (context.executionAttempt !== undefined) scope.setTag("execution_attempt", String(context.executionAttempt));
    if (context.jobId) scope.setTag("job_id", context.jobId);
    Sentry.captureException(error);
  });
}

export async function flushErrorTracking(timeoutMs = 2_000): Promise<boolean> {
  return activeDsn ? Sentry.flush(timeoutMs) : true;
}

initializeErrorTracking({
  dsn: config.observability?.sentryDsn,
  environment: config.observability?.sentryEnvironment,
  tracesSampleRate: config.observability?.sentryTracesSampleRate
});
