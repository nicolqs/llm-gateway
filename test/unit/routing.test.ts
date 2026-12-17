import { describe, expect, test } from "vitest";
import { mulberry32 } from "../../llm-mock-provider/rng.ts";
import type { Endpoint } from "../../src/providers/types.ts";
import { routingCost } from "../../src/routing/cost.ts";
import { clampShares, DEFAULT_ROUTER_CONFIG, Router, type RouterConfig } from "../../src/routing/router.ts";
import { DEFAULT_PRIOR } from "../../src/routing/stats.ts";

function ep(provider: string, inputPerM: number, outputPerM = inputPerM * 4, cachedInputPerM = inputPerM): Endpoint {
  return {
    id: `${provider}/m`,
    provider,
    adapter: "openai/v1",
    baseUrl: "http://x",
    model: "m",
    upstreamModel: "m",
    region: "us",
    contextLength: 1000,
    maxOutputTokens: 100,
    capabilities: { tools: true, vision: false, jsonMode: false, jsonSchema: false },
    pricing: { version: "v1", inputPerM, outputPerM, cachedInputPerM },
  };
}

const stats = (over = {}) => ({ ...DEFAULT_PRIOR, samples: 10, inflight: 0, lastUpdated: 0, ...over });
const settle = (r: Router, ticks = 60) => {
  for (let i = 0; i < ticks; i++) r.tick();
};
const feed = (r: Router, e: Endpoint, n: number, o: Parameters<Router["observe"]>[1]) => {
  for (let i = 0; i < n; i++) r.observe(e, o);
};
const good = { ok: true, ttftMs: 500, tokensPerSec: 80 };

function draw(r: Router, eps: Endpoint[], n: number) {
  const counts = new Map<string, number>(eps.map((e) => [e.id, 0]));
  for (let i = 0; i < n; i++) {
    const first = r.route(eps).order[0]!;
    counts.set(first, counts.get(first)! + 1);
  }
  return counts;
}

describe("routing cost", () => {
  const cfg = { ...DEFAULT_ROUTER_CONFIG };
  const mix = { inputTokens: 1000, outputTokens: 0 };

  test("matches the published worked example: (0.40 price + 0.60 waiting) / 0.8 = 1.25", () => {
    const e = ep("a", 400);
    const c = routingCost(e, stats({ successProb: 0.8, ttftMs: 600, toolCallValidity: 1 }), mix, {
      ...cfg,
      latencyMicroUsdPerSec: 1,
      errorPenalty: 0,
    });
    expect(c.price).toBeCloseTo(0.4);
    expect(c.latency).toBeCloseTo(0.6);
    expect(c.total).toBeCloseTo(1.25);
  });

  test("a 1% error rate with an 8x penalty raises the price term by 8%", () => {
    const e = ep("a", 400);
    const c = routingCost(e, stats({ successProb: 0.99, toolCallValidity: 1 }), mix, { ...cfg, latencyMicroUsdPerSec: 0 });
    expect(c.failure / c.price).toBeCloseTo(0.08);
  });

  test("95% well-formed tool calls raise the price term by 5%", () => {
    const c = routingCost(ep("a", 400), stats({ toolCallValidity: 0.95 }), mix, cfg);
    expect(c.quality / c.price).toBeCloseTo(0.05);
  });

  test("cache hits lower the effective price", () => {
    const e = ep("a", 400, 1600, 40);
    const cold = routingCost(e, stats({ cacheHitRate: 0 }), mix, cfg).price;
    const warm = routingCost(e, stats({ cacheHitRate: 0.5 }), mix, cfg).price;
    expect(warm).toBeCloseTo(cold * 0.55);
  });
});

