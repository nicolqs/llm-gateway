import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { createMockProvider, type Profile } from "../llm-mock-provider/app.ts";
import { mulberry32 } from "../llm-mock-provider/rng.ts";
import { createApp } from "../src/app.ts";
import { createAccount, createApiKey, KeyCache, type KeyCacheOptions } from "../src/auth.ts";
import { type BillingConfig, type DeferredItem, Ledger } from "../src/billing/ledger.ts";
import { type Db, openTestDb } from "../src/db/index.ts";
import type { RequestRecord } from "../src/gateway/record.ts";
import { loadTokenizers } from "../src/gateway/tokenizer.ts";
import type { Moderator } from "../src/guardrails/index.ts";
import { LocalRateLimiter, type RateLimiter } from "../src/limits/ratelimit.ts";
import { type Registry as Reg, Registry } from "../src/providers/registry.ts";
import type { Endpoint } from "../src/providers/types.ts";
import type { Transition } from "../src/reliability/breaker.ts";
import { EndpointGate, type ReliabilityConfig } from "../src/reliability/gate.ts";
import { Router, type RouterConfig } from "../src/routing/router.ts";

function listen(fetch: (req: Request) => Response | Promise<Response>): Promise<{ server: ServerType; url: string }> {
  return new Promise((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) =>
      resolve({ server, url: `http://127.0.0.1:${info.port}` }),
    );
  });
}

export function mockEndpoint(mockUrl: string, provider: string, over: Partial<Endpoint> = {}): Endpoint {
  return {
    id: `${provider}/mock-chat`,
    provider,
    adapter: "openai/v1",
    baseUrl: `${mockUrl}/${provider}/v1`,
    model: "mock/chat",
    upstreamModel: "mock-chat",
    region: "us",
    contextLength: 128000,
    maxOutputTokens: 4096,
    capabilities: { tools: true, vision: true, jsonMode: true, jsonSchema: true },
    pricing: { version: "v1", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 100_000 },
    ...over,
  };
}

