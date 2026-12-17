import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createAccount } from "../../src/auth.ts";
import { canonicalJson, Idempotency } from "../../src/billing/idempotency.ts";
import { type DeferredItem, Ledger, type SettleInput } from "../../src/billing/ledger.ts";
import { customerCharge, providerCost } from "../../src/billing/pricing.ts";
import { importInvoice, reconcile } from "../../src/billing/reconcile.ts";
import { type Db, openTestDb } from "../../src/db/index.ts";
import type { GatewayError } from "../../src/errors.ts";
import type { AttemptRecord } from "../../src/gateway/execute.ts";
import { LocalRateLimiter } from "../../src/limits/ratelimit.ts";
import type { Endpoint, Usage } from "../../src/providers/types.ts";

const pricing = { version: "v1", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 100_000 };
const endpoint = { id: "p/m", provider: "p", pricing } as Endpoint;
const usage = (i: number, o: number, cached = 0): Usage => ({
  inputTokens: i,
  outputTokens: o,
  cachedInputTokens: cached,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});
const attempt = (id: string, over: Partial<AttemptRecord> = {}): SettleInput["attempts"][number] => ({
  record: { attemptId: id, endpointId: "p/m", provider: "p", startedAt: 1000, durationMs: 10, status: "success", ...over },
  pricingVersion: "v1",
});

let db: Db;
let ledger: Ledger;
let acct: string;
let clock: { t: number };
const reserve = (requestId: string, amountMicro: number, accountId = acct) =>
  ledger.reserve({ requestId, accountId, apiKeyId: "k", model: "m", stream: false, estInputTokens: 10, estOutputTokens: 10, amountMicro });
const settle = (requestId: string, u: Usage, over: Partial<SettleInput> = {}) =>
  ledger.settle({ requestId, outcome: "success", endpoint, pricing, usage: u, attempts: [attempt(`att-${requestId}`)], ...over });

beforeEach(async () => {
  db = await openTestDb();
  clock = { t: 1_000_000 };
  ledger = new Ledger(db, { now: () => clock.t });
  acct = await createAccount(db, "a", 10_000);
});
afterEach(() => db.close());

describe("pricing", () => {
  test("cost uses cached discount and rounds up to a micro-USD", async () => {
    expect(providerCost(pricing, usage(1000, 500))).toBe(400 + 800);
    expect(providerCost(pricing, usage(1000, 0, 400))).toBe(240 + 40);
    expect(providerCost(pricing, usage(1, 0))).toBe(1);
    expect(providerCost(pricing, usage(0, 0))).toBe(0);
    expect(customerCharge(1000, 500)).toBe(1050);
    expect(customerCharge(1, 500)).toBe(2);
  });
});

