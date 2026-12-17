import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { EXPECTED_TEXT, type Harness, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness(
    undefined,
    {},
    {
      firstTokenDeadlineMs: 450,
      attemptTimeoutMs: 450,
      stallTimeoutMs: 360,
      breaker: { cooldownMs: 450 },
      concurrency: { initial: 2 },
    },
  );
});
afterAll(() => h.close());
beforeEach(() => h.reset());

const AB = { order: ["mock-a", "mock-b"], only: ["mock-a", "mock-b"] };
const ask = (extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  h.chat({ model: "mock/chat", messages: user("hi"), provider: AB, ...extra }, { headers });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("provider outage: breaker opens, traffic moves, then recovers through half-open", async () => {
  h.control("mock-a", { down: true });
  for (let i = 0; i < 8; i++) {
    const res = await ask();
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).provider).toBe("mock-b");
  }
  expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("open");
  expect(h.stats("mock-a").requests).toBe(5);
  expect(h.records.slice(5).every((r) => r.attempts.length === 1)).toBe(true);
  h.router.tick();
  expect(h.router.weight("mock-a/mock-chat")).toBe(0);

  h.control("mock-a", { down: false });
  await sleep(480);
  expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("half_open");
  h.router.tick();
  expect(h.router.weight("mock-a/mock-chat")).toBeCloseTo(h.router.cfg.floor);
  for (let i = 0; i < 2; i++) expect(((await (await ask()).json()) as any).provider).toBe("mock-a");
  expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("closed");
  expect(h.transitions.map((t) => `${t.from}>${t.to}`)).toEqual(["closed>open", "open>half_open", "half_open>closed"]);
});

test("a failed recovery probe reopens the breaker with a longer cooldown", async () => {
  h.control("mock-a", { down: true });
  for (let i = 0; i < 5; i++) await ask();
  await sleep(480);
  await ask();
  expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("open");
  expect(h.transitions.filter((t) => t.to === "open").map((t) => t.cooldownMs)).toEqual([450, 900]);
});

test("latency spike: first-token deadline cancels the slow attempt and fails over", async () => {
  h.control("mock-a", { ttftMs: 1800 });
  const t0 = Date.now();
  const res = await ask({ stream: true, stream_options: { include_usage: true } });
  const { chunks, text } = await readSse(res);
  expect(chunks[0]!.provider).toBe("mock-b");
  expect(text).toBe(EXPECTED_TEXT);
  expect(Date.now() - t0).toBeLessThan(1500);
  const [slow, ok] = h.records[0]!.attempts;
  expect(slow).toMatchObject({ provider: "mock-a", status: "timeout", errorCode: "first_token_timeout", ambiguous: true });
  expect(ok).toMatchObject({ provider: "mock-b", status: "success" });
  await expect.poll(() => h.stats("mock-a").active).toBe(0);
});

test("non-streaming attempt timeout fails over too", async () => {
  h.control("mock-a", { ttftMs: 1800 });
  const res = await ask();
  expect(((await res.json()) as any).provider).toBe("mock-b");
  expect(h.records[0]!.attempts[0]).toMatchObject({ status: "timeout", errorCode: "upstream_timeout" });
});

test("429 storm: Retry-After pauses the endpoint, later requests do not touch it", async () => {
  h.control("mock-a", { rateLimitRate: 1, retryAfterSec: 30 });
  for (let i = 0; i < 6; i++) expect(((await (await ask()).json()) as any).provider).toBe("mock-b");
  expect(h.stats("mock-a").requests).toBe(1);
  expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("closed");
  expect(h.gate.breaker.retryInMs("mock-a/mock-chat")).toBeGreaterThan(25_000);
  expect(h.records[1]!.attempts).toHaveLength(1);
});

test("everything paused: explicit 503 with Retry-After, no upstream calls", async () => {
  for (const p of ["mock-a", "mock-b"]) h.control(p, { rateLimitRate: 1, retryAfterSec: 9 });
  expect((await ask()).status).toBe(429);
  const res = await ask();
  expect(res.status).toBe(503);
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(8);
  expect(((await res.json()) as any).error.code).toBe("no_available_endpoint");
  expect(h.stats("mock-a").requests + h.stats("mock-b").requests).toBe(2);
});

