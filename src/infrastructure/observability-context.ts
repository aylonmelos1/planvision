import { AsyncLocalStorage } from "node:async_hooks";
import type { AnalysisAiUsageInput, AnalysisRepository } from "../domain/types";
import type { LoggerLike } from "./logger";

export type ObservabilityContext = {
  requestId?: string;
  analysisId?: string;
  executionAttempt?: number;
  aiUsagePricing?: string;
  repository?: AnalysisRepository;
  logger?: LoggerLike;
};

const contextStorage = new AsyncLocalStorage<ObservabilityContext>();

export function currentObservabilityContext(): ObservabilityContext | undefined {
  return contextStorage.getStore();
}

export function runWithObservabilityContext<T>(context: ObservabilityContext, operation: () => T): T {
  return contextStorage.run({ ...contextStorage.getStore(), ...context }, operation);
}

export async function persistObservedAiUsage(usage: AnalysisAiUsageInput): Promise<void> {
  const context = currentObservabilityContext();
  if (!context?.analysisId || !context.repository) return;
  try {
    await context.repository.recordAnalysisAiUsage(context.analysisId, usage);
  } catch (error) {
    context.logger?.warn("analysis_ai_usage_persist_failed", {
      analysisId: context.analysisId,
      provider: usage.provider,
      model: usage.model,
      message: error instanceof Error ? error.message : "erro desconhecido"
    });
  }
}
