import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test } from "vitest";
import { createAccount, createApiKey } from "../../src/auth.ts";
import { providerCost } from "../../src/billing/pricing.ts";
import { importInvoice, reconcile } from "../../src/billing/reconcile.ts";
import { type Harness, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness(undefined, {}, { firstTokenDeadlineMs: 150, attemptTimeoutMs: 150 }, { billing: { markupBps: 1000 } });
});
afterAll(() => h.close());
beforeEach(async () => h.reset());

const A = { order: ["mock-a"], only: ["mock-a", "mock-b"] };
const PRICE_A = { version: "v1", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 100_000 };
// Tests name requests by the X-Request-Id they sent; the gateway's own id is found through client_request_id.
const ids = (args: (string | number)[]) =>
  Promise.all(
    args.map(async (a) =>
      typeof a === "string" ? ((await h.db.get<{ id: string }>("SELECT id FROM requests WHERE client_request_id = ?", [a]))?.id ?? a) : a,
    ),
  );
const row = async <T = any>(sql: string, ...args: (string | number)[]) => (await h.db.get<T>(sql, await ids(args))) as T;
const rows = async <T = any>(sql: string, ...args: (string | number)[]) => h.db.all<T>(sql, await ids(args));
const balance = (acct = h.accountId) => h.ledger.account(acct);
const withMarkup = (cost: number) => Math.ceil(cost * 1.1);

async function newTenant(balanceMicro: number, keyOpts: Parameters<typeof createApiKey>[2] = {}) {
  const accountId = await createAccount(h.db, `t-${Math.random()}`, balanceMicro);
  return { accountId, key: (await createApiKey(h.db, accountId, keyOpts)).key };
}

test("a completed request is charged provider cost plus markup, exactly once", async () => {
  const before = (await balance()).balance_micro;
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: A }, { headers: { "x-request-id": "bill-json-0001" } });
  const body = (await res.json()) as any;
  const cost = providerCost(PRICE_A, { inputTokens: body.usage.prompt_tokens, outputTokens: 12, cachedInputTokens: 0 });
  expect(body.usage.cost_micro_usd).toBe(withMarkup(cost));
  expect(await balance()).toMatchObject({ balance_micro: before - withMarkup(cost), reserved_micro: 0 });
  expect(await row("SELECT status, outcome, endpoint_id FROM requests WHERE id = ?", "bill-json-0001")).toEqual({
    status: "settled",
    outcome: "success",
    endpoint_id: "mock-a/mock-chat",
  });
  expect(
    await row(
      "SELECT provider_cost_micro AS c, customer_charge_micro AS p, pricing_version AS v, estimated AS e FROM usage_events WHERE request_id = ?",
      "bill-json-0001",
    ),
  ).toEqual({
    c: cost,
    p: withMarkup(cost),
    v: "v1",
    e: 0,
  });
  expect(
    await rows("SELECT status, provider_cost_micro AS c, pricing_version AS v FROM attempts WHERE request_id = ?", "bill-json-0001"),
  ).toEqual([{ status: "success", c: cost, v: "v1" }]);
  expect(await h.ledger.audit()).toEqual([]);
});

test("streams are charged from provider-reported usage, with the cost in the final usage chunk", async () => {
  h.control("mock-a", { cachedFraction: 0.5 });
  const before = (await balance()).balance_micro;
  const { chunks } = await readSse(
    await h.chat({
      model: "mock/chat",
      messages: user("x".repeat(400)),
      stream: true,
      stream_options: { include_usage: true },
      provider: A,
    }),
  );
  const u = chunks.at(-1)!.usage as any;
  const cost = providerCost(PRICE_A, {
    inputTokens: u.prompt_tokens,
    outputTokens: 12,
    cachedInputTokens: u.prompt_tokens_details.cached_tokens,
  });
  expect(u.prompt_tokens_details.cached_tokens).toBeGreaterThan(0);
  expect(u.cost_micro_usd).toBe(withMarkup(cost));
  expect(before - (await balance()).balance_micro).toBe(withMarkup(cost));
  expect(await h.ledger.audit()).toEqual([]);
});

