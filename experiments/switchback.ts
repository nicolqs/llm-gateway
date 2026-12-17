// Switchback experiment: two routing policies alternate in time blocks on the same live system.
// A per-request A/B split is not valid here, because both arms would share (and compete for) provider capacity.

import { DEFAULT_ROUTER_CONFIG, type RouterConfig } from "../src/routing/router.ts";
import { mockEndpoint, readSse, startHarness, user } from "../test/helpers.ts";

const BLOCK_MS = Number(process.env.BLOCK_MS ?? 6000);
const BURN_IN_MS = Number(process.env.BURN_IN_MS ?? 2000);
const BLOCKS = Number(process.env.BLOCKS ?? 16);
const USERS = Number(process.env.USERS ?? 60);

const ARMS: { name: string; cfg: Partial<RouterConfig> }[] = [
  { name: "A: adaptive (default)", cfg: {} },
  { name: "B: price only (latency and failures ignored)", cfg: { latencyMicroUsdPerSec: 0, errorPenalty: 0 } },
];

const h = await startHarness(
  (u) => [
    mockEndpoint(u, "cheap", {
      pricing: { version: "v1", inputPerM: 300_000, outputPerM: 1_200_000, cachedInputPerM: 30_000 },
      maxConcurrency: 25,
    }),
    mockEndpoint(u, "balanced", {
      pricing: { version: "v1", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 40_000 },
      maxConcurrency: 60,
    }),
    mockEndpoint(u, "fast", {
      pricing: { version: "v1", inputPerM: 700_000, outputPerM: 2_800_000, cachedInputPerM: 70_000 },
      maxConcurrency: 80,
    }),
  ],
  {},
  { concurrency: { initial: 80 } },
  { balanceMicro: 1e12, maxConcurrentPerAccount: 10_000 },
);
h.control("cheap", { ttftMs: 250, tokensPerSec: 60, outputTokens: 30, maxConcurrency: 20, retryAfterSec: 1 });
h.control("balanced", { ttftMs: 120, tokensPerSec: 120, outputTokens: 30 });
h.control("fast", { ttftMs: 50, tokensPerSec: 250, outputTokens: 30 });
const ticker = setInterval(() => h.router.tick(), 250);

const t0 = Date.now();
let arm = 0;
let blockStart = t0;
let n = 0;
const samples: {
  block: number;
  arm: number;
  ok: boolean;
  ttft: number;
  cost: number;
  attempts: number;
  sawRateLimit: boolean;
  inBurnIn: boolean;
}[] = [];
let block = 0;

async function userLoop() {
  while (block < BLOCKS) {
    const myBlock = block;
    const myArm = arm;
    const started = Date.now();
    const before = h.records.length;
    const res = await h.chat({ model: "mock/chat", stream: true, messages: user(`switchback ${n++}`) });
    const rid = res.headers.get("x-request-id");
    const ok = res.status === 200 && (await readSse(res)).done;
    if (!ok && res.status !== 200) await res.text().catch(() => {});
    const rec = h.records.slice(before).find((r) => r.requestId === rid) ?? h.records.find((r) => r.requestId === rid);
    samples.push({
      block: myBlock,
      arm: myArm,
      ok,
      ttft: rec?.ttftMs ?? NaN,
      cost: rec?.providerCostMicro ?? 0,
      attempts: rec?.attempts.length ?? 0,
      sawRateLimit: Boolean(rec?.attempts.some((a) => a.httpStatus === 429)),
      inBurnIn: started - blockStart < BURN_IN_MS,
    });
  }
}

const switcher = setInterval(() => {
  block++;
  if (block >= BLOCKS) return clearInterval(switcher);
  arm = block % 2;
  blockStart = Date.now();
  Object.assign(h.router.cfg, DEFAULT_ROUTER_CONFIG, ARMS[arm]!.cfg);
}, BLOCK_MS);

await Promise.all(Array.from({ length: USERS }, userLoop));
clearInterval(ticker);

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1);
const perBlock = Array.from({ length: BLOCKS }, (_, b) => {
  const s = samples.filter((x) => x.block === b && !x.inBurnIn);
  const good = s.filter((x) => x.ok);
  return {
    block: b,
    arm: b % 2,
    n: s.length,
    success_rate: good.length / Math.max(s.length, 1),
    ttft_p50_ms: median(good.map((x) => x.ttft).filter(Number.isFinite)),
    cost_per_success: mean(good.map((x) => x.cost)),
    hit_429_rate: s.filter((x) => x.sawRateLimit).length / Math.max(s.length, 1),
  };
});

// Blocks are the unit of analysis. Adjacent A,B blocks form pairs, which removes slow drift.
function compare(key: "ttft_p50_ms" | "cost_per_success" | "hit_429_rate" | "success_rate") {
  const diffs: number[] = [];
  for (let b = 0; b + 1 < BLOCKS; b += 2) diffs.push(perBlock[b + 1]![key] - perBlock[b]![key]);
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((a, d) => a + (d - m) ** 2, 0) / Math.max(diffs.length - 1, 1));
  const se = sd / Math.sqrt(diffs.length);
  // Two-sided 95% Student t critical values for n - 1 degrees of freedom.
  const T: Record<number, number> = {
    1: 12.71,
    2: 4.3,
    3: 3.18,
    4: 2.78,
    5: 2.57,
    6: 2.45,
    7: 2.36,
    8: 2.31,
    9: 2.26,
    10: 2.23,
    11: 2.2,
    12: 2.18,
    15: 2.13,
  };
  const t = T[diffs.length - 1] ?? 2.1;
  const r = (x: number) => Number(x.toFixed(4));
  return {
    a: r(mean(perBlock.filter((p) => p.arm === 0).map((p) => p[key]))),
    b: r(mean(perBlock.filter((p) => p.arm === 1).map((p) => p[key]))),
    b_minus_a: r(m),
    ci95: [r(m - t * se), r(m + t * se)],
    pairs: diffs.length,
  };
}

console.log(
  JSON.stringify(
    {
      design: { block_ms: BLOCK_MS, burn_in_ms: BURN_IN_MS, blocks: BLOCKS, users: USERS, arms: ARMS.map((a) => a.name) },
      samples_used: samples.filter((s) => !s.inBurnIn).length,
      samples_dropped_as_burn_in: samples.filter((s) => s.inBurnIn).length,
      ttft_p50_ms: compare("ttft_p50_ms"),
      cost_micro_usd_per_success: compare("cost_per_success"),
      hit_at_least_one_429: compare("hit_429_rate"),
      success_rate: compare("success_rate"),
      ledger_audit: await h.ledger.audit(),
    },
    null,
    2,
  ),
);
await h.close();
process.exit(0);
