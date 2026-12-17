import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../src/app.ts";
import { createAccount, createApiKey, hashKey, KeyCache } from "../../src/auth.ts";
import { Idempotency } from "../../src/billing/idempotency.ts";
import type { Db } from "../../src/db/index.ts";
import { LocalRateLimiter, type RateLimiter } from "../../src/limits/ratelimit.ts";
import { logger } from "../../src/obs/logger.ts";
import { type Harness, mockEndpoint, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.reset());

const json = async (res: Response) => (await res.json()) as any;
const get = (path: string, key = h.key) => fetch(`${h.url}${path}`, { headers: { authorization: `Bearer ${key}` } });
const post = (body: string, headers: Record<string, string> = {}) =>
  fetch(`${h.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${h.key}`, ...headers },
    body,
  });
const keyIdOf = async (accountId: string) =>
  (await h.db.get<{ id: string }>("SELECT id FROM api_keys WHERE account_id = ? ORDER BY created_at LIMIT 1", [accountId]))!.id;

function failing(db: Db, method: "get" | "run"): Db {
  return new Proxy(db, {
    get(t, p) {
      if (p === method) return async () => Promise.reject(new Error("connection refused"));
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

const appWith = (over: Partial<Parameters<typeof createApp>[0]>) =>
  createApp({
    db: h.db,
    registry: h.registry,
    gate: h.gate,
    ledger: h.ledger,
    limiter: new LocalRateLimiter(),
    keyCache: new KeyCache(h.db),
    env: {},
    ...over,
  });
const authed = (path: string, init: RequestInit = {}) =>
  new Request(`http://gw${path}`, {
    ...init,
    headers: { authorization: `Bearer ${h.key}`, "content-type": "application/json", ...init.headers },
  });

describe("app", () => {
  test("without a sink, request records go to the logger", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    try {
      const app = appWith({});
      const res = await app.fetch(
        authed("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "mock/chat", messages: user("hi") }) }),
      );
      expect(res.status).toBe(200);
      const call = info.mock.calls.find((c) => c[1] === "request");
      expect(call?.[0]).toMatchObject({ status: "success", model: "mock/chat" });
    } finally {
      info.mockRestore();
    }
  });

  test("readyz is 503 when the database is down or does not answer within a second", async () => {
    const ready = (db: Db) => appWith({ db }).fetch(new Request("http://gw/readyz"));
    expect((await ready(h.db)).status).toBe(200);
    expect((await ready(failing(h.db, "get"))).status).toBe(503);
    expect((await ready({ ...h.db, get: () => new Promise(() => {}) })).status).toBe(503);
  });

  test("an unknown path answers 404 not_found", async () => {
    const res = await fetch(`${h.url}/nope`);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: { message: "Not found.", type: "not_found_error", code: "not_found" } });
  });

  test("an unexpected error answers 500 internal_error and is logged", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const app = appWith({ db: failing(h.db, "get") });
    const res = await app.fetch(authed("/v1/credits"));
    expect(res.status).toBe(500);
    expect((await json(res)).error.code).toBe("internal_error");
    expect(error.mock.calls[0]?.[1]).toBe("unhandled error");
    error.mockRestore();
  });

  test("when the idempotency store fails, the request is refused with 503 ledger_unavailable and nothing is sent", async () => {
    const app = appWith({ db: failing(h.db, "run") });
    const res = await app.fetch(
      authed("/v1/chat/completions", {
        method: "POST",
        headers: { "idempotency-key": randomUUID() },
        body: JSON.stringify({ model: "mock/chat", messages: user("hi") }),
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect((await json(res)).error.code).toBe("ledger_unavailable");
    expect(["mock-a", "mock-b", "mock-c"].map((p) => h.stats(p).requests)).toEqual([0, 0, 0]);
  });

  test("an idempotency key held by an expired request with no pending settle is taken over", async () => {
    const body = { model: "mock/chat", messages: user("expired takeover") };
    const old = `req_${randomUUID()}`;
    const idem = randomUUID();
    await h.ledger.reserve({
      requestId: old,
      accountId: h.accountId,
      apiKeyId: await keyIdOf(h.accountId),
      model: "mock/chat",
      stream: false,
      estInputTokens: 1,
      estOutputTokens: 1,
      amountMicro: 1,
    });
    await h.db.run("UPDATE requests SET status = 'expired' WHERE id = ?", [old]);
    await h.db.run(
      "INSERT INTO idempotency_keys (account_id, key, request_hash, request_id, status, created_at) VALUES (?, ?, ?, ?, 'in_progress', ?)",
      [h.accountId, idem, Idempotency.hash(body), old, Date.now()],
    );
    const res = await h.chat(body, { headers: { "idempotency-key": idem } });
    expect(res.status).toBe(200);
    const row = await h.db.get<{ request_id: string; status: string }>(
      "SELECT request_id, status FROM idempotency_keys WHERE account_id = ? AND key = ?",
      [h.accountId, idem],
    );
    expect(row).toEqual({ request_id: res.headers.get("x-request-id"), status: "completed" });
  });
});

describe("request validation", () => {
  test("an Idempotency-Key longer than 255 characters is refused", async () => {
    const res = await h.chat({ model: "mock/chat", messages: user("hi") }, { headers: { "idempotency-key": "k".repeat(256) } });
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("invalid_idempotency_key");
  });

  test("a body that is not JSON is refused with invalid_json", async () => {
    const res = await post("{not json");
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({ code: "invalid_json", message: "Request body is not valid JSON." });
  });

  test("an unknown nested parameter is named with its full path", async () => {
    const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: { bogus: true } });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({ code: "unsupported_parameter", param: "provider.bogus" });
  });

  test("a JSON body that is not an object is reported against body without a param", async () => {
    const res = await post("[]");
    expect(res.status).toBe(400);
    const { error } = await json(res);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toMatch(/^body: /);
    expect(error.param).toBeUndefined();
  });
});

describe("limiter failures", () => {
  test("a limiter that throws an unexpected error fails the request with 500 internal_error and a failed record", async () => {
    const limiter: RateLimiter = Object.assign(new LocalRateLimiter(), {
      admit: async () => Promise.reject(new Error("limiter bug")),
    });
    const x = await startHarness(undefined, {}, {}, { limiter, db: h.db });
    try {
      const res = await x.chat({ model: "mock/chat", messages: user("hi") });
      expect(res.status).toBe(500);
      expect((await json(res)).error.code).toBe("internal_error");
      expect(x.records[0]).toMatchObject({ status: "failed", errorCode: "internal_error" });
    } finally {
      await x.close();
    }
  });

  test("failed TPM returns are counted as swallowed errors on success and on failure", async () => {
    const limiter: RateLimiter = Object.assign(new LocalRateLimiter(), {
      adjust: async () => Promise.reject(new Error("limiter down")),
    });
    const x = await startHarness(undefined, {}, {}, { limiter, db: h.db });
    try {
      const ok = await x.chat({ model: "mock/chat", messages: user("hi") });
      expect(ok.status).toBe(200);
      for (const p of ["mock-a", "mock-b", "mock-c"]) x.control(p, { down: true });
      const bad = await x.chat({ model: "mock/chat", messages: user("hi") });
      expect(bad.status).toBeGreaterThanOrEqual(500);
      await new Promise((r) => setTimeout(r, 20));
      const sites = x.events.filter((e) => e.event === "swallowed_error").map((e) => e.site);
      expect(sites).toEqual(["tpm_adjust", "tpm_release"]);
    } finally {
      await x.close();
    }
  });
});

describe("load shedding", () => {
  test("low priority requests are shed first near capacity", async () => {
    const x = await startHarness((u) => [mockEndpoint(u, "mock-a")], {}, { concurrency: { initial: 5 } });
    try {
      const ask = { model: "mock/chat", messages: user("hi") };
      const low = (await createApiKey(x.db, x.accountId, { priority: "low" })).key;
      expect((await x.chat(ask, { key: low })).status).toBe(200);
      x.control("mock-a", { ttftMs: 400 });
      const busy = Array.from({ length: 4 }, () => x.chat(ask));
      await expect.poll(() => x.gate.limiter.inflight("mock-a/mock-chat")).toBe(4);
      const shed = await x.chat(ask, { key: low });
      expect(shed.status).toBe(429);
      expect(shed.headers.get("retry-after")).toBe("1");
      expect((await json(shed)).error.code).toBe("shed_low_priority");
      expect((await Promise.all(busy)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    } finally {
      await x.close();
    }
  });
});

describe("json bookkeeping", () => {
  test("a failure recording a JSON completion is counted and the request is still settled", async () => {
    const pin = vi.spyOn(h.gate.router, "pin").mockImplementationOnce(() => {
      throw new Error("pin failed");
    });
    try {
      const res = await h.chat({ model: "mock/chat", messages: user("hi") });
      expect(res.status).toBe(200);
      const row = await h.db.get<{ status: string }>("SELECT status FROM requests WHERE id = ?", [res.headers.get("x-request-id")]);
      expect(row?.status).toBe("settled");
      expect(h.events).toContainEqual({ event: "swallowed_error", site: "json_bookkeeping" });
    } finally {
      pin.mockRestore();
    }
  });
});

describe("routing", () => {
  test("allow_fallbacks false tries only the first ranked endpoint", async () => {
    for (const p of ["mock-a", "mock-b", "mock-c"]) h.control(p, { down: true });
    const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: { allow_fallbacks: false } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    const endpoints = new Set(h.records[0]!.attempts.map((a) => a.endpointId));
    expect(endpoints.size).toBe(1);
  });
});

describe("auth", () => {
  test("an account created with no balance has no initial credit entry", async () => {
    const id = await createAccount(h.db, "empty", 0);
    const rows = await h.db.all("SELECT * FROM ledger_entries WHERE account_id = ?", [id]);
    expect(rows).toEqual([]);
    const { key } = await createApiKey(h.db, id);
    const credits = await json(await get("/v1/credits", key));
    expect(credits).toMatchObject({ balance_micro_usd: 0, available_micro_usd: 0, balance_usd: 0 });
  });

  test("a key created as zero data retention only and denying data collection is loaded with both flags", async () => {
    const { key } = await createApiKey(h.db, h.accountId, { zdrOnly: true, denyDataCollection: true });
    expect(await new KeyCache(h.db).get(hashKey(key))).toMatchObject({ zdrOnly: true, denyDataCollection: true });
  });

  test("a full key cache evicts the least recently used key, not every key", async () => {
    const [a, b, c] = [await createApiKey(h.db, h.accountId), await createApiKey(h.db, h.accountId), await createApiKey(h.db, h.accountId)];
    const cache = new KeyCache(h.db, { maxEntries: 2 });
    await cache.get(hashKey(a.key));
    await cache.get(hashKey(b.key));
    await cache.get(hashKey(a.key));
    await cache.get(hashKey(c.key));
    expect(cache).toMatchObject({ hits: 1, misses: 3 });
    await cache.get(hashKey(a.key));
    await cache.get(hashKey(c.key));
    expect(cache).toMatchObject({ hits: 3, misses: 3 });
    await cache.get(hashKey(b.key));
    expect(cache).toMatchObject({ hits: 3, misses: 4 });
  });
});

describe("usage", () => {
  test("a pending generation with no attempts has null provider, model, finish time, latency and cost", async () => {
    const requestId = `req_${randomUUID()}`;
    await h.ledger.reserve({
      requestId,
      accountId: h.accountId,
      apiKeyId: await keyIdOf(h.accountId),
      model: "mock/chat",
      stream: true,
      estInputTokens: 1,
      estOutputTokens: 1,
      amountMicro: 1,
    });
    const res = await get(`/v1/generations/${requestId}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      id: `gen-${requestId}`,
      status: "pending",
      model: null,
      provider: null,
      endpoint: null,
      stream: true,
      finished_at: null,
      latency_ms: null,
      usage: null,
      cost_micro_usd: null,
      attempts: [],
    });
  });
});
