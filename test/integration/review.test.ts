// Regression tests for the defects found in the adversarial review.
import { afterAll, beforeAll, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { ChatRequestSchema } from "../../src/api/schema.ts";
import { createAccount, createApiKey } from "../../src/auth.ts";
import { Idempotency } from "../../src/billing/idempotency.ts";
import { Ledger } from "../../src/billing/ledger.ts";
import { openTestDb } from "../../src/db/index.ts";
import { estimateInputTokens, estimateTokens } from "../../src/gateway/estimate.ts";
import { Breaker } from "../../src/reliability/breaker.ts";
import { ConcurrencyLimiter } from "../../src/reliability/concurrency.ts";
import { EXPECTED_TEXT, type Harness, mockEndpoint, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness(undefined, {}, { firstTokenDeadlineMs: 2000, attemptTimeoutMs: 2000 });
});
afterAll(() => h.close());
beforeEach(async () => h.reset());

const A = { order: ["mock-a"], only: ["mock-a"] };
const upstreamCalls = () => ["mock-a", "mock-b", "mock-c"].reduce((n, p) => n + h.stats(p).requests, 0);

describe("provider_options cannot override what the gateway controls", () => {
  test.each(["model", "max_tokens", "max_completion_tokens", "messages", "stream", "system", "tools", "n"])(
    "%s is rejected with 400 and nothing is sent",
    async (field) => {
      for (const provider of ["mock-a", "mock-c"]) {
        const res = await h.chat({
          model: "mock/chat",
          messages: user("hi"),
          max_tokens: 1,
          provider: { only: [provider] },
          provider_options: { [provider]: { [field]: field === "max_tokens" ? 100000 : "x" } },
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error.param).toBe(`provider_options.${provider}`);
      }
      expect(upstreamCalls()).toBe(0);
    },
  );

  test("the gateway's model and limits reach the provider unchanged next to allowed options", async () => {
    const limits = { "mock-a": { max_completion_tokens: 3 }, "mock-c": { max_tokens: 3 } };
    for (const [provider, limit] of Object.entries(limits)) {
      await h.chat({
        model: "mock/chat",
        messages: user("hi"),
        max_tokens: 3,
        provider: { only: [provider] },
        provider_options: { [provider]: { custom_flag: true } },
      });
      expect(h.stats(provider).lastBody).toMatchObject({ model: "mock-chat", ...limit, custom_flag: true });
    }
  });
});

describe("one tenant's bad requests do not hurt an endpoint for others", () => {
  test("invalid JSON in tool call arguments is a 400, not an endpoint failure", async () => {
    const messages = [
      ...user("hi"),
      { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{not json" } }] },
      { role: "tool", tool_call_id: "t", content: "x" },
    ];
    for (let i = 0; i < 6; i++) {
      const res = await h.chat({ model: "mock/chat", messages, provider: { only: ["mock-c"] } });
      expect(res.status).toBe(400);
    }
    expect(h.gate.breaker.state("mock-c/mock-chat")).toBe("closed");
    expect(upstreamCalls()).toBe(0);
  });

  test("a short client deadline is not counted as a provider timeout", async () => {
    h.control("mock-a", { ttftMs: 400 });
    const limitBefore = h.gate.limiter.limit("mock-a/mock-chat");
    const samplesBefore = h.router.stats.get("mock-a/mock-chat")?.samples ?? 0;
    for (let i = 0; i < 8; i++) {
      const res = await h.chat({ model: "mock/chat", messages: user(`d${i}`), provider: A }, { headers: { "x-request-timeout-ms": "60" } });
      expect(res.status).toBe(504);
    }
    expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("closed");
    expect(h.gate.limiter.limit("mock-a/mock-chat")).toBeGreaterThanOrEqual(limitBefore);
    expect(h.records.every((r) => r.attempts.every((a) => a.status === "cancelled"))).toBe(true);
    expect(h.router.stats.get("mock-a/mock-chat")?.samples ?? 0).toBe(samplesBefore);
    expect((await h.ledger.account(h.accountId)).reserved_micro).toBe(0);
  });

  test("X-Request-Timeout-Ms below the minimum is rejected", async () => {
    for (const v of ["1", "0", "-5", "abc"]) {
      const res = await h.chat({ model: "mock/chat", messages: user("hi") }, { headers: { "x-request-timeout-ms": v } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("invalid_request_timeout");
    }
  });

  test("a mid-stream request deadline does not count against the endpoint", async () => {
    h.control("mock-a", { outputTokens: 2000, tokensPerSec: 100 });
    for (let i = 0; i < 6; i++)
      await readSse(
        await h.chat(
          { model: "mock/chat", messages: user(`m${i}`), stream: true, stream_options: { include_usage: true }, provider: A },
          { headers: { "x-request-timeout-ms": "120" } },
        ),
      );
    expect(h.gate.breaker.state("mock-a/mock-chat")).toBe("closed");
    expect(h.records.every((r) => r.status === "partial" && r.errorCode === "deadline_exceeded")).toBe(true);
  });
});

test("a client that stops reading does not hold slots or credit past the deadline", async () => {
  h.control("mock-a", { outputTokens: 5000, tokensPerSec: 500 });
  const res = await h.chat(
    { model: "mock/chat", messages: user("slow reader"), stream: true, stream_options: { include_usage: true }, provider: A },
    { headers: { "x-request-timeout-ms": "200" } },
  );
  const reader = res.body!.getReader();
  await reader.read();
  await expect.poll(() => h.records[0]?.errorCode, { timeout: 2000 }).toBe("deadline_exceeded");
  expect(h.gate.limiter.inflight("mock-a/mock-chat")).toBe(0);
  expect(h.router.stats.get("mock-a/mock-chat")?.inflight ?? 0).toBe(0);
  expect((await h.ledger.account(h.accountId)).reserved_micro).toBe(0);
  await expect.poll(() => h.stats("mock-a").active).toBe(0);
  expect(await h.ledger.audit()).toEqual([]);
  await reader.cancel().catch(() => {});
});

test("X-Request-Id is a label: the same value from two accounts, or twice from one, never collides", async () => {
  const headers = { "x-request-id": "client-req-0001" };
  const other = (await createApiKey(h.db, await createAccount(h.db, "other", 10_000_000))).key;
  const responses = [
    await h.chat({ model: "mock/chat", messages: user("hi") }, { headers }),
    await h.chat({ model: "mock/chat", messages: user("hi") }, { headers }),
    await h.chat({ model: "mock/chat", messages: user("hi") }, { headers, key: other }),
  ];
  for (const r of responses) {
    expect(r.status).toBe(200);
    expect(r.headers.get("x-client-request-id")).toBe("client-req-0001");
  }
  expect(new Set(responses.map((r) => r.headers.get("x-request-id"))).size).toBe(3);
  const stored = await h.db.all<{ n: number }>("SELECT COUNT(*)::int AS n FROM requests WHERE client_request_id = 'client-req-0001'");
  expect(stored[0]!.n).toBe(3);
  expect(upstreamCalls()).toBe(3);
  expect(await h.ledger.audit()).toEqual([]);
});

test("an X-Request-Id that is not a safe label is ignored", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi") }, { headers: { "x-request-id": "bad id with spaces" } });
  expect(res.status).toBe(200);
  expect(res.headers.get("x-client-request-id")).toBeNull();
});

test("a response without usage is charged from an estimate and flagged", async () => {
  h.control("mock-a", { omitUsage: true });
  const body = (await (await h.chat({ model: "mock/chat", messages: user("hi"), provider: A })).json()) as any;
  expect(body.usage.estimated).toBe(true);
  expect(body.usage.completion_tokens).toBeGreaterThan(0);
  expect(body.usage.cost_micro_usd).toBeGreaterThan(0);
});

test("a stream that reports its finish reason but omits [DONE] is a success", async () => {
  h.control("mock-a", { omitDone: true });
  const { chunks, text, done } = await readSse(
    await h.chat({ model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: A }),
  );
  expect(text).toBe(EXPECTED_TEXT);
  expect(done).toBe(true);
  expect(chunks.some((c) => c.error)).toBe(false);
  expect(h.records[0]).toMatchObject({ status: "success" });
});

test("oversized bodies get 413", async () => {
  const small = await startHarness(undefined, {}, {}, { maxBodyBytes: 2000 });
  try {
    const res = await small.chat({ model: "mock/chat", messages: user("x".repeat(5000)) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe("request_too_large");
  } finally {
    await small.close();
  }
});

test("maxConcurrency holds even when the limiter was read first", async () => {
  const l = new ConcurrencyLimiter();
  expect(l.limit("e")).toBe(32);
  expect(l.inflight("e")).toBe(0);
  const got = Array.from({ length: 10 }, () => l.acquire("e", 4)).filter(Boolean).length;
  expect(got).toBe(4);
  expect(l.limit("e")).toBe(4);

  const capped = await startHarness((u) => [mockEndpoint(u, "mock-a", { maxConcurrency: 2 })]);
  try {
    capped.control("mock-a", { ttftMs: 80 });
    await Promise.all(Array.from({ length: 6 }, () => capped.chat({ model: "mock/chat", messages: user("hi") })));
    expect(capped.stats("mock-a").peakActive).toBe(2);
  } finally {
    await capped.close();
  }
});

test("a request that started before the breaker opened is not counted as a recovery probe", async () => {
  let t = 0;
  const b = new Breaker({ cfg: { cooldownMs: 1000 }, now: () => t });
  const old1 = b.allow("a");
  const old2 = b.allow("a");
  expect([old1, old2]).toEqual(["normal", "normal"]);
  for (let i = 0; i < 5; i++) b.record("a", "failure", { permit: "normal" });
  t = 1000;
  expect(b.state("a")).toBe("half_open");
  b.record("a", "success", { permit: "normal" });
  b.record("a", "success", { permit: "normal" });
  expect(b.state("a")).toBe("half_open");
  expect(b.allow("a")).toBe("probe");
  expect(b.allow("a")).toBe(false);
  b.record("a", "failure", { permit: "normal" });
  expect(b.state("a")).toBe("half_open");
  b.record("a", "success", { permit: "probe" });
  expect(b.allow("a")).toBe("probe");
  b.record("a", "success", { permit: "probe" });
  expect(b.state("a")).toBe("closed");
});

test("an idempotency key left in progress is resolved from its request row", async () => {
  const db = await openTestDb();
  onTestFinished(() => db.close());
  let now = 1_000_000;
  const acct = await createAccount(db, "a", 1_000_000);
  const ledger = new Ledger(db, { now: () => now });
  const idem = new Idempotency(db, () => now);
  const reserve = (id: string) =>
    ledger.reserve({
      requestId: id,
      accountId: acct,
      apiKeyId: "k",
      model: "m",
      stream: false,
      estInputTokens: 1,
      estOutputTokens: 1,
      amountMicro: 10,
    });

  await idem.begin(acct, "settled", "h", "r1");
  await reserve("r1");
  await ledger.settle({
    requestId: "r1",
    outcome: "success",
    endpoint: { id: "e" } as never,
    pricing: { version: "v", inputPerM: 1, outputPerM: 1, cachedInputPerM: 1 },
    usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    attempts: [],
  });
  await expect(idem.begin(acct, "settled", "h", "r2")).rejects.toThrowError(
    expect.objectContaining({ code: "idempotent_request_completed", status: 409 }),
  );

  await idem.begin(acct, "failed", "h", "r3");
  await reserve("r3");
  await ledger.fail("r3", [], "x");
  expect(await idem.begin(acct, "failed", "h", "r4")).toEqual({ kind: "new" });

  await idem.begin(acct, "never-admitted", "h", "r5");
  await expect(idem.begin(acct, "never-admitted", "h", "r6")).rejects.toThrowError(
    expect.objectContaining({ code: "request_in_progress" }),
  );
  now += 61_000;
  expect(await idem.begin(acct, "never-admitted", "h", "r6")).toEqual({ kind: "new" });

  await idem.begin(acct, "running", "h", "r7");
  await reserve("r7");
  now += 61_000;
  await expect(idem.begin(acct, "running", "h", "r8")).rejects.toThrowError(expect.objectContaining({ code: "request_in_progress" }));
});

test("token estimates: non-ASCII text counts per character, images a fixed amount", async () => {
  expect(estimateTokens("a".repeat(400))).toBe(100);
  expect(estimateTokens("語".repeat(1000))).toBe(1000);
  const image = {
    role: "user",
    content: [
      { type: "text", text: "what is this" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(1_000_000)}` } },
    ],
  };
  const req = ChatRequestSchema.parse({ model: "m", messages: [image] });
  expect(estimateInputTokens(req)).toBeLessThan(2000);
});

test("an assistant reply sent back as history is accepted; reasoning and refusal are not forwarded", async () => {
  const first = (await (await h.chat({ model: "mock/chat", provider: A, messages: user("hi") })).json()) as any;
  const echoed = { ...first.choices[0].message, reasoning: "thought", refusal: null };
  const res = await h.chat({ model: "mock/chat", provider: A, messages: [...user("hi"), echoed, ...user("more")] });
  expect(res.status).toBe(200);
  const sent = (h.stats("mock-a").lastBody as any).messages[1];
  expect(sent).toEqual({ role: "assistant", content: first.choices[0].message.content });
});
