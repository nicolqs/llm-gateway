import { describe, expect, test } from "vitest";
import { mulberry32 } from "../../llm-mock-provider/rng.ts";
import { Breaker, type Transition } from "../../src/reliability/breaker.ts";
import { ConcurrencyLimiter } from "../../src/reliability/concurrency.ts";
import { backoffMs, RetryBudget, TimeoutError, withTimeout } from "../../src/reliability/retry.ts";

function mkBreaker(cfg = {}, peersOf?: (id: string) => string[]) {
  const clock = { t: 0 };
  const log: Transition[] = [];
  const b = new Breaker({ cfg: { cooldownMs: 1000, minRequests: 10, ...cfg }, now: () => clock.t, peersOf });
  b.onTransition = (t) => log.push(t);
  return { b, clock, log };
}

describe("circuit breaker", () => {
  test("closed -> open -> half-open -> closed", () => {
    const { b, clock, log } = mkBreaker();
    for (let i = 0; i < 4; i++) b.record("a", "failure");
    expect(b.state("a")).toBe("closed");
    b.record("a", "failure");
    expect(b.state("a")).toBe("open");
    expect(b.allow("a")).toBe(false);
    expect(b.retryInMs("a")).toBe(1000);
    clock.t = 999;
    expect(b.isBlocked("a")).toBe(true);
    clock.t = 1000;
    expect(b.state("a")).toBe("half_open");
    expect(b.isProbing("a")).toBe(true);
    expect(b.allow("a")).toBeTruthy();
    expect(b.allow("a")).toBe(false);
    b.record("a", "success");
    expect(b.state("a")).toBe("half_open");
    expect(b.allow("a")).toBeTruthy();
    b.record("a", "success");
    expect(b.state("a")).toBe("closed");
    expect(log.map((t) => `${t.from}>${t.to}`)).toEqual(["closed>open", "open>half_open", "half_open>closed"]);
  });

  test("a failed probe reopens with a doubled cooldown, capped, and resets after a stable period", () => {
    const { b, clock, log } = mkBreaker({ maxCooldownMs: 3000, stableMs: 10_000 });
    for (let i = 0; i < 5; i++) b.record("a", "failure");
    const cooldowns = [log.at(-1)!.cooldownMs];
    for (let i = 0; i < 3; i++) {
      clock.t += cooldowns.at(-1)!;
      expect(b.allow("a")).toBeTruthy();
      b.record("a", "timeout");
      cooldowns.push(log.at(-1)!.cooldownMs);
    }
    expect(cooldowns).toEqual([1000, 2000, 3000, 3000]);
    clock.t += 3000;
    b.allow("a");
    b.record("a", "success");
    b.allow("a");
    b.record("a", "success");
    expect(b.state("a")).toBe("closed");
    clock.t += 10_000;
    b.record("a", "success");
    for (let i = 0; i < 5; i++) b.record("a", "failure");
    expect(log.at(-1)!.cooldownMs).toBe(1000);
  });

  test("trips on the failure rate in the window, and old events age out", () => {
    const { b, clock } = mkBreaker({ consecutiveFailures: 100, windowMs: 1000 });
    for (let i = 0; i < 10; i++) b.record("a", i % 2 ? "failure" : "success");
    expect(b.state("a")).toBe("open");

    const { b: b2, clock: c2 } = mkBreaker({ consecutiveFailures: 100, windowMs: 1000 });
    for (let i = 0; i < 6; i++) b2.record("a", "failure");
    c2.t = 2000;
    for (let i = 0; i < 9; i++) b2.record("a", "success");
    b2.record("a", "failure");
    expect(b2.state("a")).toBe("closed");
    void clock;
  });

  test("trips at a lower rate when far worse than peers", () => {
    const peers = (id: string) => ["a", "b"].filter((x) => x !== id);
    const run = (peerFailures: number) => {
      const { b } = mkBreaker({ consecutiveFailures: 100 }, peers);
      for (let i = 0; i < 20; i++) b.record("b", i < peerFailures ? "failure" : "success");
      for (let i = 0; i < 20; i++) b.record("a", i % 4 === 0 ? "failure" : "success");
      return b.state("a");
    };
    expect(run(0)).toBe("open");
    expect(run(5)).toBe("closed");
  });

  test("429 backs off for Retry-After without opening the breaker", () => {
    const { b, clock } = mkBreaker();
    b.record("a", "rate_limited", { retryAfterMs: 4000 });
    expect(b.state("a")).toBe("closed");
    expect(b.isBlocked("a")).toBe(true);
    expect(b.retryInMs("a")).toBe(4000);
    clock.t = 4000;
    expect(b.allow("a")).toBeTruthy();
  });

  test("a burst of 429s pauses the endpoint but never opens the breaker", () => {
    const { b, clock, log } = mkBreaker();
    for (let i = 0; i < 50; i++) b.record("a", "rate_limited", { retryAfterMs: 2000 });
    expect(b.state("a")).toBe("closed");
    expect(log).toEqual([]);
    expect(b.retryInMs("a")).toBe(2000);
    clock.t = 2000;
    expect(b.allow("a")).toBeTruthy();
    for (let i = 0; i < 4; i++) b.record("a", "failure");
    for (let i = 0; i < 20; i++) b.record("a", "rate_limited", { retryAfterMs: 1 });
    expect(b.state("a")).toBe("closed");
    b.record("a", "failure");
    expect(b.state("a")).toBe("open");
  });

  test("a 429 on a recovery probe frees the probe slot and keeps the breaker half-open", () => {
    const { b, clock } = mkBreaker();
    for (let i = 0; i < 5; i++) b.record("a", "failure");
    clock.t = 1000;
    expect(b.allow("a")).toBeTruthy();
    b.record("a", "rate_limited", { retryAfterMs: 500 });
    expect(b.state("a")).toBe("half_open");
    expect(b.allow("a")).toBe(false);
    clock.t = 1500;
    expect(b.allow("a")).toBeTruthy();
  });

  test("429 without Retry-After backs off exponentially", () => {
    const { b, clock } = mkBreaker({ rateLimitBackoffMs: 100, consecutiveFailures: 100 });
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      b.record("a", "rate_limited");
      waits.push(b.retryInMs("a"));
      clock.t += b.retryInMs("a");
    }
    expect(waits).toEqual([100, 200, 400, 800]);
    b.record("a", "success");
    b.record("a", "rate_limited");
    expect(b.retryInMs("a")).toBe(100);
  });

  test("release frees a probe slot without counting a result", () => {
    const { b, clock } = mkBreaker();
    for (let i = 0; i < 5; i++) b.record("a", "failure");
    clock.t = 1000;
    expect(b.allow("a")).toBeTruthy();
    b.release("a");
    expect(b.allow("a")).toBeTruthy();
    expect(b.state("a")).toBe("half_open");
  });
});