describe("ledger", () => {
  test("reserve then settle charges actual usage and releases the hold", async () => {
    await reserve("r1", 5000);
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 10_000, reserved_micro: 5000 });
    const res = await settle("r1", usage(1000, 500));
    expect(res).toEqual({ status: "settled", providerCostMicro: 1200, chargeMicro: 1200, writtenOffMicro: 0 });
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 8800, reserved_micro: 0, spent_micro: 1200 });
    expect(await ledger.audit()).toEqual([]);
  });

  test("duplicate settlements have one financial effect", async () => {
    await reserve("r1", 5000);
    const first = await settle("r1", usage(1000, 500));
    for (let i = 0; i < 50; i++) expect(await settle("r1", usage(9999, 9999))).toEqual({ status: "duplicate" });
    expect(first.status).toBe("settled");
    expect((await ledger.account(acct)).balance_micro).toBe(8800);
    expect(await db.get("SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge'")).toEqual({ n: 1 });
    expect(await ledger.audit()).toEqual([]);
  });

  test("out-of-order events: fail then settle charges once, settle then fail keeps the charge", async () => {
    await reserve("late", 5000);
    expect(await ledger.fail("late", [], "all_providers_failed")).toBe("failed");
    expect((await ledger.account(acct)).reserved_micro).toBe(0);
    expect((await settle("late", usage(1000, 500))).status).toBe("settled");
    expect((await settle("late", usage(1000, 500))).status).toBe("duplicate");
    expect((await ledger.account(acct)).balance_micro).toBe(8800);

    await reserve("early", 5000);
    await settle("early", usage(1000, 0));
    expect(await ledger.fail("early", [], "x")).toBe("duplicate");
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 8400, reserved_micro: 0 });

    expect((await settle("never-reserved", usage(1, 1))).status).toBe("unknown_request");
    expect(await ledger.fail("never-reserved", [], "x")).toBe("unknown_request");
    expect(await ledger.audit()).toEqual([]);
  });

  test("concurrent requests on a nearly empty balance cannot overdraw it", async () => {
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => reserve(`r${i}`, 3000)));
    const refused = results.filter((r) => r.status === "rejected");
    for (const r of refused) {
      expect(((r as PromiseRejectedResult).reason as GatewayError).code).toBe("insufficient_credits");
      expect(((r as PromiseRejectedResult).reason as GatewayError).status).toBe(402);
    }
    expect([results.length - refused.length, refused.length]).toEqual([3, 97]);
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 10_000, reserved_micro: 9000 });
    expect(await db.get("SELECT COUNT(*) n FROM requests")).toEqual({ n: 3 });
    expect(await ledger.audit()).toEqual([]);
  });

  test("the organization spending limit counts spent and held amounts", async () => {
    const limited = await createAccount(db, "limited", 1_000_000, 5000);
    await reserve("a", 3000, limited);
    await expect(reserve("b", 3000, limited)).rejects.toThrowError(expect.objectContaining({ code: "spend_limit_exceeded" }));
    await ledger.settle({ requestId: "a", outcome: "success", endpoint, pricing, usage: usage(1000, 500), attempts: [] });
    await reserve("c", 3000, limited);
    await expect(reserve("d", 1000, limited)).rejects.toThrowError(expect.objectContaining({ code: "spend_limit_exceeded" }));
    expect(await ledger.audit()).toEqual([]);
  });

  test("a cost above the hold is capped at the available balance and recorded as a write-off", async () => {
    const poor = await createAccount(db, "poor", 1000);
    await reserve("x", 800, poor);
    await reserve("y", 200, poor);
    const res = await ledger.settle({ requestId: "x", outcome: "success", endpoint, pricing, usage: usage(1000, 500), attempts: [] });
    expect(res).toMatchObject({ status: "settled", providerCostMicro: 1200, chargeMicro: 800, writtenOffMicro: 400 });
    expect(await ledger.account(poor)).toMatchObject({ balance_micro: 200, reserved_micro: 200 });
    expect(await db.all("SELECT kind, expected_micro, actual_micro FROM billing_discrepancies")).toEqual([
      { kind: "write_off", expected_micro: 1200, actual_micro: 800 },
    ]);
    expect(await ledger.audit()).toEqual([]);
  });

  test("stale holds from a crashed process are released", async () => {
    await reserve("crashed", 4000);
    clock.t += ledger.cfg.reservationTtlMs - 1;
    expect(await ledger.expireStale()).toBe(0);
    clock.t += 1;
    expect(await ledger.expireStale()).toBe(1);
    expect((await ledger.account(acct)).reserved_micro).toBe(0);
    expect(await db.get("SELECT status FROM requests WHERE id = 'crashed'")).toEqual({ status: "expired" });
    expect(await ledger.expireStale()).toBe(0);
    expect(await ledger.audit()).toEqual([]);
  });

  test("credits are idempotent by reference", async () => {
    expect(await ledger.credit(acct, 500, "topup-1")).toBe(true);
    expect(await ledger.credit(acct, 500, "topup-1")).toBe(false);
    expect((await ledger.account(acct)).balance_micro).toBe(10_500);
    expect(await ledger.audit()).toEqual([]);
  });

  test("attempt costs: served attempt has a cost, clean errors are 0, ambiguous ones are unknown", async () => {
    await reserve("r", 5000);
    await settle("r", usage(1000, 500), {
      attempts: [
        attempt("a1", { status: "failed", httpStatus: 503 }),
        attempt("a2", { status: "timeout", ambiguous: true }),
        attempt("a3"),
      ],
    });
    expect(await db.all("SELECT id, provider_cost_micro AS cost, ambiguous FROM attempts ORDER BY id")).toEqual([
      { id: "a1", cost: 0, ambiguous: 0 },
      { id: "a2", cost: null, ambiguous: 1 },
      { id: "a3", cost: 1200, ambiguous: 0 },
    ]);
  });

  test("a settlement that hits a database fault is retried later and applied once", async () => {
    await reserve("r", 5000);
    const queue: DeferredItem[] = [];
    ledger.enqueue = async (i) => void queue.push(i);
    let faults = 2;
    ledger.fault = (op) => {
      if (op === "settle" && faults-- > 0) throw new Error("disk I/O error");
    };
    const input: SettleInput = { requestId: "r", outcome: "success", endpoint, pricing, usage: usage(1000, 500), attempts: [] };
    expect(await ledger.settleOrQueue(input)).toBe("deferred");
    expect(ledger.hasPending("r")).toBe(true);
    expect(queue).toHaveLength(1);
    const item = JSON.parse(JSON.stringify(queue[0])) as DeferredItem;
    await expect(ledger.retryDeferred(item)).rejects.toThrow("disk I/O error");
    expect(ledger.hasPending("r")).toBe(true);
    await ledger.retryDeferred(item);
    expect(ledger.hasPending("r")).toBe(false);
    expect(await ledger.settleOrQueue(input)).toEqual({ status: "duplicate" });
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 8800, reserved_micro: 0 });
    expect(await ledger.audit()).toEqual([]);
  });

  test("a failed transaction leaves no partial state", async () => {
    await reserve("r", 5000);
    await db.run("CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$");
    await db.run("CREATE TRIGGER boom BEFORE UPDATE OF status ON requests FOR EACH ROW EXECUTE FUNCTION boom()");
    await expect(settle("r", usage(1000, 500))).rejects.toThrow("boom");
    await db.run("DROP TRIGGER boom ON requests");
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 10_000, reserved_micro: 5000 });
    expect(await db.get("SELECT COUNT(*) n FROM usage_events")).toEqual({ n: 0 });
    expect(await ledger.audit()).toEqual([]);
    expect((await settle("r", usage(1000, 500))).status).toBe("settled");
  });
});