test("a request with no output costs nothing and releases its hold", async () => {
  for (const p of ["mock-a", "mock-b"]) h.control(p, { down: true });
  const before = await balance();
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: A }, { headers: { "x-request-id": "bill-fail-0001" } });
  expect(res.status).toBe(502);
  expect(await balance()).toEqual(before);
  expect(await row("SELECT status, error_code FROM requests WHERE id = ?", "bill-fail-0001")).toEqual({
    status: "failed",
    error_code: "all_providers_failed",
  });
  expect(await row("SELECT status FROM reservations WHERE request_id = ?", "bill-fail-0001")).toEqual({ status: "released" });
  expect(
    (await rows("SELECT provider_cost_micro AS c FROM attempts WHERE request_id = ?", "bill-fail-0001")).every((a: any) => a.c === 0),
  ).toBe(true);
  expect(await h.ledger.audit()).toEqual([]);
});

test("retries are charged once: failed attempt costs 0, timed-out attempt is unknown until reconciled", async () => {
  h.control("mock-a", { ttftMs: 600 });
  const before = (await balance()).balance_micro;
  const res = await h.chat(
    { model: "mock/chat", messages: user("hi"), provider: { order: ["mock-a", "mock-b"] } },
    { headers: { "x-request-id": "bill-retry-001" } },
  );
  const body = (await res.json()) as any;
  expect(body.provider).toBe("mock-b");
  expect(before - (await balance()).balance_micro).toBe(body.usage.cost_micro_usd);
  expect(
    await rows(
      "SELECT provider, status, ambiguous, provider_cost_micro AS c FROM attempts WHERE request_id = ? ORDER BY started_at",
      "bill-retry-001",
    ),
  ).toEqual([
    { provider: "mock-a", status: "timeout", ambiguous: 1, c: null },
    { provider: "mock-b", status: "success", ambiguous: 0, c: expect.any(Number) },
  ]);
  expect((await row<{ n: number }>("SELECT COUNT(*) n FROM ledger_entries WHERE ref = ?", "bill-retry-001")).n).toBe(1);
  expect(await h.ledger.audit()).toEqual([]);
});

test("a stream that breaks mid-way is charged for what was delivered, flagged as estimated", async () => {
  h.control("mock-a", { errorAfterTokens: 3 });
  const before = (await balance()).balance_micro;
  const { chunks } = await readSse(
    await h.chat(
      { model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: A },
      { headers: { "x-request-id": "bill-part-0001" } },
    ),
  );
  const u = chunks.at(-1)!.usage as any;
  expect(u).toMatchObject({ completion_tokens: 3, estimated: true });
  const cost = providerCost(PRICE_A, { inputTokens: u.prompt_tokens, outputTokens: 3, cachedInputTokens: 0 });
  expect(u.cost_micro_usd).toBe(withMarkup(cost));
  expect(before - (await balance()).balance_micro).toBe(withMarkup(cost));
  expect(await row("SELECT outcome, error_code FROM requests WHERE id = ?", "bill-part-0001")).toEqual({
    outcome: "partial",
    error_code: "upstream_stream_error",
  });
  expect(await row("SELECT estimated FROM usage_events WHERE request_id = ?", "bill-part-0001")).toEqual({ estimated: 1 });
  expect(await h.ledger.audit()).toEqual([]);
});

test("a client that disconnects is charged for the tokens already sent", async () => {
  h.control("mock-a", { outputTokens: 2000, tokensPerSec: 200 });
  const before = (await balance()).balance_micro;
  const ac = new AbortController();
  const res = await h.chat(
    { model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: A },
    { signal: ac.signal, headers: { "x-request-id": "bill-gone-0001" } },
  );
  const reader = res.body!.getReader();
  await reader.read();
  ac.abort();
  await expect
    .poll(
      async () => (await row<{ outcome: string } | undefined>("SELECT outcome FROM requests WHERE id = ?", "bill-gone-0001"))?.outcome,
      {
        timeout: 3000,
      },
    )
    .toBe("client_disconnect");
  const ev = await row<{ output_tokens: number; customer_charge_micro: number; estimated: number }>(
    "SELECT output_tokens, customer_charge_micro, estimated FROM usage_events WHERE request_id = ?",
    "bill-gone-0001",
  );
  expect(ev.output_tokens).toBeGreaterThan(0);
  expect(ev.output_tokens).toBeLessThan(2000);
  expect(ev.estimated).toBe(1);
  expect(before - (await balance()).balance_micro).toBe(ev.customer_charge_micro);
  expect((await balance()).reserved_micro).toBe(0);
  expect(await h.ledger.audit()).toEqual([]);
});

