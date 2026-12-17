import { DurableObject } from "cloudflare:workers";
import type { DurableObjectNamespace, DurableObjectState, Fetcher, Hyperdrive, MessageBatch, Queue } from "@cloudflare/workers-types";
import { endpoints } from "../config/endpoints.ts";
import evals from "../config/eval-scores.json" with { type: "json" };
import { createAdmin } from "./admin/server.ts";
import { createApp } from "./app.ts";
import { KeyCache } from "./auth.ts";
import { type DeferredItem, Ledger } from "./billing/ledger.ts";
import { connectDb, type Db } from "./db/index.ts";
import { loadTokenizers } from "./gateway/tokenizer.ts";
import { HttpModerator } from "./guardrails/index.ts";
import { runJobs } from "./jobs.ts";
import { LocalRateLimiter } from "./limits/ratelimit.ts";
import { logger } from "./obs/logger.ts";
import { Registry } from "./providers/registry.ts";
import { EndpointGate } from "./reliability/gate.ts";
import { Router } from "./routing/router.ts";

export interface WorkerEnv {
  GATEWAY: DurableObjectNamespace;
  HYPERDRIVE: Pick<Hyperdrive, "connectionString">;
  SETTLE_QUEUE: Pick<Queue<DeferredItem>, "send">;
  /** The mock provider Worker. It has no public URL. */
  MOCK: Pick<Fetcher, "fetch">;
  ADMIN_TOKEN?: string;
  /** Real models stay off until their key is set. */
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  MODERATION_URL?: string;
  MODERATION_API_KEY?: string;
  MARKUP_BPS?: string;
}

const MOCK_URL = "http://mock-provider";
const ROUTER_TICK_MS = 1000;

/** The whole gateway. One instance, so limits, breakers and routing stats live in its memory. */
export class Gateway extends DurableObject<WorkerEnv> {
  private db: Db;
  private ledger: Ledger;
  private router: Router;
  private app: ReturnType<typeof createApp>;
  private admin: ReturnType<typeof createAdmin>;
  private lastTick = Date.now();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    const providerKeys = { OPENAI_API_KEY: env.OPENAI_API_KEY, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY };
    const registry = new Registry(endpoints(MOCK_URL), providerKeys);
    this.db = connectDb(env.HYPERDRIVE.connectionString, 5);
    this.ledger = new Ledger(this.db, { cfg: { markupBps: Number(env.MARKUP_BPS ?? 0) } });
    // Stored, so after a restart a retry still cannot run a request that is about to be charged.
    const { kv } = ctx.storage;
    this.ledger.deferred = {
      has: (id) => kv.get(`deferred:${id}`) !== undefined,
      add: (id) => kv.put(`deferred:${id}`, true),
      delete: (id) => kv.delete(`deferred:${id}`),
    };
    this.ledger.enqueue = async (item) => void (await env.SETTLE_QUEUE.send(item));
    this.ledger.onDeferred = (item, err) => logger.warn({ op: item.op, requestId: item.requestId, err }, "settlement queued for retry");
    this.ledger.onLost = (item, err) => logger.error({ item, err }, "settlement lost, needs manual repair");

    this.router = new Router(registry.all());
    this.router.setEvalScores(evals.scores);
    const gate = new EndpointGate(this.router, { peersOf: registry.peersOf });
    gate.breaker.onTransition = (t) => logger.warn(t, "breaker transition");

    const keyCache = new KeyCache(this.db);
    this.admin = createAdmin({ db: this.db, ledger: this.ledger, keyCache, token: env.ADMIN_TOKEN });
    this.app = createApp({
      db: this.db,
      registry,
      gate,
      limiter: new LocalRateLimiter(),
      ledger: this.ledger,
      keyCache,
      moderator: env.MODERATION_URL ? new HttpModerator(env.MODERATION_URL, env.MODERATION_API_KEY) : undefined,
      env: providerKeys,
      fetch: ((url: string, init: RequestInit) =>
        url.startsWith(MOCK_URL) ? env.MOCK.fetch(url, init as never) : fetch(url, init)) as typeof fetch,
    });

    const warmUp = Promise.all([loadTokenizers(registry.all()), this.ledger.recordPricing(registry.all())]);
    ctx.waitUntil(warmUp.catch((err) => logger.error({ err }, "warm up failed")));
  }

  fetch(request: Request): Response | Promise<Response> {
    if (Date.now() - this.lastTick >= ROUTER_TICK_MS) {
      this.lastTick = Date.now();
      this.router.tick();
    }
    return new URL(request.url).pathname.startsWith("/admin/") ? this.admin(request) : this.app.fetch(request);
  }

  retryDeferred(item: DeferredItem): Promise<void> {
    return this.ledger.retryDeferred(item);
  }

  runJobs(): Promise<string[]> {
    return runJobs(this.db, this.ledger);
  }
}

const gateway = (env: WorkerEnv) =>
  env.GATEWAY.get(env.GATEWAY.idFromName("main"), { locationHint: "enam" }) as unknown as Pick<
    Gateway,
    "fetch" | "retryDeferred" | "runJobs"
  >;

// Streaming token by token in JavaScript does not fit the 10 ms CPU limit of a free Worker, so this only forwards.
export default {
  fetch: (request: Request, env: WorkerEnv) => gateway(env).fetch(request),

  async queue(batch: MessageBatch<DeferredItem>, env: WorkerEnv): Promise<void> {
    for (const msg of batch.messages) {
      try {
        await gateway(env).retryDeferred(msg.body);
        msg.ack();
      } catch (err) {
        logger.error({ item: msg.body, attempts: msg.attempts, err }, "settlement retry failed");
        msg.retry();
      }
    }
  },

  async scheduled(_event: unknown, env: WorkerEnv): Promise<void> {
    const failed = await gateway(env).runJobs();
    if (failed.length) throw new Error(`jobs failed: ${failed.join(", ")}`);
  },
};
