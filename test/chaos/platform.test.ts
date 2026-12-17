import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { mulberry32 } from "../../llm-mock-provider/rng.ts";
import type { Endpoint } from "../../src/providers/types.ts";
import { DEFAULT_ROUTER_CONFIG, Router, type RouterConfig } from "../../src/routing/router.ts";
import { type Harness, mockEndpoint, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(async () => {
  h.reset();
  h.ledger.fault = () => {};
});

const A = { order: ["mock-a"], only: ["mock-a"] };

describe("database unavailable", () => {
  test("before dispatch: fail closed with 503, nothing is sent upstream, nothing is charged", async () => {
    const before = await h.ledger.account(h.accountId);
    h.ledger.fault = (op) => {
      if (op === "reserve") throw new Error("database is locked");
    };
    const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: A });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(((await res.json()) as any).error.code).toBe("ledger_unavailable");
    expect(h.stats("mock-a").requests).toBe(0);
    h.ledger.fault = () => {};
    expect(await h.ledger.account(h.accountId)).toEqual(before);
    expect((await h.chat({ model: "mock/chat", messages: user("hi"), provider: A })).status).toBe(200);
    expect(await h.ledger.audit()).toEqual([]);
  });

  test("after output was delivered: the response stands, settlement is retried and applied once", async () => {
    const before = (await h.ledger.account(h.accountId)).balance_micro;
    h.ledger.fault = (op) => {
      if (op === "settle") throw new Error("disk I/O error");
    };
    const { chunks, done } = await readSse(
      await h.chat(
        { model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: A },
        { headers: { "x-request-id": "db-down-00001" } },
      ),
    );
    expect(done).toBe(true);
    expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: 12 });
    expect((chunks.at(-1)!.usage as any).cost_micro_usd).toBeUndefined();
    expect(h.queue).toHaveLength(1);
    expect((await h.ledger.account(h.accountId)).reserved_micro).toBeGreaterThan(0);
    const item = h.queue.pop()!;
    await expect(h.ledger.retryDeferred(item)).rejects.toThrow("disk I/O error");

    h.ledger.fault = () => {};
    await h.ledger.retryDeferred(item);
    await h.ledger.retryDeferred(item);
    const acct = await h.ledger.account(h.accountId);
    expect(acct.reserved_micro).toBe(0);
    expect(before - acct.balance_micro).toBeGreaterThan(0);
    expect(
      await h.db.get(
        "SELECT COUNT(*) n FROM ledger_entries WHERE ref = (SELECT id FROM requests WHERE client_request_id = 'db-down-00001')",
      ),
    ).toEqual({ n: 1 });
    expect(await h.ledger.audit()).toEqual([]);
  });

  test("a failed request whose release could not be written is released on retry", async () => {
    h.control("mock-a", { down: true });
    h.ledger.fault = (op) => {
      if (op === "fail") throw new Error("database is locked");
    };
    expect((await h.chat({ model: "mock/chat", messages: user("hi"), provider: A })).status).toBe(502);
    expect((await h.ledger.account(h.accountId)).reserved_micro).toBeGreaterThan(0);
    h.ledger.fault = () => {};
    await h.ledger.retryDeferred(h.queue.pop()!);
    expect((await h.ledger.account(h.accountId)).reserved_micro).toBe(0);
    expect(await h.ledger.audit()).toEqual([]);
  });
});

