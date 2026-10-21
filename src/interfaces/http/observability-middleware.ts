import type { RequestHandler } from "express";
import { requestObservabilityMiddleware } from "../../infrastructure/http-observability";

export function createObservabilityMiddleware(): RequestHandler {
  return requestObservabilityMiddleware;
}
