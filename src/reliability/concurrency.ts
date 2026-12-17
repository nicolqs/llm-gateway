export interface ConcurrencyConfig {
  initial: number;
  min: number;
  max: number;
  /** Multiplier applied to the limit on overload (429 or timeout). */
  decrease: number;
  /** Minimum time between two decreases, so one burst of 429s counts once. */
  decreaseCooldownMs: number;
}

export const DEFAULT_CONCURRENCY: ConcurrencyConfig = { initial: 32, min: 1, max: 1000, decrease: 0.7, decreaseCooldownMs: 1000 };

interface Slot {
  limit: number;
  max: number;
  inflight: number;
  lastDecrease: number;
}

/** Per-endpoint concurrency limit that grows by one per window of successes and shrinks on overload (AIMD). */
export class ConcurrencyLimiter {
  private slots = new Map<string, Slot>();
  private cfg: ConcurrencyConfig;
  private now: () => number;

  constructor(opts: { cfg?: Partial<ConcurrencyConfig>; now?: () => number } = {}) {
    this.cfg = { ...DEFAULT_CONCURRENCY, ...opts.cfg };
    this.now = opts.now ?? Date.now;
  }

  private slot(id: string, hardMax?: number): Slot {
    let s = this.slots.get(id);
    if (!s) {
      const max = Math.min(hardMax ?? this.cfg.max, this.cfg.max);
      s = { limit: Math.min(this.cfg.initial, max), max, inflight: 0, lastDecrease: -Infinity };
      this.slots.set(id, s);
    }
    return s;
  }

  reset(): void {
    this.slots.clear();
  }

  limit(id: string): number {
    return Math.floor(this.slots.get(id)?.limit ?? this.cfg.initial);
  }

  inflight(id: string): number {
    return this.slots.get(id)?.inflight ?? 0;
  }

  acquire(id: string, hardMax?: number): boolean {
    const s = this.slot(id, hardMax);
    if (hardMax !== undefined) {
      s.max = Math.min(hardMax, this.cfg.max);
      s.limit = Math.min(s.limit, s.max);
    }
    if (s.inflight >= Math.floor(s.limit)) return false;
    s.inflight++;
    return true;
  }

  release(id: string, result: "success" | "overload" | "neutral"): void {
    const s = this.slots.get(id);
    if (!s) return;
    if (s.inflight > 0) s.inflight--;
    if (result === "success") {
      s.limit = Math.min(s.max, s.limit + 1 / Math.max(s.limit, 1));
    } else if (result === "overload" && this.now() - s.lastDecrease >= this.cfg.decreaseCooldownMs) {
      s.limit = Math.max(this.cfg.min, s.limit * this.cfg.decrease);
      s.lastDecrease = this.now();
    }
  }
}
