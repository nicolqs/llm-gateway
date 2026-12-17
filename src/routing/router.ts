import type { Endpoint } from "../providers/types.ts";
import { type CostBreakdown, type CostConfig, effectivePrice, routingCost, type TokenMix } from "./cost.ts";
import { type EndpointStats, type Observation, StatsStore } from "./stats.ts";

export interface RouterConfig extends CostConfig {
  /** Sharpness of the share curve: share is proportional to (bestCost / cost) ^ exponent. */
  exponent: number;
  /** Minimum share for every routable endpoint, so recovery can be seen. */
  floor: number;
  /** Maximum share for one endpoint when it has peers. */
  ceiling: number;
  /** Largest change of one share per tick. */
  maxStep: number;
  /** Target changes smaller than this are ignored. */
  deadband: number;
  alpha: number;
  affinityMargin: number;
  affinityTtlMs: number;
  defaultMix: TokenMix;
  /** Fixed shares by endpoint id. 0 removes the endpoint from adaptive routing. */
  overrides: Record<string, number>;
  /** Share given to an endpoint added at runtime until it has onboardingSamples observations. */
  onboardingShare: number;
  onboardingSamples: number;
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  latencyMicroUsdPerSec: 100,
  errorPenalty: 8,
  qualityPenalty: 1,
  minSuccessProb: 0.05,
  exponent: 3,
  floor: 0.02,
  ceiling: 0.9,
  maxStep: 0.1,
  deadband: 0.01,
  alpha: 0.1,
  affinityMargin: 0.15,
  affinityTtlMs: 5 * 60_000,
  defaultMix: { inputTokens: 1000, outputTokens: 300 },
  overrides: {},
  onboardingShare: 0.05,
  onboardingSamples: 30,
};

export interface CandidateExplain {
  endpoint: string;
  weight: number;
  cost: CostBreakdown;
  samples: number;
}

export interface RoutingDecision {
  strategy: "adaptive" | "order" | `sort:${string}`;
  /** Models in the order they are tried, when the request listed fallback models. */
  models?: string[];
  candidates: CandidateExplain[];
  order: string[];
  affinity: "hit" | "miss" | "too_expensive" | "none";
}

export interface AffinityStore {
  get(key: string): string | undefined;
  set(key: string, endpointId: string, ttlMs: number): void;
}

export class MemoryAffinity implements AffinityStore {
  private map = new Map<string, { id: string; exp: number }>();
  private now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  get(key: string) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.id;
  }
  set(key: string, id: string, ttlMs: number) {
    if (this.map.size > 100_000) this.map.clear();
    this.map.set(key, { id, exp: this.now() + ttlMs });
  }
}

export class Router {
  readonly stats: StatsStore;
  readonly cfg: RouterConfig;
  private weights = new Map<string, number>();
  private costs = new Map<string, CostBreakdown>();
  private mixes = new Map<string, TokenMix>();
  private groups: Map<string, Endpoint[]>;
  private rng: () => number;
  private affinity: AffinityStore;
  private onboarding = new Set<string>();
  private evalScores = new Map<string, number>();
  /** Endpoints that must get no traffic this tick (set by the breaker). */
  isBlocked: (endpointId: string) => boolean = () => false;
  /** Endpoints limited to the floor share (half-open or new). */
  isProbing: (endpointId: string) => boolean = () => false;

  constructor(
    endpoints: Endpoint[],
    opts: { cfg?: Partial<RouterConfig>; rng?: () => number; now?: () => number; affinity?: AffinityStore } = {},
  ) {
    this.cfg = { ...DEFAULT_ROUTER_CONFIG, ...opts.cfg };
    this.rng = opts.rng ?? Math.random;
    this.stats = new StatsStore(this.cfg.alpha, opts.now);
    this.affinity = opts.affinity ?? new MemoryAffinity(opts.now);
    this.groups = new Map();
    for (const ep of endpoints) {
      const g = this.groups.get(ep.model) ?? [];
      g.push(ep);
      this.groups.set(ep.model, g);
    }
    for (const g of this.groups.values()) for (const ep of g) this.weights.set(ep.id, 1 / g.length);
    this.tick();
  }

  /** Sets offline eval pass rates by endpoint id. They lower the quality term of endpoints that fail evals. */
  setEvalScores(scores: Record<string, number>): void {
    for (const [id, v] of Object.entries(scores)) this.evalScores.set(id, Math.min(1, Math.max(0, v)));
  }

