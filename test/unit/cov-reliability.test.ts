import { describe, expect, test } from "vitest";
import { type Admission, LocalRateLimiter, rateLimitHeaders } from "../../src/limits/ratelimit.ts";
import { Breaker, type Transition } from "../../src/reliability/breaker.ts";
import { ConcurrencyLimiter } from "../../src/reliability/concurrency.ts";
import { withTimeout } from "../../src/reliability/retry.ts";

function mkBreaker(peersOf?: (id: string) => string[]) {
  const clock = { t: 0 };
  const log: Transition[] = [];
  const b = new Breaker({ cfg: { cooldownMs: 1000, minRequests: 10 }, now: () => clock.t, peersOf });
  b.onTransition = (t) => log.push(t);
  return { b, clock, log };
}

const trip = (b: Breaker, id = "a") => {
  for (let i = 0; i < 5; i++) b.record(id, "failure");
};

describe("breaker probes and peer rates", () => {
  test("probe results recorded without a held permit still close a half-open breaker", () => {
    const { b, clock, log } = mkBreaker();
    trip(b);
    clock.t = 1000;
    expect(b.state("a")).toBe("half_open");
    b.record("a", "success", { permit: "probe" });
    b.record("a", "success", { permit: "probe" });
    expect(b.state("a")).toBe("closed");
    expect(log.map((t) => t.to)).toEqual(["open", "half_open", "closed"]);
  });

  test("peers with no traffic are ignored when comparing failure rates", () => {
    const { b } = mkBreaker(() => ["b"]);
    for (let i = 0; i < 9; i++) b.record("a", "success");
    b.record("a", "failure");
    expect(b.state("a")).toBe("closed");
    expect(b.state("b")).toBe("closed");
  });
});

test("releasing an endpoint the limiter never saw is a no-op", () => {
  const l = new ConcurrencyLimiter({ cfg: { initial: 4 } });
  l.release("ghost", "success");
  expect(l.inflight("ghost")).toBe(0);
  expect(l.limit("ghost")).toBe(4);
});

test("an infinite timeout returns the original promise", () => {
  const p = Promise.resolve(1);
  expect(withTimeout(p, Number.POSITIVE_INFINITY, "x")).toBe(p);
});

describe("rate limits", () => {
  test("all four buckets are checked: key and account, requests and tokens", async () => {
    const l = new LocalRateLimiter();
    const limits = { rpm: 10, tpm: 1000, accountId: "acct", accountRpm: 20, accountTpm: 500 };
    const ok = await l.admit("k", limits, 100);
    expect(ok.buckets?.map((b) => `${b.scope}:${b.kind}:${b.remaining}`)).toEqual([
      "key:rpm:9",
      "key:tpm:900",
      "account:rpm:19",
      "account:tpm:400",
    ]);
    expect(await l.admit("k", limits, 600)).toMatchObject({ ok: false, scope: "account", limit: "tpm", impossible: true });
  });

  test("headers: none for a refusal without a limit, 1s reset when no retry time is known, tightest bucket wins", () => {
    expect(rateLimitHeaders({ ok: false })).toEqual({});
    expect(rateLimitHeaders({ ok: false, limitValue: 10 })).toEqual({
      "ratelimit-limit": "10",
      "ratelimit-remaining": "0",
      "ratelimit-reset": "1",
    });
    const a: Admission = {
      ok: true,
      buckets: [
        { scope: "key", kind: "rpm", limit: 10, remaining: 2 },
        { scope: "account", kind: "rpm", limit: 100, remaining: 90 },
      ],
    };
    expect(rateLimitHeaders(a)).toEqual({ "ratelimit-limit": "10", "ratelimit-remaining": "2", "ratelimit-reset": "48" });
    expect(rateLimitHeaders({ ...a, buckets: a.buckets!.toReversed() })).toEqual(rateLimitHeaders(a));
    expect(rateLimitHeaders({ ok: true })).toEqual({});
  });
});
