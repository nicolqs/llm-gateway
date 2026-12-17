// Model fallback, data policy filters, key cache, heartbeats, usage endpoints and tokenizer counts.
import { Tiktoken } from "js-tiktoken/lite";
import o200k from "js-tiktoken/ranks/o200k_base";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAccount, createApiKey, revokeApiKey } from "../../src/auth.ts";
import type { Endpoint } from "../../src/providers/types.ts";
import { EXPECTED_TEXT, type Harness, mockEndpoint, readSse, startHarness, user } from "../helpers.ts";

const build = (u: string): Endpoint[] => [
  mockEndpoint(u, "mock-a", { tokenizer: "o200k_base" }),
  mockEndpoint(u, "mock-b", { zdr: true, dataCollection: "deny" }),
  mockEndpoint(u, "mock-c", { dataCollection: "deny" }),
  { ...mockEndpoint(u, "alt-a"), id: "alt-a/alt", model: "mock/alt" },
  { ...mockEndpoint(u, "alt-z", { zdr: true, dataCollection: "deny" }), id: "alt-z/alt", model: "mock/alt" },
];

let h: Harness;
beforeAll(async () => {
  h = await startHarness(build, {}, {}, { heartbeatMs: 60 });
});
afterAll(() => h.close());
beforeEach(async () => h.reset());

const calls = (p: string) => h.stats(p).requests;
const json = async (res: Response) => (await res.json()) as any;
const get = (path: string, key = h.key) => fetch(`${h.url}${path}`, { headers: { authorization: `Bearer ${key}` } });

describe("model fallback (models[])", () => {
  test("when every endpoint of the first model fails, the next model serves, and the response names it", async () => {
    for (const p of ["mock-a", "mock-b", "mock-c"]) h.control(p, { down: true });
    const res = await h.chat({ model: "mock/chat", models: ["mock/alt"], messages: user("hi") });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.model).toBe("mock/alt");
    expect(["alt-a", "alt-z"]).toContain(body.provider);
    expect(h.records[0]!.routing!.models).toEqual(["mock/chat", "mock/alt"]);
    expect(h.records[0]!.attempts.filter((a) => a.endpointId.endsWith("/mock-chat")).length).toBe(3);
    expect(await h.ledger.audit()).toEqual([]);
  });

  test("a fallback is sticky for the session: the next turn starts on the fallback model", async () => {
    for (const p of ["mock-a", "mock-b", "mock-c"]) h.control(p, { down: true });
    const body = { model: "mock/chat", models: ["mock/alt"], session_id: "conv-1", messages: user("turn 1") };
    expect((await json(await h.chat(body))).model).toBe("mock/alt");
    for (const p of ["mock-a", "mock-b", "mock-c"]) h.control(p, { down: false });
    h.gate.breaker.reset();
    const before = calls("mock-a") + calls("mock-b") + calls("mock-c");
    const next = await json(await h.chat({ ...body, messages: user("turn 2") }));
    expect(next.model).toBe("mock/alt");
    expect(calls("mock-a") + calls("mock-b") + calls("mock-c")).toBe(before);
    const other = await json(await h.chat({ ...body, session_id: "conv-2" }));
    expect(other.model).toBe("mock/chat");
    const { session_id: _, ...noSession } = body;
    expect((await json(await h.chat(noSession))).model).toBe("mock/chat");
  });

  test("models alone works, an unknown model is a 404, and model or models is required", async () => {
    expect((await json(await h.chat({ models: ["mock/alt", "mock/chat"], messages: user("hi") }))).model).toBe("mock/alt");
    const unknown = await h.chat({ model: "mock/chat", models: ["typo/model"], messages: user("hi") });
    expect(unknown.status).toBe(404);
    expect((await json(unknown)).error).toMatchObject({ code: "model_not_found", param: "models" });
    const none = await h.chat({ messages: user("hi") });
    expect(none.status).toBe(400);
    const tooMany = await h.chat({ model: "mock/chat", models: ["a", "b", "c", "d", "e"], messages: user("hi") });
    expect(tooMany.status).toBe(400);
    expect(calls("mock-a") + calls("alt-a") + calls("alt-z")).toBe(1);
  });

  test("a model with no eligible endpoint is skipped, not failed", async () => {
    const res = await h.chat({ model: "mock/chat", models: ["mock/alt"], messages: user("hi"), provider: { only: ["alt-a"] } });
    expect((await json(res)).provider).toBe("alt-a");
  });

  test("the hold covers the dearest endpoint of every listed model", async () => {
    const one = h.ledger.estimate(10, [
      { pricing: { version: "v", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 0 }, maxOutputTokens: 4096 },
    ]);
    const t = await createAccount(h.db, "tight", one);
    const key = (await createApiKey(h.db, t)).key;
    expect((await h.chat({ model: "mock/chat", messages: user("hi") }, { key })).status).toBe(200);
  });

  test("models and session_id never reach the provider", async () => {
    await h.chat({ model: "mock/chat", models: ["mock/alt"], session_id: "s", messages: user("hi"), provider: { order: ["mock-a"] } });
    const sent = h.stats("mock-a").lastBody as Record<string, unknown>;
    expect(sent.models).toBeUndefined();
    expect(sent.session_id).toBeUndefined();
    const bad = await h.chat({ model: "mock/chat", messages: user("hi"), provider_options: { "mock-a": { models: ["x"] } } });
    expect(bad.status).toBe(400);
  });
});