  private statsFor(ep: Endpoint): EndpointStats {
    const s = this.stats.resolve(ep.id, this.peers(ep));
    const e = this.evalScores.get(ep.id);
    return e === undefined ? s : { ...s, evalScore: e };
  }

  /** Adds an endpoint at runtime. It gets a small fixed share until enough of its own traffic has been observed. */
  add(ep: Endpoint): void {
    const g = this.groups.get(ep.model) ?? [];
    g.push(ep);
    this.groups.set(ep.model, g);
    this.weights.set(ep.id, 0);
    this.onboarding.add(ep.id);
    this.tick();
  }

  isOnboarding(id: string): boolean {
    if (!this.onboarding.has(id)) return false;
    if ((this.stats.get(id)?.samples ?? 0) >= this.cfg.onboardingSamples) {
      this.onboarding.delete(id);
      return false;
    }
    return true;
  }

  private peers(ep: Endpoint): string[] {
    return (this.groups.get(ep.model) ?? []).filter((e) => e.id !== ep.id).map((e) => e.id);
  }

  mix(model: string): TokenMix {
    return this.mixes.get(model) ?? this.cfg.defaultMix;
  }

  observeMix(model: string, inputTokens: number, outputTokens: number): void {
    const m = this.mixes.get(model) ?? { ...this.cfg.defaultMix };
    m.inputTokens += this.cfg.alpha * (inputTokens - m.inputTokens);
    m.outputTokens += this.cfg.alpha * (outputTokens - m.outputTokens);
    this.mixes.set(model, m);
  }

  observe(ep: Endpoint, o: Observation): void {
    this.stats.observe(ep.id, o, this.peers(ep));
  }

  weight(id: string): number {
    return this.weights.get(id) ?? 0;
  }

  snapshot(): { endpoint: string; model: string; weight: number; cost: CostBreakdown | undefined }[] {
    return [...this.groups].flatMap(([model, eps]) =>
      eps.map((ep) => ({ endpoint: ep.id, model, weight: this.weight(ep.id), cost: this.costs.get(ep.id) })),
    );
  }

  /** Recomputes shares. Called on a timer, never per request. */
  tick(): void {
    for (const [model, eps] of this.groups) {
      const mix = this.mix(model);
      const target = new Map<string, number>();
      let best = Infinity;
      for (const ep of eps) {
        const c = routingCost(ep, this.statsFor(ep), mix, this.cfg);
        this.costs.set(ep.id, c);
        if (!this.isBlocked(ep.id) && this.cfg.overrides[ep.id] !== 0) best = Math.min(best, c.total);
      }

      const fixed = new Map<string, number>();
      const free: Endpoint[] = [];
      for (const ep of eps) {
        const o = this.cfg.overrides[ep.id];
        if (this.isBlocked(ep.id) || o === 0) fixed.set(ep.id, 0);
        else if (o !== undefined) fixed.set(ep.id, o);
        else if (this.isProbing(ep.id)) fixed.set(ep.id, this.cfg.floor);
        else if (this.isOnboarding(ep.id)) fixed.set(ep.id, this.cfg.onboardingShare);
        else free.push(ep);
      }
      const fixedSum = [...fixed.values()].reduce((a, b) => a + b, 0);
      const budget = Math.max(0, 1 - fixedSum);
      const raw = free.map((ep) => (best / this.costs.get(ep.id)!.total) ** this.cfg.exponent);
      const shares = clampShares(raw, free.length > 1 ? this.cfg.floor : 0, free.length > 1 ? this.cfg.ceiling : 1);
      for (const [i, ep] of free.entries()) target.set(ep.id, shares[i]! * budget);
      for (const [id, w] of fixed) target.set(id, w);

      const diffs = free.map((ep) => target.get(ep.id)! - this.weights.get(ep.id)!);
      const maxDiff = Math.max(0, ...diffs.map(Math.abs));
      const lambda = maxDiff < this.cfg.deadband ? 0 : Math.min(1, this.cfg.maxStep / maxDiff);
      const stepped = free.map((ep, i) => this.weights.get(ep.id)! + lambda * diffs[i]!);
      const steppedSum = stepped.reduce((a, b) => a + b, 0);
      free.forEach((ep, i) => {
        const w = steppedSum > 0 ? (stepped[i]! / steppedSum) * budget : target.get(ep.id)!;
        this.weights.set(ep.id, w);
      });
      for (const [id, w] of fixed) this.weights.set(id, w);
    }
  }