describe("invoice reconciliation", () => {
  test("matches, flags discrepancies, resolves ambiguous attempts, and is repeatable", async () => {
    await reserve("r1", 5000);
    await settle("r1", usage(1000, 500), {
      attempts: [
        attempt("amb-billed", { status: "timeout", ambiguous: true }),
        attempt("amb-free", { status: "timeout", ambiguous: true }),
        attempt("ok"),
      ],
    });
    await reserve("r2", 2000);
    await settle("r2", usage(1000, 0), { attempts: [attempt("mismatch")] });
    await reserve("r3", 2000);
    await settle("r3", usage(1000, 0), { attempts: [attempt("unbilled")] });

    const lines = [
      { attemptId: "ok", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, costMicro: 1200 },
      { attemptId: "amb-billed", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0, costMicro: 400 },
      { attemptId: "mismatch", inputTokens: 1100, cachedInputTokens: 0, outputTokens: 0, costMicro: 440 },
      { attemptId: "ghost", inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, costMicro: 10 },
    ];
    expect(await importInvoice(db, "p", lines)).toBe(4);
    expect(await importInvoice(db, "p", lines)).toBe(0);

    expect(await reconcile(db, "p", 2000)).toEqual({
      matched: 1,
      costMismatch: 1,
      ambiguousBilled: 1,
      ambiguousNotBilled: 1,
      unknownAttempt: 1,
      missingFromInvoice: 1,
    });
    expect(await reconcile(db, "p", 2000)).toEqual({
      matched: 0,
      costMismatch: 0,
      ambiguousBilled: 0,
      ambiguousNotBilled: 0,
      unknownAttempt: 0,
      missingFromInvoice: 0,
    });

    expect(await db.all("SELECT kind, ref, expected_micro AS e, actual_micro AS a FROM billing_discrepancies ORDER BY kind")).toEqual([
      { kind: "ambiguous_billed", ref: "amb-billed", e: 0, a: 400 },
      { kind: "cost_mismatch", ref: "mismatch", e: 400, a: 440 },
      { kind: "missing_from_invoice", ref: "unbilled", e: 400, a: 0 },
      { kind: "unknown_attempt", ref: "ghost", e: 0, a: 10 },
    ]);
    expect(await db.all("SELECT id, provider_cost_micro AS cost FROM attempts WHERE id LIKE 'amb-%' ORDER BY id")).toEqual([
      { id: "amb-billed", cost: 400 },
      { id: "amb-free", cost: 0 },
    ]);
    expect(await db.get("SELECT COUNT(*) n FROM attempts WHERE reconciled = 0")).toEqual({ n: 0 });
    expect(await ledger.audit()).toEqual([]);
  });
});