describe("data policy filters", () => {
  test("provider.zdr routes only to zero-retention endpoints, and failover never leaves them", async () => {
    for (let i = 0; i < 6; i++)
      expect((await json(await h.chat({ model: "mock/chat", messages: user(`z${i}`), provider: { zdr: true } }))).provider).toBe("mock-b");
    h.control("mock-b", { down: true });
    const res = await h.chat({ model: "mock/chat", messages: user("z"), provider: { zdr: true } });
    expect(res.status).toBe(502);
    expect(calls("mock-a") + calls("mock-c")).toBe(0);
  });

  test("a zdr request with an Idempotency-Key stores no response body", async () => {
    const headers = { "idempotency-key": "zdr-1" };
    const body = { model: "mock/chat", messages: user("zdr idem"), provider: { zdr: true } };
    expect((await h.chat(body, { headers })).status).toBe(200);
    expect(await h.db.get("SELECT status, response_body FROM idempotency_keys WHERE key = 'zdr-1'")).toEqual({
      status: "completed",
      response_body: null,
    });
    const retry = await h.chat(body, { headers });
    expect(retry.status).toBe(409);
    expect((await json(retry)).error.code).toBe("idempotent_stream_completed");
  });

  test("a non-zdr request with an Idempotency-Key replays the stored body", async () => {
    const headers = { "idempotency-key": "plain-1" };
    const body = { model: "mock/chat", messages: user("plain idem") };
    const first = await json(await h.chat(body, { headers }));
    const retry = await h.chat(body, { headers });
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect((await json(retry)).id).toBe(first.id);
  });

  test("data_collection deny excludes providers that may store data", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++)
      seen.add((await json(await h.chat({ model: "mock/chat", messages: user(`d${i}`), provider: { data_collection: "deny" } }))).provider);
    expect([...seen].sort()).toEqual(["mock-b", "mock-c"]);
  });

  test("a key marked zdr-only is enforced even when the request does not ask, and the request cannot loosen it", async () => {
    const key = (await createApiKey(h.db, h.accountId, { zdrOnly: true })).key;
    for (let i = 0; i < 5; i++)
      expect((await json(await h.chat({ model: "mock/chat", messages: user(`k${i}`) }, { key }))).provider).toBe("mock-b");
    expect((await json(await h.chat({ model: "mock/chat", messages: user("k"), provider: { zdr: false } }, { key }))).provider).toBe(
      "mock-b",
    );
    const blocked = await h.chat({ model: "mock/chat", messages: user("k"), provider: { only: ["mock-a"] } }, { key });
    expect(blocked.status).toBe(404);
    expect((await json(blocked)).error.metadata.rejected[0].reasons).toContain("not a zero data retention endpoint");
  });

  test("with a model fallback, policy applies to every model", async () => {
    const key = (await createApiKey(h.db, h.accountId, { zdrOnly: true })).key;
    h.control("mock-b", { down: true });
    const body = await json(await h.chat({ model: "mock/chat", models: ["mock/alt"], messages: user("hi") }, { key }));
    expect(body.provider).toBe("alt-z");
  });

  test("model discovery shows each endpoint's data policy", async () => {
    const { data } = await json(await get("/v1/models"));
    const eps = Object.fromEntries(data.flatMap((m: any) => m.endpoints).map((e: any) => [e.provider, e]));
    expect(eps["mock-a"]).toMatchObject({ zdr: false, data_collection: "allow" });
    expect(eps["mock-b"]).toMatchObject({ zdr: true, data_collection: "deny" });
  });
});

