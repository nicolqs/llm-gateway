// Offline routing replay: runs a request trace through the real Router against a provider model in virtual time.
// Usage: node experiments/replay.ts [trace.jsonl]   (no file: a seeded synthetic trace)
import { readFileSync } from "node:fs";
import { mulberry32 } from "../llm-mock-provider/rng.ts";
import { providerCost } from "../src/billing/pricing.ts";
import type { Endpoint } from "../src/providers/types.ts";
import { Breaker } from "../src/reliability/breaker.ts";
import { Router, type RouterConfig } from "../src/routing/router.ts";

export interface TraceRow {
  t: number;
  inputTokens: number;
  outputTokens: number;
  conversation?: string;
}

interface ProviderModel {
  id: string;
  inputPerM: number;
  outputPerM: number;
  ttftMs: number;
  tokensPerSec: number;
  /** Concurrent requests it serves at full speed. Latency grows past this, and it returns 429 at twice this. */
  capacity: number;
  errorRate: number;
  outages: [number, number][];
}

export const PROVIDERS: ProviderModel[] = [
  {
    id: "cheap",
    inputPerM: 300_000,
    outputPerM: 1_200_000,
    ttftMs: 700,
    tokensPerSec: 45,
    capacity: 40,
    errorRate: 0.01,
    outages: [[120_000, 150_000]],
  },
  { id: "balanced", inputPerM: 400_000, outputPerM: 1_600_000, ttftMs: 400, tokensPerSec: 70, capacity: 60, errorRate: 0.005, outages: [] },
  { id: "fast", inputPerM: 700_000, outputPerM: 2_800_000, ttftMs: 200, tokensPerSec: 120, capacity: 80, errorRate: 0.005, outages: [] },
];

export function syntheticTrace(seed: number, durationMs: number, baseRps: number): TraceRow[] {
  const rng = mulberry32(seed);
  const rows: TraceRow[] = [];
  let t = 0;
  while (t < durationMs) {
    // Load doubles in the middle third of the trace.
    const rps = t > durationMs / 3 && t < (2 * durationMs) / 3 ? baseRps * 2 : baseRps;
    t += (-Math.log(1 - rng()) / rps) * 1000;
    rows.push({
      t,
      inputTokens: Math.round(200 + rng() * 3000),
      outputTokens: Math.round(50 + rng() * 500),
      conversation: rng() < 0.3 ? `c${Math.floor(rng() * 200)}` : undefined,
    });
  }
  return rows;
}

export interface Policy {
  name: string;
  router?: Partial<RouterConfig>;
  /** Fixed order instead of the router's weighted draw. */
  order?: (eps: Endpoint[]) => Endpoint[];
}

export const POLICIES: Policy[] = [
  { name: "adaptive (default)" },
  { name: "adaptive, no damping", router: { maxStep: 1, deadband: 0, alpha: 1 } },
  { name: "adaptive, no exploration floor", router: { floor: 0 } },
  { name: "cheapest first", order: (eps) => [...eps].sort((a, b) => a.pricing.inputPerM - b.pricing.inputPerM) },
  { name: "uniform random", router: { exponent: 0 } },
];

