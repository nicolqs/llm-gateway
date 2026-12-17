import { afterEach, expect, test } from "vitest";
import { endpoints } from "../../config/endpoints.ts";
import { createAccount, createApiKey } from "../../src/auth.ts";
import { providerCost } from "../../src/billing/pricing.ts";
import { countTokens, loadTokenizers } from "../../src/gateway/tokenizer.ts";
import { BodyBudget } from "../../src/limits/bodybytes.ts";
import { type Harness, mockEndpoint, readSse, startHarness, user } from "../helpers.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ID = "mock-a/mock-chat";
const ask = { model: "mock/chat", messages: user("hi") };
const one =
  (over = {}) =>
  (u: string) => [mockEndpoint(u, "mock-a", over)];
const errorCode = async (res: Response) => ((await res.json()) as any).error.code;

let h: Harness;
afterEach(() => h?.close());

test("an endpoint's own timeouts replace the defaults", async () => {
  const timeouts = { firstTokenMs: 2000, attemptMs: 2000, stallMs: 2000 };
  h = await startHarness(one({ timeouts }), {}, { firstTokenDeadlineMs: 50, attemptTimeoutMs: 50, stallTimeoutMs: 50 });
  h.control("mock-a", { ttftMs: 200, tokensPerSec: 10, outputTokens: 2 });
  expect((await readSse(await h.chat({ ...ask, stream: true }))).done).toBe(true);
  expect((await h.chat(ask)).status).toBe(200);
  expect(h.records.map((r) => [r.status, r.attempts.length])).toEqual([
    ["success", 1],
    ["success", 1],
  ]);
});

test("a request that timed out is not sent to the same endpoint again", async () => {
  h = await startHarness(one(), {}, { firstTokenDeadlineMs: 50 });
  h.control("mock-a", { ttftMs: 500 });
  expect((await h.chat({ ...ask, stream: true })).status).toBe(502);
  expect(h.records[0]!.attempts).toHaveLength(1);
});

test("options that change the provider's price are refused", async () => {
  h = await startHarness(one());
  for (const extra of [
    { service_tier: "fast" },
    { service_tier: "flex" },
    { provider_options: { "mock-a": { service_tier: "priority" } } },
    { provider_options: { "mock-a": { speed: "fast" } } },
    { provider_options: { "mock-a": { inference_geo: "us" } } },
    { provider_options: { "mock-a": { cache_control: { type: "ephemeral", ttl: "1h" } } } },
  ])
    expect((await h.chat({ ...ask, ...extra })).status, JSON.stringify(extra)).toBe(400);
  expect((await h.chat({ ...ask, provider_options: { "mock-a": { cache_control: { type: "ephemeral" } } } })).status).toBe(200);
});

test("body bytes are limited per account and in total, and given back", () => {
  const b = new BodyBudget(10, 6);
  const first = b.take("a", 6)!;
  expect(b.take("a", 1)).toBeUndefined();
  expect(b.take("b", 5)).toBeUndefined();
  first.shrink(2);
  expect(b.take("a", 4)).toBeDefined();
  first.release();
  first.release();
  expect(b.used("a")).toBe(4);
});

test("a running stream holds its body bytes until it ends", async () => {
  h = await startHarness(one(), {}, {}, { maxBodyBytesInFlight: { total: 5000, perAccount: 3000 } });
  h.control("mock-a", { ttftMs: 5, tokensPerSec: 40 });
  const big = { model: "mock/chat", messages: user("x".repeat(2000)) };
  const stream = await h.chat({ ...big, stream: true });
  const refused = await h.chat(big);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("1");
  expect(await errorCode(refused)).toBe("too_many_large_requests");
  await readSse(stream);
  expect((await h.chat(big)).status).toBe(200);
  expect((await h.chat({ ...big, nope: 1 })).status).toBe(400);
  expect((await h.chat(big)).status).toBe(200);
});