  /**
   * Orders candidates for one request: weighted draw without replacement,
   * so each fallback is picked the same way from what is left.
   */
  route(candidates: Endpoint[], opts: { affinityKey?: string } = {}): RoutingDecision {
    const explain: CandidateExplain[] = candidates.map((ep) => ({
      endpoint: ep.id,
      weight: this.weight(ep.id),
      cost: this.costs.get(ep.id) ?? routingCost(ep, this.statsFor(ep), this.mix(ep.model), this.cfg),
      samples: this.stats.get(ep.id)?.samples ?? 0,
    }));

    const pool = candidates.map((ep) => ({ id: ep.id, w: this.weight(ep.id) }));
    const order: string[] = [];
    let affinity: RoutingDecision["affinity"] = "none";

    if (opts.affinityKey) {
      const pinned = this.affinity.get(opts.affinityKey);
      const ep = pinned ? candidates.find((c) => c.id === pinned) : undefined;
      affinity = "miss";
      if (ep && this.weight(ep.id) > 0) {
        const warm = routingCost(ep, this.statsFor(ep), this.mix(ep.model), this.cfg, 1).total;
        const bestOther = Math.min(...explain.filter((e) => e.endpoint !== ep.id && e.weight > 0).map((e) => e.cost.total), Infinity);
        if (warm <= bestOther * (1 + this.cfg.affinityMargin)) {
          affinity = "hit";
          order.push(ep.id);
          pool.splice(
            pool.findIndex((p) => p.id === ep.id),
            1,
          );
        } else affinity = "too_expensive";
      }
    }

    while (pool.length) {
      const total = pool.reduce((a, p) => a + p.w, 0);
      if (total <= 0) break;
      let r = this.rng() * total;
      let i = 0;
      for (; i < pool.length - 1; i++) {
        r -= pool[i]!.w;
        if (r < 0) break;
      }
      order.push(pool[i]!.id);
      pool.splice(i, 1);
    }
    return { strategy: "adaptive", candidates: explain, order, affinity };
  }

  pin(affinityKey: string, endpointId: string): void {
    this.affinity.set(affinityKey, endpointId, this.cfg.affinityTtlMs);
  }

  sorted(candidates: Endpoint[], by: "price" | "throughput" | "latency"): RoutingDecision {
    const key = (ep: Endpoint) => {
      const s = this.stats.resolve(ep.id, this.peers(ep));
      if (by === "price") return effectivePrice(ep, this.mix(ep.model), 0);
      if (by === "throughput") return -s.tokensPerSec;
      return s.ttftMs;
    };
    const order = [...candidates].sort((a, b) => key(a) - key(b) || a.id.localeCompare(b.id)).map((e) => e.id);
    return { strategy: `sort:${by}`, candidates: [], order, affinity: "none" };
  }
}

/** Normalizes raw scores to shares that sum to 1, raising low ones to the floor, then capping at the ceiling. */
export function clampShares(raw: number[], floor: number, ceiling: number): number[] {
  const n = raw.length;
  if (n === 0) return [];
  const total = raw.reduce((a, b) => a + b, 0);
  let shares = raw.map((r) => (total > 0 ? r / total : 1 / n));

  const atFloor = new Array<boolean>(n).fill(false);
  for (let iter = 0; iter < n; iter++) {
    let changed = false;
    shares.forEach((s, i) => {
      if (!atFloor[i] && s < floor) {
        atFloor[i] = true;
        changed = true;
      }
    });
    if (!changed) break;
    const floorSum = atFloor.filter(Boolean).length * floor;
    const freeSum = shares.reduce((a, s, i) => a + (atFloor[i] ? 0 : s), 0);
    // A share not at the floor is at least the floor, so freeSum is above 0 wherever it is divided by.
    shares = shares.map((s, i) => (atFloor[i] ? floor : (s / freeSum) * (1 - floorSum)));
  }

  for (let iter = 0; iter < n; iter++) {
    const over = shares.map((s) => s > ceiling + 1e-12);
    if (!over.some(Boolean)) break;
    const excess = shares.reduce((a, s, i) => a + (over[i] ? s - ceiling : 0), 0);
    const restSum = shares.reduce((a, s, i) => a + (over[i] ? 0 : s), 0);
    const restCount = over.filter((o) => !o).length;
    if (restCount === 0) break;
    shares = shares.map((s, i) => (over[i] ? ceiling : s + (restSum > 0 ? (s / restSum) * excess : excess / restCount)));
  }
  return shares;
}
