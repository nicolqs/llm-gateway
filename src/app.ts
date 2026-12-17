import { randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { chatHandler } from "./api/chat.ts";
import { modelsHandler } from "./api/models.ts";
import { creditsHandler, generationHandler } from "./api/usage.ts";
import { type AuthedKey, authMiddleware, KeyCache, type KeyCacheOptions, requireAnyScope, requireScope } from "./auth.ts";
import { Idempotency } from "./billing/idempotency.ts";
import type { Ledger } from "./billing/ledger.ts";
import type { Db } from "./db/index.ts";
import { GatewayError } from "./errors.ts";
import type { RequestSink } from "./gateway/record.ts";
import type { Moderator } from "./guardrails/index.ts";
import { BodyBudget, type BodyHold } from "./limits/bodybytes.ts";
import type { RateLimiter } from "./limits/ratelimit.ts";
import { logger, type Report } from "./obs/logger.ts";
import type { Registry } from "./providers/registry.ts";
import type { EndpointGate } from "./reliability/gate.ts";

const MB = 1024 * 1024;

export interface AppEnv {
  Variables: { requestId: string; clientRequestId?: string; key: AuthedKey; body: BodyHold };
}

export interface AppDeps {
  db: Db;
  registry: Registry;
  gate: EndpointGate;
  ledger: Ledger;
  limiter: RateLimiter;
  maxConcurrentPerAccount?: number;
  shedLowPriorityAt?: number;
  /** Receives events worth counting: refused requests, guardrail hits, errors caught on purpose. Logged by default. */
  report?: Report;
  maxBodyBytes?: number;
  /** Most bytes of request bodies held in memory at once, for all accounts and for one. */
  maxBodyBytesInFlight?: { total: number; perAccount: number };
  /** Shared with code that revokes keys, so a revocation in this process takes effect at once. */
  keyCache?: KeyCache;
  keyCacheOptions?: KeyCacheOptions;
  heartbeatMs?: number;
  sink?: RequestSink;
  env?: Record<string, string | undefined>;
  /** Sends upstream requests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  moderator?: Moderator;
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();
  const report: Report = deps.report ?? ((event, fields) => logger.info(fields, event));
  const sink: RequestSink = deps.sink ?? ((r) => logger.info(r, "request"));

  app.use("*", async (c, next) => {
    // The request id is always ours: a client id is only a label, so tenants can never collide on it.
    const requestId = `req_${randomUUID()}`;
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    const given = c.req.header("x-request-id");
    const label = given && /^[\w.-]{1,128}$/.test(given) ? given : undefined;
    if (label) c.set("clientRequestId", label);
    await next();
    // Handlers that build their own Response drop headers set on the context, so the label is added last.
    if (label) c.res.headers.set("x-client-request-id", label);
  });

  app.onError((err, c) => {
    if (err instanceof GatewayError) {
      report("http_error", { status: err.status, code: err.code, requestId: c.get("requestId") });
      if (err.retryAfterSec !== undefined) c.header("retry-after", String(err.retryAfterSec));
      for (const [k, v] of Object.entries(err.headers ?? {})) c.header(k, v);
      return c.json(err.body(), err.status as 400);
    }
    logger.error({ err, requestId: c.get("requestId") }, "unhandled error");
    return c.json({ error: { message: "Internal error.", type: "api_error", code: "internal_error" } }, 500);
  });

  app.notFound((c) => c.json({ error: { message: "Not found.", type: "not_found_error", code: "not_found" } }, 404));
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", async (c) => {
    try {
      await Promise.race([deps.db.get("SELECT 1"), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 1000))]);
      return c.json({ status: "ready" });
    } catch {
      return c.json({ status: "not_ready", reason: "database" }, 503);
    }
  });

  const keyCache = deps.keyCache ?? new KeyCache(deps.db, deps.keyCacheOptions);
  app.use("/v1/*", authMiddleware(keyCache));

  const maxBody = deps.maxBodyBytes ?? 10 * MB;
  const inFlight = deps.maxBodyBytesInFlight ?? { total: 24 * MB, perAccount: 12 * MB };
  const bodies = new BodyBudget(inFlight.total, inFlight.perAccount);
  const holdBody: MiddlewareHandler<AppEnv> = async (c, next) => {
    // Without a Content-Length the size is unknown until the body is read, so the limit is held.
    const size = Math.min(Number(c.req.header("content-length") ?? maxBody), maxBody);
    const hold = bodies.take(c.get("key").accountId, size);
    if (!hold)
      throw new GatewayError(429, "too_many_large_requests", "Too much request data is being processed. Retry later.", {
        retryAfterSec: 1,
      });
    c.set("body", hold);
    await next();
    if (!hold.streaming) hold.release();
  };
  app.post(
    "/v1/chat/completions",
    requireScope("chat:write"),
    holdBody,
    bodyLimit({
      maxSize: maxBody,
      onError: () => {
        throw new GatewayError(413, "request_too_large", "Request body is larger than the limit.");
      },
    }),
    chatHandler({
      registry: deps.registry,
      gate: deps.gate,
      ledger: deps.ledger,
      limiter: deps.limiter,
      idempotency: new Idempotency(deps.db, Date.now, (id) => deps.ledger.hasPending(id)),
      maxConcurrentPerAccount: deps.maxConcurrentPerAccount,
      shedLowPriorityAt: deps.shedLowPriorityAt,
      heartbeatMs: deps.heartbeatMs,
      report,
      moderator: deps.moderator,
      sink,
      env: deps.env,
      fetch: deps.fetch,
    }),
  );
  app.get("/v1/models", requireScope("models:read"), modelsHandler(deps.registry));
  // Keys created before usage:read existed have chat:write, which also covers reading their own usage.
  app.get("/v1/generations/:id", requireAnyScope("usage:read", "chat:write"), generationHandler(deps.db, deps.registry));
  app.get("/v1/credits", requireAnyScope("usage:read", "chat:write"), creditsHandler(deps.db));
  return app;
}