test.each([true, false])("a client that leaves before the answer pays for the prompt (stream: %s)", async (stream) => {
  h = await startHarness(one());
  h.control("mock-a", { ttftMs: 1000 });
  const acct = await createAccount(h.db, "leaver", 1_000_000);
  const { key } = await createApiKey(h.db, acct);
  const ac = new AbortController();
  const headers = { "idempotency-key": "again" };
  const gone = h.chat({ ...ask, stream }, { key, headers, signal: ac.signal }).catch(() => undefined);
  await expect.poll(() => h.stats("mock-a").active).toBe(1);
  ac.abort();
  await gone;
  await expect.poll(() => h.records.length).toBe(1);
  const charge = h.records[0]!.chargeMicro!;
  expect(charge).toBeGreaterThan(0);
  expect(h.records[0]).toMatchObject({ status: "client_disconnect", usage: { outputTokens: 0, estimated: true } });
  expect(await h.ledger.account(acct)).toMatchObject({ balance_micro: 1_000_000 - charge, reserved_micro: 0, spent_micro: charge });
  expect(await h.ledger.audit()).toEqual([]);
  await expect.poll(() => h.stats("mock-a").active).toBe(0);
  h.control("mock-a", { ttftMs: 5 });
  expect((await h.chat({ ...ask, stream }, { key, headers })).status).toBe(200);
});

test("a client that leaves while the ledger fails still frees its slot", async () => {
  h = await startHarness(one(), {}, {}, { maxConcurrentPerAccount: 1 });
  h.control("mock-a", { ttftMs: 500 });
  const { settleOrQueue } = h.ledger;
  h.ledger.settleOrQueue = async () => {
    throw new Error("down");
  };
  const ac = new AbortController();
  const gone = h.chat(ask, { signal: ac.signal }).catch(() => undefined);
  await expect.poll(() => h.stats("mock-a").active).toBe(1);
  ac.abort();
  await gone;
  await expect.poll(() => h.events).toContainEqual(expect.objectContaining({ event: "swallowed_error", site: "settle_cut" }));
  h.ledger.settleOrQueue = settleOrQueue;
  h.control("mock-a", { ttftMs: 5 });
  expect((await h.chat(ask)).status).toBe(200);
});

test("the first token of a probe frees the endpoint for other requests", async () => {
  h = await startHarness(one(), {}, { breaker: { cooldownMs: 100 } });
  h.control("mock-a", { down: true });
  while (h.gate.breaker.state(ID) !== "open") await (await h.chat(ask)).text();
  h.control("mock-a", { down: false, tokensPerSec: 20 });
  await wait(120);
  h.router.tick();
  const long = await h.chat({ ...ask, stream: true });
  expect((await h.chat(ask)).status).toBe(200);
  expect(h.gate.breaker.state(ID)).toBe("closed");
  expect((await readSse(long)).done).toBe(true);
});

test("a continued stream stays inside the request's token limit", async () => {
  h = await startHarness((u) => [mockEndpoint(u, "mock-a"), mockEndpoint(u, "mock-b")]);
  h.control("mock-a", { disconnectAfterTokens: 6 });
  const body = { ...ask, stream: true, stream_recovery: true, max_tokens: 8, provider: { order: ["mock-a", "mock-b"] } };
  await readSse(await h.chat(body));
  const last = h.stats("mock-b").lastBody as { max_completion_tokens: number };
  expect(last.max_completion_tokens).toBeLessThan(8);
  expect(h.records[0]!.usage!.outputTokens).toBe(8);
});

test("an unknown key while the database is down gets 503 with Retry-After", async () => {
  h = await startHarness(one());
  const { get } = h.db;
  h.db.get = async () => {
    throw new Error("down");
  };
  const res = await h.chat(ask);
  h.db.get = get;
  expect(res.status).toBe(503);
  expect(res.headers.get("retry-after")).toBe("1");
  expect(await errorCode(res)).toBe("auth_unavailable");
});

test("cache writes are charged at their own price, and the real endpoints have one", () => {
  const p = { version: "v", inputPerM: 100_000, outputPerM: 0, cachedInputPerM: 10_000, cacheWritePerM: 125_000 };
  expect(providerCost(p, { inputTokens: 1000, cachedInputTokens: 200, cacheWriteTokens: 400, outputTokens: 0 })).toBe(40 + 2 + 50);
  for (const e of endpoints("")) if ("apiKeyEnv" in e) expect(e.pricing.cacheWritePerM).toBe(e.pricing.inputPerM * 1.25);
});

test("a cut gpt-6-luna stream is counted with its tokenizer, not by text length", async () => {
  const luna = endpoints("").find((e) => e.id === "openai/gpt-6-luna")!;
  await loadTokenizers([luna]);
  expect(countTokens(luna, "1 2 3 4 5 6 7 8 ")).toBe(16);
});