describe("lock order", () => {
  test("a top-up during settlements never deadlocks", async () => {
    for (let i = 0; i < 40; i++) await reserve(`dl${i}`, 100);
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) => [ledger.credit(acct, 1_000, `topup-${i}`), settle(`dl${i}`, usage(10, 10))]).flat(),
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(await ledger.audit()).toEqual([]);
  });

  test("concurrent settle, fail and expire of one request apply one effect", async () => {
    await reserve("race", 5000);
    clock.t += ledger.cfg.reservationTtlMs;
    const ops = await Promise.all([
      ...Array.from({ length: 10 }, () => settle("race", usage(1000, 500)).then((r) => r.status)),
      ledger.fail("race", [], "x"),
      ledger.expireStale(),
    ]);
    expect(ops.filter((s) => s === "settled")).toHaveLength(1);
    expect(await db.get("SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge'")).toEqual({ n: 1 });
    expect(await ledger.account(acct)).toMatchObject({ reserved_micro: 0, spent_micro: 1200 });
    expect(await ledger.audit()).toEqual([]);
  });

  test("expiry releases holds across several accounts", async () => {
    const other = await createAccount(db, "b", 10_000);
    await reserve("s1", 1000);
    await reserve("s2", 2000);
    await reserve("s3", 3000, other);
    clock.t += ledger.cfg.reservationTtlMs;
    expect(await ledger.expireStale()).toBe(3);
    expect((await ledger.account(acct)).reserved_micro).toBe(0);
    expect((await ledger.account(other)).reserved_micro).toBe(0);
    expect(await ledger.audit()).toEqual([]);
  });
});

describe("reserve errors", () => {
  test("a reused request id is 409 even when credit is short, 402 carries the available balance", async () => {
    await reserve("used", 9000);
    await expect(reserve("used", 1)).rejects.toThrowError(expect.objectContaining({ status: 409, code: "duplicate_request_id" }));
    await expect(reserve("used", 5000)).rejects.toThrowError(expect.objectContaining({ status: 409, code: "duplicate_request_id" }));
    await expect(reserve("new", 5000)).rejects.toThrowError(
      expect.objectContaining({ status: 402, metadata: { required_micro_usd: 5000, available_micro_usd: 1000 } }),
    );
    await expect(reserve("ghost", 5000, "no-such-account")).rejects.toThrowError(
      expect.objectContaining({ status: 402, metadata: { required_micro_usd: 5000, available_micro_usd: 0 } }),
    );
  });
});

describe("idempotency keys", () => {
  test("new, in progress, replay, reuse with another body, abandon", async () => {
    const idem = new Idempotency(db, () => clock.t);
    expect(await idem.begin(acct, "k", "h1", "req1")).toEqual({ kind: "new" });
    await expect(idem.begin(acct, "k", "h1", "req2")).rejects.toThrowError(
      expect.objectContaining({ code: "request_in_progress", status: 409 }),
    );
    await expect(idem.begin(acct, "k", "h2", "req2")).rejects.toThrowError(
      expect.objectContaining({ code: "idempotency_key_reused", status: 422 }),
    );
    await idem.complete(acct, "k", "req1", 200, '{"ok":true}');
    expect(await idem.begin(acct, "k", "h1", "req3")).toEqual({ kind: "replay", status: 200, body: '{"ok":true}', requestId: "req1" });
    expect(await idem.begin("other-account", "k", "h9", "req4")).toEqual({ kind: "new" });

    await idem.begin(acct, "s", "h", "req5");
    await idem.complete(acct, "s", "req5", 200, null);
    await expect(idem.begin(acct, "s", "h", "req6")).rejects.toThrowError(expect.objectContaining({ code: "idempotent_stream_completed" }));

    await idem.begin(acct, "f", "h", "req7");
    await idem.abandon(acct, "f", "req7");
    expect(await idem.begin(acct, "f", "h", "req8")).toEqual({ kind: "new" });

    clock.t += 25 * 60 * 60_000;
    expect(await idem.begin(acct, "k", "other", "req9")).toEqual({ kind: "new" });
  });

  test("a request cannot complete or abandon a key that another request has taken over", async () => {
    const idem = new Idempotency(db, () => clock.t);
    await idem.begin(acct, "t", "h", "first");
    await db.run("UPDATE idempotency_keys SET request_id = 'retry' WHERE key = 't'");
    await idem.abandon(acct, "t", "first");
    await idem.complete(acct, "t", "first", 200, '{"stale":true}');
    expect(await db.get("SELECT request_id, status FROM idempotency_keys WHERE key = 't'")).toEqual({
      request_id: "retry",
      status: "in_progress",
    });
  });

  test("the hash ignores key order and whitespace, not values", () => {
    expect(Idempotency.hash(JSON.parse('{"b":1,"a":[{"y":2,"x":1}]}'))).toBe(Idempotency.hash({ a: [{ x: 1, y: 2 }], b: 1 }));
    expect(Idempotency.hash({ a: 1 })).not.toBe(Idempotency.hash({ a: 2 }));
    expect(canonicalJson({ b: null, a: "s" })).toBe('{"a":"s","b":null}');
  });

  test("a key of an expired request stays taken while a settle of that request is pending", async () => {
    let pending = true;
    const idem = new Idempotency(
      db,
      () => clock.t,
      () => pending,
    );
    await reserve("exp-1", 100);
    expect(await idem.begin(acct, "e", "h", "exp-1")).toEqual({ kind: "new" });
    clock.t += 16 * 60_000;
    await ledger.expireStale();
    await expect(idem.begin(acct, "e", "h", "exp-2")).rejects.toThrowError(expect.objectContaining({ code: "request_in_progress" }));
    pending = false;
    expect(await idem.begin(acct, "e", "h", "exp-2")).toEqual({ kind: "new" });
  });

  test("stored response bodies are purged after the TTL", async () => {
    const idem = new Idempotency(db, () => clock.t);
    await idem.begin(acct, "old", "h", "r1");
    await idem.complete(acct, "old", "r1", 200, '{"secret":"completion text"}');
    clock.t += 23 * 60 * 60_000;
    await idem.begin(acct, "fresh", "h", "r2");
    expect(await idem.purgeExpired()).toBe(0);
    clock.t += 2 * 60 * 60_000;
    expect(await idem.purgeExpired()).toBe(1);
    expect(await db.get("SELECT COUNT(*) n FROM idempotency_keys WHERE key = 'old'")).toEqual({ n: 0 });
    expect(await db.get("SELECT COUNT(*) n FROM idempotency_keys WHERE key = 'fresh'")).toEqual({ n: 1 });
  });
});