export interface Harness {
  url: string;
  mockUrl: string;
  key: string;
  accountId: string;
  db: Db;
  records: RequestRecord[];
  router: Router;
  gate: EndpointGate;
  ledger: Ledger;
  /** Settlements the ledger sent to the retry queue. */
  queue: DeferredItem[];
  registry: Reg;
  /** Events the app reported: refused requests, guardrail hits, swallowed errors. */
  events: ({ event: string } & Record<string, unknown>)[];
  keyCache: KeyCache;
  transitions: Transition[];
  mock: ReturnType<typeof createMockProvider>;
  control(provider: string, profile: Partial<Profile>): void;
  /** Clears mock provider profiles, breaker and limiter state, and collected records. */
  reset(): void;
  stats(provider: string): ReturnType<ReturnType<typeof createMockProvider>["state"]>;
  chat(body: unknown, init?: { key?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response>;
  close(): Promise<void>;
}

export async function startHarness(
  build: (mockUrl: string) => Endpoint[] = (u) => [
    mockEndpoint(u, "mock-a"),
    mockEndpoint(u, "mock-b", {
      region: "eu",
      pricing: { version: "v1", inputPerM: 500_000, outputPerM: 1_500_000, cachedInputPerM: 250_000 },
    }),
    mockEndpoint(u, "mock-c", {
      adapter: "anthropic/2026-10-21",
      capabilities: { tools: true, vision: true, jsonMode: false, jsonSchema: false },
      pricing: { version: "v1", inputPerM: 600_000, outputPerM: 1_200_000, cachedInputPerM: 60_000 },
    }),
  ],
  routerCfg: Partial<RouterConfig> = {},
  relCfg: Partial<ReliabilityConfig> = {},
  opts: {
    billing?: Partial<BillingConfig>;
    limiter?: RateLimiter;
    balanceMicro?: number;
    maxConcurrentPerAccount?: number;
    maxBodyBytes?: number;
    maxBodyBytesInFlight?: { total: number; perAccount: number };
    heartbeatMs?: number;
    keyCache?: KeyCacheOptions;
    /** Use this database (another harness's) instead of a new one. The caller closes it. */
    db?: Db;
    moderator?: Moderator;
    shedLowPriorityAt?: number;
  } = {},
): Promise<Harness> {
  const mock = createMockProvider(42);
  const mockSrv = await listen(mock.app.fetch);
  const db = opts.db ?? (await openTestDb());
  const accountId = await createAccount(db, "test", opts.balanceMicro ?? 10_000_000_000);
  const { key } = await createApiKey(db, accountId);
  const records: RequestRecord[] = [];
  const registry = new Registry(build(mockSrv.url), {});
  await loadTokenizers(registry.all());
  const router = new Router(registry.all(), { cfg: routerCfg, rng: mulberry32(7) });
  const gate = new EndpointGate(router, {
    cfg: { backoffBaseMs: 1, backoffCapMs: 5, minRequestTimeoutMs: 50, ...relCfg },
    rng: mulberry32(11),
    peersOf: registry.peersOf,
  });
  const ledger = new Ledger(db, { cfg: opts.billing });
  const queue: DeferredItem[] = [];
  ledger.enqueue = async (item) => void queue.push(item);
  await ledger.recordPricing(registry.all());
  const limiter = opts.limiter ?? new LocalRateLimiter();
  const transitions: Transition[] = [];
  gate.breaker.onTransition = (t) => transitions.push(t);
  const events: Harness["events"] = [];
  const keyCache = new KeyCache(db, opts.keyCache);
  const app = createApp({
    db,
    registry,
    gate,
    ledger,
    limiter,
    report: (event, fields) => events.push({ event, ...fields }),
    keyCache,
    heartbeatMs: opts.heartbeatMs,
    maxConcurrentPerAccount: opts.maxConcurrentPerAccount,
    shedLowPriorityAt: opts.shedLowPriorityAt,
    maxBodyBytes: opts.maxBodyBytes,
    maxBodyBytesInFlight: opts.maxBodyBytesInFlight,
    moderator: opts.moderator,
    sink: (r) => records.push(r),
    env: {},
  });
  const gw = await listen(app.fetch);
  return {
    url: gw.url,
    mockUrl: mockSrv.url,
    key,
    accountId,
    db,
    records,
    router,
    gate,
    ledger,
    queue,
    registry,
    events,
    keyCache,
    transitions,
    mock,
    control: (provider, profile) => void Object.assign(mock.state(provider).profile, profile),
    stats: (provider) => mock.state(provider),
    reset: () => {
      mock.reset();
      gate.breaker.reset();
      gate.limiter.reset();
      records.length = 0;
      transitions.length = 0;
      events.length = 0;
    },
    chat: (body, init = {}) =>
      fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${init.key ?? key}`, ...init.headers },
        body: JSON.stringify(body),
        signal: init.signal,
      }),
    close: async () => {
      await Promise.all([gw.server, mockSrv.server].map((s) => new Promise((r) => s.close(() => r(null)))));
      if (!opts.db) await db.close();
    },
  };
}

export interface SseChunk {
  error?: { code: string; message: string };
  provider?: string;
  choices?: {
    delta: {
      role?: string;
      content?: string;
      tool_calls?: { index: number; id?: string; function: { name?: string; arguments?: string } }[];
    };
    finish_reason: string | null;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    estimated?: boolean;
    recovered?: boolean;
    cost_micro_usd?: number;
    prompt_tokens_details: { cached_tokens: number };
  };
}

export function parseSseText(raw: string) {
  const all = raw.split("\n\n").filter(Boolean);
  const comments = all.filter((f) => f.startsWith(": ")).length;
  const ids: number[] = [];
  const payloads = all
    .filter((f) => !f.startsWith(": "))
    .map((f) => {
      const m = /^(?:id: (\d+)\n)?data: (.*)$/s.exec(f);
      if (!m) throw new Error(`bad SSE frame: ${JSON.stringify(f)}`);
      if (m[1]) ids.push(Number(m[1]));
      return m[2]!;
    });
  return { comments, ids, payloads };
}

export async function readSse(
  res: Response,
): Promise<{ chunks: SseChunk[]; done: boolean; text: string; raw: string; comments: number; ids: number[] }> {
  const raw = await res.text();
  const { comments, ids, payloads } = parseSseText(raw);
  const done = payloads.at(-1) === "[DONE]";
  const chunks = payloads.filter((p) => p !== "[DONE]").map((p) => JSON.parse(p) as SseChunk);
  const text = chunks.map((c) => c.choices?.[0]?.delta.content ?? "").join("");
  return { chunks, done, text, raw, comments, ids };
}

export const user = (content: string) => [{ role: "user", content }];
export const EXPECTED_TEXT = Array.from({ length: 12 }, (_, i) => `w${i} `).join("");