describe("regional outage", () => {
  test("traffic leaves the failed region, and a region-restricted request fails instead of leaving it", async () => {
    h.control("mock-b", { down: true });
    for (let i = 0; i < 6; i++) {
      const res = await h.chat({ model: "mock/chat", messages: user(`r${i}`), provider: { order: ["mock-b"] } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).provider).not.toBe("mock-b");
    }
    expect(h.gate.breaker.state("mock-b/mock-chat")).toBe("open");

    const pinned = await h.chat({ model: "mock/chat", messages: user("eu only"), provider: { regions: ["eu"] } });
    expect(pinned.status).toBe(503);
    expect(((await pinned.json()) as any).error.code).toBe("no_available_endpoint");
    expect(Number(pinned.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(h.stats("mock-a").requests + h.stats("mock-c").requests).toBe(6);

    const none = await h.chat({ model: "mock/chat", messages: user("mars"), provider: { regions: ["mars"] } });
    expect(none.status).toBe(404);
    expect(((await none.json()) as any).error.code).toBe("no_eligible_endpoint");
  });
});

describe("new endpoint onboarding", () => {
  test("a new endpoint starts at a small share, is measured, then earns its share in bounded steps", async () => {
    const fresh = await startHarness((u) => [mockEndpoint(u, "mock-a"), mockEndpoint(u, "mock-b")], { onboardingSamples: 10 });
    try {
      const cheap = mockEndpoint(fresh.mockUrl, "mock-new", {
        pricing: { version: "v1", inputPerM: 40_000, outputPerM: 160_000, cachedInputPerM: 10_000 },
      });
      fresh.registry.add(cheap);
      fresh.router.add(cheap);
      await fresh.ledger.recordPricing([cheap]);
      for (let i = 0; i < 20; i++) fresh.router.tick();
      expect(fresh.router.weight(cheap.id)).toBeCloseTo(DEFAULT_ROUTER_CONFIG.onboardingShare);
      expect(fresh.router.stats.resolve(cheap.id, ["mock-a/mock-chat", "mock-b/mock-chat"]).samples).toBe(0);

      let served = 0;
      for (let i = 0; i < 400 && fresh.router.isOnboarding(cheap.id); i++) {
        const res = await fresh.chat({
          model: "mock/chat",
          messages: user(`n${i}`),
          stream: true,
          stream_options: { include_usage: true },
        });
        if ((await readSse(res)).chunks[0]!.provider === "mock-new") served++;
      }
      expect(served).toBe(10);
      expect(fresh.router.isOnboarding(cheap.id)).toBe(false);

      const steps: number[] = [];
      let prev = fresh.router.weight(cheap.id);
      for (let i = 0; i < 30; i++) {
        fresh.router.tick();
        steps.push(fresh.router.weight(cheap.id) - prev);
        prev = fresh.router.weight(cheap.id);
      }
      expect(Math.max(...steps)).toBeLessThanOrEqual(DEFAULT_ROUTER_CONFIG.maxStep + 1e-9);
      expect(fresh.router.weight(cheap.id)).toBeGreaterThan(0.5);
      expect(await fresh.ledger.audit()).toEqual([]);
    } finally {
      await fresh.close();
    }
  }, 30_000);
});

describe("routing oscillation", () => {
  // Two endpoints whose latency grows with the load they receive, as when capacity is shared.
  // Sending more traffic to the faster one makes it the slower one: a naive router flips back and forth.
  function run(cfg: Partial<RouterConfig>) {
    const eps = ["x", "y"].map((p, i) => ({
      ep: { ...mockEndpoint("http://x", p), id: `${p}/m`, model: "m" } as Endpoint,
      baseTtft: 200 + i * 150,
    }));
    const r = new Router(
      eps.map((e) => e.ep),
      { rng: mulberry32(9), now: () => 0, cfg },
    );
    const series: number[] = [];
    for (let tick = 0; tick < 400; tick++) {
      for (const { ep, baseTtft } of eps) {
        const load = r.weight(ep.id);
        // Ticks 20 to 39: y fails, which pushes traffic to x. Then y recovers.
        const ok = !(ep.provider === "y" && tick >= 20 && tick < 40);
        for (let i = 0; i < 5; i++) r.observe(ep, { ok, ttftMs: baseTtft + 20_000 * load * load, tokensPerSec: 80 });
      }
      r.tick();
      series.push(r.weight("x/m"));
    }
    const tail = series.slice(250);
    let reversals = 0;
    for (let i = 2; i < tail.length; i++) {
      if ((tail[i - 1]! - tail[i - 2]!) * (tail[i]! - tail[i - 1]!) < -1e-12) reversals++;
    }
    return { peak: Math.max(...series.slice(20, 60)), amplitude: Math.max(...tail) - Math.min(...tail), reversals, final: tail.at(-1)! };
  }

  test("default settings settle after a shock; without damping shares swing forever", async () => {
    const damped = run({});
    const naive = run({ maxStep: 1, deadband: 0, alpha: 1 });
    expect(naive.amplitude).toBeGreaterThan(0.5);
    expect(naive.reversals).toBeGreaterThan(100);
    expect(damped.peak).toBeGreaterThan(0.7);
    expect(damped.amplitude).toBeLessThan(0.02);
    expect(damped.reversals).toBeLessThan(5);
    expect(damped.final).toBeGreaterThan(0.4);
    expect(damped.final).toBeLessThan(0.6);
  });
});