describe("local rate limiter", () => {
  test("requests and tokens per minute, refill over time, refund", async () => {
    let t = 0;
    const rl = new LocalRateLimiter({ now: () => t });
    const limits = { rpm: 3, tpm: 1000 };
    for (let i = 0; i < 3; i++) expect((await rl.admit("k", limits, 100)).ok).toBe(true);
    expect(await rl.admit("k", limits, 100)).toMatchObject({ ok: false, limit: "rpm", retryAfterMs: 20_000 });
    t = 20_000;
    expect((await rl.admit("k", limits, 100)).ok).toBe(true);
    t = 120_000;
    expect(await rl.admit("k", limits, 900)).toMatchObject({ ok: true, remainingTokens: 100 });
    const denied = await rl.admit("k", limits, 400);
    expect(denied).toMatchObject({ ok: false, limit: "tpm", retryAfterMs: 18_000 });
    await rl.adjust("k", limits, 500);
    expect((await rl.admit("k", limits, 400)).ok).toBe(true);
    expect(await rl.admit("k", limits, 1001)).toMatchObject({ ok: false, limit: "tpm", impossible: true });
    expect((await rl.admit("other", limits, 1000)).ok).toBe(true);
    expect((await rl.admit("unlimited", { rpm: null, tpm: null }, 1e9)).ok).toBe(true);
  });

  test("a denied request takes nothing from either bucket", async () => {
    const rl = new LocalRateLimiter({ now: () => 0 });
    const limits = { rpm: 10, tpm: 100 };
    expect((await rl.admit("k", limits, 90)).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect((await rl.admit("k", limits, 50)).ok).toBe(false);
    expect(await rl.admit("k", limits, 10)).toMatchObject({ ok: true, remainingRequests: 8, remainingTokens: 0 });
  });
});

describe("a settlement the queue refuses", () => {
  const broken = (l: Ledger) => {
    l.fault = () => {
      throw new Error("db down");
    };
  };

  test("is reported as lost with everything needed to repair it, and expiry releases the hold", async () => {
    await reserve("r", 5000);
    broken(ledger);
    const lost: [string, string][] = [];
    const deferred: string[] = [];
    ledger.onDeferred = (item) => deferred.push(item.op);
    ledger.onLost = (item, err) => lost.push([item.requestId, err.message]);
    expect(await ledger.failOrQueue("r", [], "upstream_error")).toBe("deferred");
    expect(deferred).toEqual(["fail"]);
    expect(lost).toEqual([["r", "no settle queue"]]);
    expect(ledger.hasPending("r")).toBe(false);
    ledger.fault = () => {};
    clock.t += 16 * 60_000;
    expect(await ledger.expireStale()).toBe(1);
    expect(await ledger.account(acct)).toMatchObject({ balance_micro: 10_000, reserved_micro: 0 });
  });

  test("does not throw when nobody listens", async () => {
    broken(ledger);
    expect(await ledger.failOrQueue("r", [], "x")).toBe("deferred");
  });
});