test("100 concurrent requests on a nearly empty balance: no overdraft, every success is paid for", async () => {
  // The upstream waits long enough that every hold is taken before any request settles and refunds its unused hold.
  const h = await startHarness(undefined, {}, { firstTokenDeadlineMs: 5000, attemptTimeoutMs: 5000 }, { billing: { markupBps: 1000 } });
  onTestFinished(() => h.close());
  const balance = (acct: string) => h.ledger.account(acct);
  const row = async <T = any>(sql: string, ...args: (string | number)[]) => (await h.db.get<T>(sql, args)) as T;
  const newTenant = async (balanceMicro: number) => {
    const accountId = await createAccount(h.db, `t-${Math.random()}`, balanceMicro);
    return { accountId, key: (await createApiKey(h.db, accountId)).key };
  };
  h.control("mock-a", { ttftMs: 1500 });
  const body = { model: "mock/chat", messages: user("hi"), max_tokens: 100, provider: { only: ["mock-a"] } };
  const hold = h.ledger.estimate(Math.ceil(JSON.stringify(body.messages).length / 4), [{ pricing: PRICE_A, maxOutputTokens: 100 }]);
  const t = await newTenant(hold * 5 + Math.floor(hold / 2));
  const results = await Promise.all(Array.from({ length: 100 }, () => h.chat(body, { key: t.key })));
  const codes = results.map((r) => r.status);
  expect(codes.filter((c) => c === 200)).toHaveLength(5);
  expect(codes.filter((c) => c === 402)).toHaveLength(95);
  const refused = (await results.find((r) => r.status === 402)!.json()) as any;
  expect(refused.error).toMatchObject({ code: "insufficient_credits", type: "billing_error" });
  expect(h.stats("mock-a").requests).toBe(5);

  const acct = await balance(t.accountId);
  const charges = await row<{ n: number; total: number }>(
    "SELECT COUNT(*) n, COALESCE(SUM(-amount_micro), 0) total FROM ledger_entries WHERE account_id = ? AND kind = 'charge'",
    t.accountId,
  );
  expect(charges.n).toBe(5);
  expect(acct.balance_micro).toBe(hold * 5 + Math.floor(hold / 2) - charges.total);
  expect(acct.balance_micro).toBeGreaterThanOrEqual(0);
  expect(acct.reserved_micro).toBe(0);
  expect((await row<{ n: number }>("SELECT COUNT(*) n FROM requests WHERE account_id = ?", t.accountId)).n).toBe(5);
  expect(await h.ledger.audit()).toEqual([]);
});

test("idempotency key: a retry replays the response without a second upstream call or charge", async () => {
  const body = { model: "mock/chat", messages: user("idem"), provider: A };
  const headers = { "idempotency-key": "order-42" };
  const first = await h.chat(body, { headers });
  const firstText = await first.text();
  const afterFirst = (await balance()).balance_micro;
  const second = await h.chat(body, { headers });
  expect(second.status).toBe(200);
  expect(second.headers.get("idempotent-replayed")).toBe("true");
  expect(second.headers.get("x-original-request-id")).toBe(first.headers.get("x-request-id"));
  expect(await second.text()).toBe(firstText);
  expect(h.stats("mock-a").requests).toBe(1);
  expect((await balance()).balance_micro).toBe(afterFirst);

  const other = await h.chat({ ...body, messages: user("different") }, { headers });
  expect(other.status).toBe(422);
  expect(((await other.json()) as any).error.code).toBe("idempotency_key_reused");
});

test("idempotency key: concurrent duplicates run once", async () => {
  h.control("mock-a", { ttftMs: 80 });
  const body = { model: "mock/chat", messages: user("race"), provider: A };
  const before = (await balance()).balance_micro;
  const results = await Promise.all(Array.from({ length: 8 }, () => h.chat(body, { headers: { "idempotency-key": "race-1" } })));
  const codes = results.map((r) => r.status).sort();
  expect(codes).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
  expect(h.stats("mock-a").requests).toBe(1);
  expect(
    (await row<{ n: number }>("SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge' AND created_at >= ?", Date.now() - 5000)).n,
  ).toBeGreaterThanOrEqual(1);
  const ok = (await results.find((r) => r.status === 200)!.json()) as any;
  expect(before - (await balance()).balance_micro).toBe(ok.usage.cost_micro_usd);
  expect(await h.ledger.audit()).toEqual([]);
});