describe("clampShares", () => {
  test("respects floor and ceiling and sums to 1", () => {
    const s = clampShares([1000, 1, 1, 0], 0.02, 0.9);
    expect(s.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(Math.max(...s)).toBeLessThanOrEqual(0.9 + 1e-9);
    expect(Math.min(...s)).toBeGreaterThanOrEqual(0.02 - 1e-9);
    const even = clampShares([5, 3, 2], 0.02, 0.9);
    expect(even).toEqual([0.5, 0.3, 0.2]);
    const two = clampShares([1000, 1], 0.02, 0.9);
    expect(two[0]).toBeCloseTo(0.9);
    expect(two[1]).toBeCloseTo(0.1);
  });
});

describe("router", () => {
  const eps = [ep("cheap", 200_000), ep("mid", 400_000), ep("dear", 800_000)];
  const mk = (cfg: Partial<RouterConfig> = {}) => new Router(eps, { rng: mulberry32(1), cfg, now: () => 0 });

  test("shares follow cost, and picks follow shares", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    settle(r);
    const w = eps.map((e) => r.weight(e.id));
    expect(w[0]!).toBeGreaterThan(w[1]!);
    expect(w[1]!).toBeGreaterThan(w[2]!);
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    const n = 20000;
    const counts = draw(r, eps, n);
    for (const [i, e] of eps.entries()) expect(counts.get(e.id)! / n).toBeCloseTo(w[i]!, 1);
    expect(counts.get("dear/m")!).toBeGreaterThan(0);
  });

  test("it does not send everything to the best endpoint", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    settle(r);
    expect(r.weight("cheap/m")).toBeLessThanOrEqual(DEFAULT_ROUTER_CONFIG.ceiling + 1e-9);
    expect(r.weight("mid/m")).toBeGreaterThan(0.05);
  });

  test("a failing endpoint keeps the floor share so recovery is visible, then recovers", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    feed(r, eps[0]!, 50, { ok: false });
    settle(r);
    const floor = DEFAULT_ROUTER_CONFIG.floor;
    expect(r.weight("cheap/m")).toBeGreaterThanOrEqual(floor - 1e-9);
    expect(r.weight("cheap/m")).toBeLessThan(floor * 1.5);
    expect(draw(r, eps, 5000).get("cheap/m")!).toBeGreaterThan(0);
    feed(r, eps[0]!, 80, good);
    settle(r);
    expect(r.weight("cheap/m")).toBeGreaterThan(r.weight("mid/m"));
  });

  test("a share moves by at most maxStep per tick", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    settle(r);
    feed(r, eps[0]!, 100, { ok: false });
    let prev = eps.map((e) => r.weight(e.id));
    let moved = 0;
    for (let i = 0; i < 30; i++) {
      r.tick();
      const cur = eps.map((e) => r.weight(e.id));
      for (const [j, w] of cur.entries()) expect(Math.abs(w - prev[j]!)).toBeLessThanOrEqual(DEFAULT_ROUTER_CONFIG.maxStep + 1e-9);
      if (cur[0]! < prev[0]! - 1e-9) moved++;
      prev = cur;
    }
    expect(moved).toBeGreaterThan(2);
  });

  test("changes inside the dead band do not move shares", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    settle(r);
    const before = eps.map((e) => r.weight(e.id));
    feed(r, eps[1]!, 3, { ok: true, ttftMs: 510, tokensPerSec: 80 });
    r.tick();
    expect(eps.map((e) => r.weight(e.id))).toEqual(before);
  });

  test("alternating good and bad samples do not make shares swing", () => {
    const r = mk();
    for (const e of eps) feed(r, e, 20, good);
    settle(r);
    const series: number[] = [];
    for (let i = 0; i < 200; i++) {
      r.observe(eps[0]!, i % 2 ? good : { ok: false });
      r.tick();
      series.push(r.weight("cheap/m"));
    }
    const tail = series.slice(100);
    expect(Math.max(...tail) - Math.min(...tail)).toBeLessThan(0.1);
  });

  test("a new endpoint starts from its peers' numbers and gets traffic without history", () => {
    const r = mk();
    feed(r, eps[0]!, 20, { ok: true, ttftMs: 300, tokensPerSec: 100 });
    feed(r, eps[1]!, 20, { ok: true, ttftMs: 500, tokensPerSec: 50 });
    const s = r.stats.resolve("dear/m", ["cheap/m", "mid/m"]);
    expect(s.samples).toBe(0);
    expect(s.ttftMs).toBeCloseTo(400);
    expect(s.tokensPerSec).toBeCloseTo(75);
    settle(r);
    expect(r.weight("dear/m")).toBeGreaterThanOrEqual(DEFAULT_ROUTER_CONFIG.floor - 1e-9);
  });

  test("blocked endpoints get no traffic and probing endpoints get the floor", () => {
    const r = mk();
    r.isBlocked = (id) => id === "cheap/m";
    r.isProbing = (id) => id === "mid/m";
    settle(r, 5);
    expect(r.weight("cheap/m")).toBe(0);
    expect(r.weight("mid/m")).toBeCloseTo(DEFAULT_ROUTER_CONFIG.floor);
    const counts = draw(r, eps, 3000);
    expect(counts.get("cheap/m")).toBe(0);
    expect(r.route(eps).order).not.toContain("cheap/m");
  });

  test("overrides pin a share and 0 removes an endpoint", () => {
    const r = mk({ overrides: { "dear/m": 0.5, "mid/m": 0 } });
    settle(r);
    expect(r.weight("dear/m")).toBeCloseTo(0.5);
    expect(r.weight("mid/m")).toBe(0);
    expect(r.weight("cheap/m")).toBeCloseTo(0.5);
  });

  test("fallback order is a weighted draw from the endpoints that are left", () => {
    const r = mk();
    settle(r);
    const d = r.route(eps);
    expect([...d.order].sort()).toEqual(eps.map((e) => e.id).sort());
    expect(d.candidates.map((c) => c.endpoint)).toEqual(eps.map((e) => e.id));
    expect(d.candidates[0]!.cost.total).toBeGreaterThan(0);
  });

  test("affinity keeps a conversation on its endpoint while that is economical", () => {
    const cached = [
      ep("cheap", 200_000, 800_000, 20_000),
      ep("mid", 400_000, 1_600_000, 40_000),
      ep("dear", 4_000_000, 16_000_000, 400_000),
    ];
    const r = new Router(cached, { rng: mulberry32(3), now: () => 0 });
    settle(r);
    r.pin("conv", "mid/m");
    for (let i = 0; i < 50; i++) {
      const d = r.route(cached, { affinityKey: "conv" });
      expect(d.affinity).toBe("hit");
      expect(d.order[0]).toBe("mid/m");
    }
    r.pin("conv2", "dear/m");
    expect(r.route(cached, { affinityKey: "conv2" }).affinity).toBe("too_expensive");
    expect(r.route(cached, { affinityKey: "unknown" }).affinity).toBe("miss");
    r.isBlocked = (id) => id === "mid/m";
    r.tick();
    const d = r.route(cached, { affinityKey: "conv" });
    expect(d.affinity).toBe("miss");
    expect(d.order).not.toContain("mid/m");
  });

  test("affinity expires", () => {
    let t = 0;
    const r = new Router(eps, { rng: mulberry32(3), now: () => t });
    r.pin("k", "cheap/m");
    t = DEFAULT_ROUTER_CONFIG.affinityTtlMs + 1;
    expect(r.route(eps, { affinityKey: "k" }).affinity).toBe("miss");
  });

  test("explicit sort orders by the chosen metric", () => {
    const r = mk();
    feed(r, eps[0]!, 20, { ok: true, ttftMs: 900, tokensPerSec: 30 });
    feed(r, eps[1]!, 20, { ok: true, ttftMs: 200, tokensPerSec: 60 });
    feed(r, eps[2]!, 20, { ok: true, ttftMs: 500, tokensPerSec: 120 });
    expect(r.sorted(eps, "price").order).toEqual(["cheap/m", "mid/m", "dear/m"]);
    expect(r.sorted(eps, "latency").order).toEqual(["mid/m", "dear/m", "cheap/m"]);
    expect(r.sorted(eps, "throughput").order).toEqual(["dear/m", "mid/m", "cheap/m"]);
  });
});