describe("API key cache", () => {
  test("repeated requests read the key from memory", async () => {
    const before = h.keyCache.misses;
    for (let i = 0; i < 5; i++) await h.chat({ model: "mock/chat", messages: user(`c${i}`) });
    expect(h.keyCache.misses - before).toBeLessThanOrEqual(1);
  });

  test("revocation in this process takes effect at once", async () => {
    const k = await createApiKey(h.db, h.accountId);
    expect((await h.chat({ model: "mock/chat", messages: user("hi") }, { key: k.key })).status).toBe(200);
    expect(await revokeApiKey(h.db, k.id, h.keyCache)).toBe(true);
    expect((await h.chat({ model: "mock/chat", messages: user("hi") }, { key: k.key })).status).toBe(401);
  });

  test("a change made by another process is seen after the TTL, and unknown keys are cached briefly", async () => {
    let now = 0;
    const c = await startHarness(undefined, {}, {}, { keyCache: { ttlMs: 1000, negativeTtlMs: 100, now: () => now } });
    try {
      const k = await createApiKey(c.db, c.accountId);
      expect((await c.chat({ model: "mock/chat", messages: user("hi") }, { key: k.key })).status).toBe(200);
      await c.db.run("UPDATE api_keys SET disabled = 1 WHERE id = ?", [k.id]);
      expect((await c.chat({ model: "mock/chat", messages: user("hi") }, { key: k.key })).status).toBe(200);
      now = 1000;
      expect((await c.chat({ model: "mock/chat", messages: user("hi") }, { key: k.key })).status).toBe(401);
      const misses = c.keyCache.misses;
      for (let i = 0; i < 5; i++) await c.chat({ model: "mock/chat", messages: user("hi") }, { key: "sk-gw-nope" });
      expect(c.keyCache.misses - misses).toBe(1);
    } finally {
      await c.close();
    }
  });
});

describe("SSE heartbeats", () => {
  test("an idle stream gets keep-alive comments, and clients still parse it", async () => {
    h.control("mock-a", { tokensPerSec: 4, outputTokens: 4 });
    const { comments, text, done } = await readSse(
      await h.chat({
        model: "mock/chat",
        messages: user("slow"),
        stream: true,
        stream_options: { include_usage: true },
        provider: { order: ["mock-a"] },
      }),
    );
    expect(comments).toBeGreaterThanOrEqual(3);
    expect(text).toBe("w0 w1 w2 w3 ");
    expect(done).toBe(true);
  });

  test("a fast stream gets none", async () => {
    const { comments, text } = await readSse(
      await h.chat({
        model: "mock/chat",
        messages: user("fast"),
        stream: true,
        stream_options: { include_usage: true },
        provider: { order: ["mock-a"] },
      }),
    );
    expect(comments).toBe(0);
    expect(text).toBe(EXPECTED_TEXT);
  });
});