test("idempotency key: a failed request can be retried with the same key, a finished stream cannot be replayed", async () => {
  const body = { model: "mock/chat", messages: user("retry me"), provider: { only: ["mock-a"] } };
  h.control("mock-a", { down: true });
  expect((await h.chat(body, { headers: { "idempotency-key": "f-1" } })).status).toBe(502);
  h.control("mock-a", { down: false });
  h.gate.breaker.reset();
  expect((await h.chat(body, { headers: { "idempotency-key": "f-1" } })).status).toBe(200);

  const s = { ...body, stream: true, stream_options: { include_usage: true } };
  await readSse(await h.chat(s, { headers: { "idempotency-key": "s-1" } }));
  const again = await h.chat(s, { headers: { "idempotency-key": "s-1" } });
  expect(again.status).toBe(409);
  expect(((await again.json()) as any).error.code).toBe("idempotent_stream_completed");
  expect(h.stats("mock-a").requests).toBe(5);
});

test("a price change applies to new requests only; running requests keep the price they started with", async () => {
  h.control("mock-a", { outputTokens: 40, tokensPerSec: 200 });
  const pending = h.chat(
    { model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: A },
    { headers: { "x-request-id": "price-old-0001" } },
  );
  const res = await pending;
  const next = { version: "v2", inputPerM: 4_000_000, outputPerM: 16_000_000, cachedInputPerM: 1_000_000 };
  await h.ledger.recordPricing([h.registry.updatePricing("mock-a/mock-chat", next)]);
  try {
    const { chunks } = await readSse(res);
    const u = chunks.at(-1)!.usage as any;
    const oldCost = providerCost(PRICE_A, { inputTokens: u.prompt_tokens, outputTokens: 40, cachedInputTokens: 0 });
    expect(
      await row("SELECT pricing_version AS v, provider_cost_micro AS c FROM usage_events WHERE request_id = ?", "price-old-0001"),
    ).toEqual({
      v: "v1",
      c: oldCost,
    });

    h.control("mock-a", { tokensPerSec: 2000 });
    const after = (await (
      await h.chat({ model: "mock/chat", messages: user("hi"), provider: A }, { headers: { "x-request-id": "price-new-0001" } })
    ).json()) as any;
    expect(after.provider).toBe("mock-a");
    const newCost = providerCost(next, { inputTokens: after.usage.prompt_tokens, outputTokens: 40, cachedInputTokens: 0 });
    expect(
      await row("SELECT pricing_version AS v, provider_cost_micro AS c FROM usage_events WHERE request_id = ?", "price-new-0001"),
    ).toEqual({
      v: "v2",
      c: newCost,
    });
    expect(await rows("SELECT version FROM pricing_versions WHERE endpoint_id = 'mock-a/mock-chat' ORDER BY version")).toEqual([
      { version: "v1" },
      { version: "v2" },
    ]);
    expect(await h.ledger.audit()).toEqual([]);
  } finally {
    h.registry.updatePricing("mock-a/mock-chat", PRICE_A);
  }
});

test("per-key RPM and TPM limits return 429 with Retry-After, and tenants do not affect each other", async () => {
  const a = await newTenant(1_000_000_000, { rpmLimit: 2 });
  const b = await newTenant(1_000_000_000, { rpmLimit: 2 });
  const body = { model: "mock/chat", messages: user("hi"), max_tokens: 20, provider: A };
  const first = await h.chat(body, { key: a.key });
  expect(first.headers.get("x-ratelimit-remaining-requests")).toBe("1");
  expect((await h.chat(body, { key: a.key })).status).toBe(200);
  const limited = await h.chat(body, { key: a.key });
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(((await limited.json()) as any).error).toMatchObject({ code: "rate_limit_exceeded", metadata: { limit: "rpm" } });
  expect((await h.chat(body, { key: b.key })).status).toBe(200);
  expect(h.stats("mock-a").requests).toBe(3);
  expect((await row<{ n: number }>("SELECT COUNT(*) n FROM requests WHERE account_id = ?", a.accountId)).n).toBe(2);

  const t = await newTenant(1_000_000_000, { tpmLimit: 100 });
  const big = await h.chat({ ...body, max_tokens: 500 }, { key: t.key });
  expect(big.status).toBe(400);
  expect(((await big.json()) as any).error.code).toBe("request_exceeds_tpm_limit");
  const ok = await h.chat({ ...body, max_tokens: 80 }, { key: t.key });
  expect(ok.status).toBe(200);
  const usedTokens = ((await ok.json()) as any).usage.total_tokens;
  const second = await h.chat({ ...body, max_tokens: 80 }, { key: t.key });
  expect(second.status).toBe(usedTokens + 80 + 3 > 100 ? 429 : 200);
  if (second.status === 429) expect(((await second.json()) as any).error.metadata.limit).toBe("tpm");
});

