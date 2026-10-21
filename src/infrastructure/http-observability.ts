import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { createServer, type Server } from "node:http";
import type { Request, RequestHandler } from "express";
import { config } from "../config/index";
import { runWithObservabilityContext } from "./observability-context";
import { metricsRegistry, recordHttpRequest } from "./observability-metrics";

const requestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/i, "");
  if (normalized === "::1") return true;
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}

function requestIdFromTrustedSource(req: Request): string | undefined {
  const candidate = req.get("x-request-id");
  if (!candidate || !requestIdPattern.test(candidate)) return undefined;
  const forwardingHeaders = [
    "x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip",
    "cf-connecting-ip", "cf-ray", "cf-visitor"
  ];
  if (forwardingHeaders.some((name) => req.get(name) !== undefined)) return undefined;
  return isLoopbackAddress(req.socket.remoteAddress) ? candidate : undefined;
}

export const requestObservabilityMiddleware: RequestHandler = (req, res, next) => {
  const requestId = requestIdFromTrustedSource(req) || randomUUID();
  const startedAt = performance.now();
  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  runWithObservabilityContext({ requestId }, () => {
    res.once("finish", () => {
      const routePath = typeof req.route?.path === "string" ? req.route.path : "unmatched";
      const route = `${req.baseUrl || ""}${routePath}`.slice(0, 160);
      recordHttpRequest(route, req.method, res.statusCode, performance.now() - startedAt);
    });
    next();
  });
};

export function hasMetricsAccess(remoteAddress: string | undefined, authorization: string | undefined, configuredToken?: string): boolean {
  if (!isLoopbackAddress(remoteAddress)) return false;
  if (!configuredToken) return true;
  authorization ||= "";
  if (!authorization.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(configuredToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function startMetricsServer(port: number, token = config.observability?.metricsToken): Promise<Server> {
  const server = createServer(async (req, res) => {
    if (req.method !== "GET" || req.url?.split("?", 1)[0] !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    if (!hasMetricsAccess(req.socket.remoteAddress, req.headers.authorization, token)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await metricsRegistry.metrics();
      res.writeHead(200, { "Content-Type": metricsRegistry.contentType }).end(body);
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}

export const startWorkerMetricsServer = startMetricsServer;