export function replay(trace: TraceRow[], policy: Policy, seed = 1) {
  const rng = mulberry32(seed);
  let now = 0;
  const eps: Endpoint[] = PROVIDERS.map(
    (p) =>
      ({
        id: p.id,
        provider: p.id,
        model: "m",
        pricing: { version: "v1", inputPerM: p.inputPerM, outputPerM: p.outputPerM, cachedInputPerM: p.inputPerM / 10 },
      }) as Endpoint,
  );
  const model = new Map(PROVIDERS.map((p) => [p.id, p]));
  const router = new Router(eps, { rng, now: () => now, cfg: policy.router });
  const breaker = new Breaker({ now: () => now, peersOf: (id) => eps.filter((e) => e.id !== id).map((e) => e.id) });
  router.isBlocked = (id) => breaker.isBlocked(id);
  router.isProbing = (id) => breaker.isProbing(id);

  const inflight = new Map<string, number[]>(eps.map((e) => [e.id, []]));
  const pending: { at: number; run: () => void }[] = [];
  const flush = (until: number) => {
    pending.sort((a, b) => a.at - b.at);
    while (pending.length && pending[0]!.at <= until) {
      const ev = pending.shift()!;
      now = ev.at;
      ev.run();
    }
  };

  let nextTick = 1000;
  let ok = 0;
  let rateLimited = 0;
  let attempts = 0;
  let cost = 0;
  const ttfts: number[] = [];
  const served = new Map<string, number>(eps.map((e) => [e.id, 0]));
  const shareSeries = new Map<string, number[]>(eps.map((e) => [e.id, []]));

  for (const row of trace) {
    while (nextTick <= row.t) {
      flush(nextTick);
      now = nextTick;
      router.tick();
      for (const e of eps) shareSeries.get(e.id)!.push(router.weight(e.id));
      nextTick += 1000;
    }
    flush(row.t);
    now = row.t;

    const live = eps.filter((e) => !breaker.isBlocked(e.id));
    const order = policy.order
      ? policy.order(live)
      : router.route(live, { affinityKey: row.conversation }).order.map((id) => eps.find((e) => e.id === id)!);
    let waited = 0;
    for (const ep of order.slice(0, 3)) {
      if (!breaker.allow(ep.id)) continue;
      attempts++;
      const p = model.get(ep.id)!;
      const start = row.t + waited;
      const busy = inflight.get(ep.id)!.filter((end) => end > start);
      inflight.set(ep.id, busy);
      const down = p.outages.some(([a, b]) => start >= a && start < b);
      const overloaded = busy.length >= p.capacity * 2;
      if (down || overloaded || rng() < p.errorRate) {
        if (overloaded) rateLimited++;
        waited += down ? 50 : 100;
        const outcome = overloaded ? "rate_limited" : "failure";
        pending.push({
          at: start + (down ? 50 : 100),
          run: () => {
            breaker.record(ep.id, outcome, overloaded ? { retryAfterMs: 2000 } : {});
            router.observe(ep, { ok: false });
          },
        });
        continue;
      }
      const slow = 1 + Math.max(0, busy.length / p.capacity - 1) ** 2 * 4 + (busy.length / p.capacity) * 0.5;
      const ttft = p.ttftMs * slow;
      const tps = p.tokensPerSec / slow;
      const duration = ttft + (row.outputTokens / tps) * 1000;
      busy.push(start + duration);
      pending.push({
        at: start + duration,
        run: () => {
          breaker.record(ep.id, "success");
          router.observe(ep, { ok: true, ttftMs: ttft, tokensPerSec: tps, cacheHitRate: 0 });
          router.observeMix("m", row.inputTokens, row.outputTokens);
        },
      });
      if (row.conversation) router.pin(row.conversation, ep.id);
      ok++;
      ttfts.push(waited + ttft);
      cost += providerCost(ep.pricing, { inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedInputTokens: 0 });
      served.set(ep.id, served.get(ep.id)! + 1);
      break;
    }
  }

  ttfts.sort((a, b) => a - b);
  const pct = (q: number) => Math.round(ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * q))] ?? NaN);
  // Mean absolute change of a share between ticks: how much the allocation moves around.
  const churn =
    [...shareSeries.values()].reduce(
      (sum, s) => sum + s.slice(1).reduce((a, w, i) => a + Math.abs(w - s[i]!), 0) / Math.max(1, s.length - 1),
      0,
    ) / shareSeries.size;
  return {
    policy: policy.name,
    requests: trace.length,
    success_rate: Number((ok / trace.length).toFixed(4)),
    attempts_per_request: Number((attempts / trace.length).toFixed(3)),
    rate_limited_attempts: rateLimited,
    ttft_p50_ms: pct(0.5),
    ttft_p95_ms: pct(0.95),
    cost_micro_usd_per_success: Math.round(cost / Math.max(ok, 1)),
    share_served: Object.fromEntries([...served].map(([k, v]) => [k, Number((v / Math.max(ok, 1)).toFixed(3))])),
    share_churn_per_tick: Number(churn.toFixed(4)),
  };
}

if (import.meta.main) {
  const file = process.argv[2];
  const trace: TraceRow[] = file
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as TraceRow)
    : syntheticTrace(Number(process.env.SEED ?? 7), 300_000, Number(process.env.RPS ?? 15));
  const rows = POLICIES.map((p) => replay(trace, p));
  console.log(
    JSON.stringify(
      {
        trace: file ?? `synthetic, seed ${process.env.SEED ?? 7}, 300 s, ${process.env.RPS ?? 15} rps doubling in the middle third`,
        providers: PROVIDERS,
        results: rows,
      },
      null,
      2,
    ),
  );
}