describe("usage endpoints", () => {
  test("GET /v1/generations/{id} returns what was billed, by gen- id or request id", async () => {
    const res = await h.chat({ model: "mock/chat", models: ["mock/alt"], messages: user("hi"), provider: { order: ["mock-a"] } });
    const body = await json(res);
    for (const id of [body.id, res.headers.get("x-request-id")!]) {
      const g = await json(await get(`/v1/generations/${id}`));
      expect(g).toMatchObject({
        id: body.id,
        status: "settled",
        outcome: "success",
        requested_model: "mock/chat",
        model: "mock/chat",
        provider: "mock-a",
        endpoint: "mock-a/mock-chat",
        stream: false,
        usage: { prompt_tokens: body.usage.prompt_tokens, completion_tokens: 12, estimated: false },
        cost_micro_usd: body.usage.cost_micro_usd,
        pricing_version: "v1",
      });
      expect(g.attempts).toHaveLength(1);
      expect(g.latency_ms).toBeGreaterThanOrEqual(0);
    }
  });

  test("a failed request shows its attempts and no charge", async () => {
    h.control("mock-a", { down: true });
    const res = await h.chat(
      { model: "mock/chat", messages: user("hi"), provider: { only: ["mock-a"] } },
      { headers: { "x-request-id": "failed-gen-0001" } },
    );
    expect(res.status).toBe(502);
    const g = await json(await get(`/v1/generations/${res.headers.get("x-request-id")}`));
    expect(g).toMatchObject({ status: "failed", error_code: "all_providers_failed", usage: null, cost_micro_usd: 0 });
    expect(g.attempts.length).toBe(3);
  });

  test("another account cannot read it", async () => {
    const body = await json(await h.chat({ model: "mock/chat", messages: user("hi") }));
    const other = (await createApiKey(h.db, await createAccount(h.db, "other", 1000))).key;
    expect((await get(`/v1/generations/${body.id}`, other)).status).toBe(404);
    expect((await get("/v1/generations/gen-does-not-exist")).status).toBe(404);
  });

  test("GET /v1/credits matches the ledger", async () => {
    await h.chat({ model: "mock/chat", messages: user("hi") });
    const c = await json(await get("/v1/credits"));
    const a = await h.ledger.account(h.accountId);
    expect(c).toMatchObject({
      balance_micro_usd: a.balance_micro,
      reserved_micro_usd: 0,
      available_micro_usd: a.balance_micro,
      spent_micro_usd: a.spent_micro,
    });
    expect(c.balance_usd).toBe(a.balance_micro / 1e6);
    const noScope = (await createApiKey(h.db, h.accountId, { scopes: ["models:read"] })).key;
    expect((await get("/v1/credits", noScope)).status).toBe(403);
  });
});

describe("tokenizer counts when the provider reports no usage", () => {
  const enc = new Tiktoken(o200k);

  test("streaming output is counted with the endpoint's tokenizer and flagged estimated", async () => {
    h.control("mock-a", { omitUsage: true });
    const { chunks, text } = await readSse(
      await h.chat({
        model: "mock/chat",
        messages: user("count me"),
        stream: true,
        stream_options: { include_usage: true },
        provider: { order: ["mock-a"] },
      }),
    );
    expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: enc.encode(text).length, estimated: true });
  });

  test("a prompt with special-token text is counted, not crashed on", async () => {
    h.control("mock-a", { omitUsage: true });
    const res = await h.chat({ model: "mock/chat", messages: user("<|endoftext|> hi"), provider: { order: ["mock-a"] } });
    expect(res.status).toBe(200);
    expect((await json(res)).usage).toMatchObject({ estimated: true });
    const sse = await readSse(
      await h.chat({
        model: "mock/chat",
        messages: user("<|endoftext|> again"),
        stream: true,
        stream_options: { include_usage: true },
        provider: { order: ["mock-a"] },
      }),
    );
    expect(sse.done).toBe(true);
  });

  test("non-streaming output and input too", async () => {
    h.control("mock-a", { omitUsage: true });
    const body = await json(
      await h.chat({ model: "mock/chat", messages: [{ role: "user", content: "語".repeat(50) }], provider: { order: ["mock-a"] } }),
    );
    expect(body.usage.completion_tokens).toBe(enc.encode(EXPECTED_TEXT).length);
    expect(body.usage.prompt_tokens).toBe(4 + enc.encode("語".repeat(50)).length);
    expect(body.usage.estimated).toBe(true);
  });

  test("an endpoint without a tokenizer falls back to the character estimate", async () => {
    h.control("mock-c", { omitUsage: true });
    const body = await json(await h.chat({ model: "mock/chat", messages: user("hi"), provider: { order: ["mock-c"] } }));
    expect(body.usage).toMatchObject({ completion_tokens: Math.ceil(EXPECTED_TEXT.length / 4), estimated: true });
  });
});

describe("settlement failure in the stream path", () => {
  test("the stream still ends and the account slot is freed", async () => {
    const s = await startHarness(undefined, {}, {}, { maxConcurrentPerAccount: 1 });
    try {
      const real = s.ledger.settleOrQueue.bind(s.ledger);
      s.ledger.settleOrQueue = async () => {
        throw new Error("boom");
      };
      const sse = await readSse(
        await s.chat({ model: "mock/chat", stream: true, stream_options: { include_usage: true }, messages: user("x") }),
      );
      expect(sse.done).toBe(true);
      s.ledger.settleOrQueue = real;
      expect((await s.chat({ model: "mock/chat", messages: user("next") })).status).toBe(200);
    } finally {
      await s.close();
    }
  });
});
