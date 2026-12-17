export interface EndpointStats {
  samples: number;
  successProb: number;
  ttftMs: number;
  tokensPerSec: number;
  toolCallValidity: number;
  cacheHitRate: number;
  /** Offline eval pass rate, 0 to 1 (experiments/evals). Unset means no eval result. */
  evalScore?: number;
  inflight: number;
  lastUpdated: number;
}

export interface Observation {
  ok: boolean;
  ttftMs?: number;
  tokensPerSec?: number;
  toolCallsValid?: boolean;
  cacheHitRate?: number;
}

export const DEFAULT_PRIOR: Omit<EndpointStats, "samples" | "inflight" | "lastUpdated"> = {
  successProb: 0.98,
  ttftMs: 800,
  tokensPerSec: 60,
  toolCallValidity: 0.98,
  cacheHitRate: 0,
};

export class StatsStore {
  private stats = new Map<string, EndpointStats>();
  private alpha: number;
  private now: () => number;

  constructor(alpha = 0.1, now: () => number = Date.now) {
    this.alpha = alpha;
    this.now = now;
  }

  get(id: string): EndpointStats | undefined {
    return this.stats.get(id);
  }

  /** Stats for an endpoint. One with no history starts from the mean of its peers, else from the default prior. */
  resolve(id: string, peers: string[]): EndpointStats {
    const own = this.stats.get(id);
    if (own && own.samples > 0) return own;
    const seen = peers.map((p) => this.stats.get(p)).filter((s): s is EndpointStats => Boolean(s && s.samples > 0));
    const mean = (f: (s: EndpointStats) => number, fallback: number) =>
      seen.length ? seen.reduce((a, s) => a + f(s), 0) / seen.length : fallback;
    return {
      samples: 0,
      inflight: own?.inflight ?? 0,
      lastUpdated: this.now(),
      successProb: mean((s) => s.successProb, DEFAULT_PRIOR.successProb),
      ttftMs: mean((s) => s.ttftMs, DEFAULT_PRIOR.ttftMs),
      tokensPerSec: mean((s) => s.tokensPerSec, DEFAULT_PRIOR.tokensPerSec),
      toolCallValidity: mean((s) => s.toolCallValidity, DEFAULT_PRIOR.toolCallValidity),
      cacheHitRate: mean((s) => s.cacheHitRate, DEFAULT_PRIOR.cacheHitRate),
    };
  }

  private ensure(id: string, peers: string[]): EndpointStats {
    let s = this.stats.get(id);
    if (!s || s.samples === 0) {
      s = { ...this.resolve(id, peers), inflight: s?.inflight ?? 0 };
      this.stats.set(id, s);
    }
    return s;
  }

  begin(id: string): void {
    const s = this.stats.get(id);
    if (s) s.inflight++;
    else this.stats.set(id, { ...DEFAULT_PRIOR, samples: 0, inflight: 1, lastUpdated: this.now() });
  }

  end(id: string): void {
    const s = this.stats.get(id);
    if (s && s.inflight > 0) s.inflight--;
  }

  observe(id: string, o: Observation, peers: string[] = []): void {
    const s = this.ensure(id, peers);
    const a = Math.max(this.alpha, 1 / (s.samples + 1));
    const mix = (prev: number, x: number) => prev + a * (x - prev);
    s.successProb = mix(s.successProb, o.ok ? 1 : 0);
    if (o.ttftMs !== undefined) s.ttftMs = mix(s.ttftMs, o.ttftMs);
    if (o.tokensPerSec !== undefined && Number.isFinite(o.tokensPerSec)) s.tokensPerSec = mix(s.tokensPerSec, o.tokensPerSec);
    if (o.toolCallsValid !== undefined) s.toolCallValidity = mix(s.toolCallValidity, o.toolCallsValid ? 1 : 0);
    if (o.cacheHitRate !== undefined) s.cacheHitRate = mix(s.cacheHitRate, o.cacheHitRate);
    s.samples++;
    s.lastUpdated = this.now();
  }
}