test("unused token reservation is returned to the TPM bucket after the request", async () => {
  const t = await newTenant(1_000_000_000, { tpmLimit: 1000 });
  const body = { model: "mock/chat", messages: user("hi"), max_tokens: 900, provider: A };
  const first = await h.chat(body, { key: t.key });
  expect(first.status).toBe(200);
  expect(Number(first.headers.get("x-ratelimit-remaining-tokens"))).toBeLessThan(100);
  await new Promise((r) => setTimeout(r, 20));
  expect((await h.chat(body, { key: t.key })).status).toBe(200);
});

test("one tenant cannot take all concurrency: per-account cap with explicit 429", async () => {
  const capped = await startHarness(undefined, {}, {}, { maxConcurrentPerAccount: 2 });
  try {
    capped.control("mock-a", { ttftMs: 80 });
    const other = (await createApiKey(capped.db, await createAccount(capped.db, "other", 1_000_000_000))).key;
    const body = { model: "mock/chat", messages: user("hi"), provider: { only: ["mock-a"] } };
    const [noisy, quiet] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, () => capped.chat(body))),
      capped.chat(body, { key: other }),
    ]);
    expect(noisy.map((r) => r.status).sort()).toEqual([200, 200, 429, 429, 429, 429]);
    const rejected = noisy.find((r) => r.status === 429)!;
    expect(rejected.headers.get("retry-after")).toBe("1");
    expect(((await rejected.json()) as any).error.code).toBe("account_concurrency_exceeded");
    expect(quiet.status).toBe(200);
    expect((await capped.chat(body)).status).toBe(200);
  } finally {
    await capped.close();
  }
});

test("provider invoice reconciliation resolves the ambiguous attempt and finds no other discrepancy", async () => {
  const fresh = await startHarness(undefined, {}, { firstTokenDeadlineMs: 150, attemptTimeoutMs: 150 });
  try {
    for (let i = 0; i < 5; i++) await fresh.chat({ model: "mock/chat", messages: user(`q${i}`), provider: A });
    await readSse(
      await fresh.chat({ model: "mock/chat", messages: user("s"), stream: true, stream_options: { include_usage: true }, provider: A }),
    );
    fresh.control("mock-a", { ttftMs: 600 });
    await fresh.chat({
      model: "mock/chat",
      messages: user("slow"),
      stream: true,
      stream_options: { include_usage: true },
      provider: { order: ["mock-a", "mock-b"] },
    });
    await expect.poll(() => fresh.stats("mock-a").active).toBe(0);

    const lines = fresh.stats("mock-a").invoice.map((l) => ({
      attemptId: l.attemptId!,
      inputTokens: l.inputTokens,
      cachedInputTokens: l.cachedInputTokens,
      outputTokens: l.outputTokens,
      costMicro: providerCost(PRICE_A, l),
    }));
    expect(lines).toHaveLength(7);
    await importInvoice(fresh.db, "mock-a", lines);
    expect(await reconcile(fresh.db, "mock-a", Date.now())).toEqual({
      matched: 6,
      costMismatch: 0,
      ambiguousBilled: 1,
      ambiguousNotBilled: 0,
      unknownAttempt: 0,
      missingFromInvoice: 0,
    });
    const d = await fresh.db.all<{ kind: string; actual_micro: number }>("SELECT kind, actual_micro FROM billing_discrepancies");
    expect(d).toEqual([{ kind: "ambiguous_billed", actual_micro: expect.any(Number) }]);
    expect(d[0]!.actual_micro).toBeGreaterThan(0);
    expect(await fresh.ledger.audit()).toEqual([]);
  } finally {
    await fresh.close();
  }
});