describe("adaptive concurrency", () => {
  test("admits up to the limit, grows on success, shrinks once per overload burst", () => {
    let t = 0;
    const l = new ConcurrencyLimiter({ cfg: { initial: 4, decreaseCooldownMs: 1000 }, now: () => t });
    for (let i = 0; i < 4; i++) expect(l.acquire("a")).toBe(true);
    expect(l.acquire("a")).toBe(false);
    for (let i = 0; i < 4; i++) l.release("a", "success");
    expect(l.limit("a")).toBe(4);
    for (let i = 0; i < 20; i++) {
      l.acquire("a");
      l.release("a", "success");
    }
    expect(l.limit("a")).toBeGreaterThan(4);
    const before = l.limit("a");
    for (let i = 0; i < 5; i++) {
      l.acquire("a");
      l.release("a", "overload");
    }
    expect(l.limit("a")).toBe(Math.floor(before * 0.7));
    t = 1000;
    l.acquire("a");
    l.release("a", "overload");
    expect(l.limit("a")).toBeLessThan(Math.floor(before * 0.7));
    expect(l.inflight("a")).toBe(0);
  });

  test("never exceeds the endpoint's hard maximum or drops below the minimum", () => {
    const l = new ConcurrencyLimiter({ cfg: { initial: 32, decreaseCooldownMs: 0 } });
    expect(l.acquire("a", 2)).toBe(true);
    expect(l.acquire("a", 2)).toBe(true);
    expect(l.acquire("a", 2)).toBe(false);
    for (let i = 0; i < 50; i++) l.release("a", "success");
    expect(l.limit("a")).toBe(2);
    for (let i = 0; i < 50; i++) l.release("a", "overload");
    expect(l.limit("a")).toBe(1);
  });
});

describe("retries", () => {
  test("the retry budget refills as a share of requests", () => {
    const b = new RetryBudget(0.2, 2);
    expect(b.tryRetry("m")).toBe(true);
    expect(b.tryRetry("m")).toBe(true);
    expect(b.tryRetry("m")).toBe(false);
    for (let i = 0; i < 4; i++) b.onRequest("m");
    expect(b.tryRetry("m")).toBe(false);
    b.onRequest("m");
    expect(b.tryRetry("m")).toBe(true);
    expect(b.tryRetry("other")).toBe(true);
  });

  test("backoff is jittered inside an exponential, capped envelope", () => {
    const rng = mulberry32(5);
    for (let attempt = 1; attempt <= 8; attempt++) {
      const cap = Math.min(1000, 25 * 2 ** (attempt - 1));
      const samples = Array.from({ length: 200 }, () => backoffMs(attempt, 25, 1000, rng));
      expect(Math.max(...samples)).toBeLessThanOrEqual(cap);
      expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...samples) - Math.min(...samples)).toBeGreaterThan(cap * 0.5);
    }
  });

  test("withTimeout cancels the work and rejects", async () => {
    let cancelled = false;
    const p = withTimeout(new Promise(() => {}), 10, "upstream_timeout", () => (cancelled = true));
    await expect(p).rejects.toBeInstanceOf(TimeoutError);
    expect(cancelled).toBe(true);
    await expect(withTimeout(Promise.resolve(1), 10, "x")).resolves.toBe(1);
  });
});

test("breaker: a long run of successes keeps only the window's events in memory", () => {
  const { b, clock } = mkBreaker({ windowMs: 30_000 });
  for (let i = 0; i < 10_000; i++) {
    clock.t = i * 1000;
    b.record("a", "success", { permit: "normal" });
  }
  expect((b as unknown as { entries: Map<string, { events: unknown[] }> }).entries.get("a")!.events.length).toBeLessThanOrEqual(31);
});