test("stalled stream: detected, ended with an error, upstream cancelled, never restarted", async () => {
  h.control("mock-a", { stallAfterTokens: 3 });
  const t0 = Date.now();
  const { chunks, text, done } = await readSse(await ask({ stream: true, stream_options: { include_usage: true } }));
  expect(Date.now() - t0).toBeLessThan(1800);
  expect(text).toBe("w0 w1 w2 ");
  expect(chunks.at(-2)).toMatchObject({ error: { code: "upstream_stream_stalled" } });
  expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: 3, estimated: true });
  expect(done).toBe(true);
  expect(h.stats("mock-b").requests).toBe(0);
  await expect.poll(() => h.stats("mock-a").cancelled).toBe(1);
  expect(h.records[0]).toMatchObject({ status: "partial", errorCode: "upstream_stream_stalled" });
  expect(h.records[0]!.attempts[0]).toMatchObject({ status: "partial", ambiguous: true });
});

test("total deadline ends a long stream", async () => {
  h.control("mock-a", { outputTokens: 2000, tokensPerSec: 100 });
  const t0 = Date.now();
  const { chunks, done } = await readSse(
    await ask({ stream: true, stream_options: { include_usage: true } }, { "x-request-timeout-ms": "600" }),
  );
  expect(Date.now() - t0).toBeLessThan(1800);
  expect(chunks.at(-2)!.error!.code).toBe("deadline_exceeded");
  expect(done).toBe(true);
  await expect.poll(() => h.stats("mock-a").active).toBe(0);
});

test("deadline before any output returns 504", async () => {
  for (const p of ["mock-a", "mock-b"]) h.control(p, { ttftMs: 1800 });
  const res = await ask({ stream: true, stream_options: { include_usage: true } }, { "x-request-timeout-ms": "80" });
  expect(res.status).toBe(504);
  expect(((await res.json()) as any).error.code).toBe("deadline_exceeded");
});

test("transient errors on a single endpoint are retried with backoff, bounded by maxAttempts", async () => {
  h.control("mock-a", { failFirst: 2 });
  const res = await ask({ provider: { only: ["mock-a"] } });
  expect(res.status).toBe(200);
  expect(h.records[0]!.attempts.map((a) => a.status)).toEqual(["failed", "failed", "success"]);

  h.reset();
  h.control("mock-a", { failFirst: 3 });
  const bad = await ask({ provider: { only: ["mock-a"] } });
  expect(bad.status).toBe(502);
  expect(h.stats("mock-a").requests).toBe(3);
});

test("retry budget stops retries during a wide incident", async () => {
  const b = await startHarness(undefined, {}, { retryBudgetMax: 2, retryBudgetRatio: 0, breaker: { consecutiveFailures: 100 } });
  try {
    b.control("mock-a", { down: true });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await b.chat({ model: "mock/chat", messages: user("hi"), provider: AB })).status);
    expect(codes).toEqual([200, 200, 502, 502]);
    expect(b.stats("mock-b").requests).toBe(2);
    expect(b.records[2]!.attempts).toHaveLength(1);
  } finally {
    await b.close();
  }
});

test("request-level upstream errors are returned, not retried, and do not count against the endpoint", async () => {
  const res = await h.chat({
    model: "mock/chat",
    messages: user("hi"),
    provider: { order: ["mock-c"] },
    provider_options: { "mock-c": { temperature: 1 } },
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error).toMatchObject({ code: "upstream_rejected_request", metadata: { provider: "mock-c" } });
  expect(h.records[0]!.attempts.map((a) => a.status)).toEqual(["rejected"]);
  expect(h.stats("mock-a").requests + h.stats("mock-b").requests).toBe(0);
  expect(h.gate.limiter.inflight("mock-c/mock-chat")).toBe(0);
  expect(h.router.stats.get("mock-c/mock-chat")?.samples ?? 0).toBe(0);
});

test("concurrency limit: excess load gets an explicit 429 and the provider is never over its limit", async () => {
  h.control("mock-a", { ttftMs: 80 });
  const results = await Promise.all(Array.from({ length: 6 }, () => ask({ provider: { only: ["mock-a"] } })));
  const codes = results.map((r) => r.status).sort();
  expect(codes).toEqual([200, 200, 429, 429, 429, 429]);
  const rejected = results.find((r) => r.status === 429)!;
  expect(rejected.headers.get("retry-after")).toBe("1");
  expect(((await rejected.json()) as any).error.code).toBe("gateway_at_capacity");
  expect(h.stats("mock-a").peakActive).toBe(2);
  expect(h.gate.limiter.inflight("mock-a/mock-chat")).toBe(0);
});

test("overflow goes to the next endpoint when one is at its limit", async () => {
  h.control("mock-a", { ttftMs: 80 });
  const results = await Promise.all(Array.from({ length: 4 }, () => ask()));
  expect(results.every((r) => r.status === 200)).toBe(true);
  expect(h.stats("mock-a").peakActive).toBe(2);
  expect(h.stats("mock-b").requests).toBe(2);
});
