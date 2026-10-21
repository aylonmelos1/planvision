import type { AnalysisAiUsageInput, AnalysisAiUsageRecord, AnalysisAiUsageSummary } from "../domain/types";
import { currentObservabilityContext, persistObservedAiUsage } from "./observability-context";
import { recordAiCall } from "./observability-metrics";

type Price = { inputUsdPerMillion: number; outputUsdPerMillion: number };

function priceFor(pricingJson: string | undefined, provider: string, model: string): Price | undefined {
  if (!pricingJson) return undefined;
  try {
    const table = JSON.parse(pricingJson) as Record<string, unknown>;
    const candidate = table[`${provider}:${model}`];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const price = candidate as Record<string, unknown>;
    const input = price.inputUsdPerMillion;
    const output = price.outputUsdPerMillion;
    if (typeof input !== "number" || !Number.isFinite(input) || input < 0
      || typeof output !== "number" || !Number.isFinite(output) || output < 0) return undefined;
    return { inputUsdPerMillion: input, outputUsdPerMillion: output };
  } catch { return undefined; }
}

export function makeAiUsageInput(input: {
  provider: string;
  model: string;
  inputTokens?: unknown;
  outputTokens?: unknown;
  latencyMs: number;
  success: boolean;
  fromCache?: boolean;
}): AnalysisAiUsageInput {
  const fromCache = input.fromCache === true;
  const inputTokens = fromCache ? 0 : typeof input.inputTokens === "number" && Number.isSafeInteger(input.inputTokens) && input.inputTokens >= 0 ? input.inputTokens : null;
  const outputTokens = fromCache ? 0 : typeof input.outputTokens === "number" && Number.isSafeInteger(input.outputTokens) && input.outputTokens >= 0 ? input.outputTokens : null;
  const pricing = priceFor(currentObservabilityContext()?.aiUsagePricing, input.provider, input.model);
  let estimatedCostUsd: number | null = null;
  let costStatus: AnalysisAiUsageInput["costStatus"];
  if (fromCache) {
    estimatedCostUsd = 0;
    costStatus = "cache_zero";
  } else if (!pricing) {
    costStatus = "not_configured";
  } else if (inputTokens === null || outputTokens === null) {
    costStatus = "tokens_unknown";
  } else {
    estimatedCostUsd = (inputTokens * pricing.inputUsdPerMillion + outputTokens * pricing.outputUsdPerMillion) / 1_000_000;
    costStatus = "estimated";
  }
  return {
    provider: input.provider,
    model: input.model,
    inputTokens,
    outputTokens,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    success: input.success,
    fromCache,
    estimatedCostUsd,
    costStatus
  };
}

export async function recordAiProviderCall(input: {
  provider: string;
  model: string;
  inputTokens?: unknown;
  outputTokens?: unknown;
  latencyMs: number;
  success: boolean;
  fromCache?: boolean;
}): Promise<void> {
  const usage = makeAiUsageInput(input);
  recordAiCall(usage);
  await persistObservedAiUsage(usage);
}

export function summarizeAiUsage(records: AnalysisAiUsageRecord[]): AnalysisAiUsageSummary {
  let inputTokenTotal = 0;
  let outputTokenTotal = 0;
  let inputUnknown = false;
  let outputUnknown = false;
  let unknownTokenCalls = 0;
  let costTotal = 0;
  let costUnknown = false;
  let notConfigured = false;
  let tokensUnknown = false;
  const nonCacheRecords = records.filter((record) => !record.fromCache);
  for (const record of records) {
    if (record.inputTokens === null) inputUnknown = true;
    else inputTokenTotal += record.inputTokens;
    if (record.outputTokens === null) outputUnknown = true;
    else outputTokenTotal += record.outputTokens;
    if (record.inputTokens === null || record.outputTokens === null) unknownTokenCalls += 1;
    if (record.costStatus === "not_configured") notConfigured = true;
    if (record.costStatus === "tokens_unknown") tokensUnknown = true;
    if (record.estimatedCostUsd === null) costUnknown = true;
    else costTotal += record.estimatedCostUsd;
  }
  const costStatus: AnalysisAiUsageSummary["costStatus"] = records.length > 0 && nonCacheRecords.length === 0
    ? "cache_zero"
    : notConfigured ? "not_configured"
      : tokensUnknown ? "tokens_unknown"
        : records.length > 0 ? "estimated" : "not_configured";
  return {
    calls: records.length,
    successes: records.filter((record) => record.success).length,
    failures: records.filter((record) => !record.success).length,
    cacheHits: records.filter((record) => record.fromCache).length,
    inputTokens: inputUnknown ? null : inputTokenTotal,
    outputTokens: outputUnknown ? null : outputTokenTotal,
    unknownTokenCalls,
    latencyMs: records.reduce((total, record) => total + record.latencyMs, 0),
    estimatedCostUsd: costUnknown || costStatus !== "estimated" && costStatus !== "cache_zero" ? null : costTotal,
    costStatus
  };
}
