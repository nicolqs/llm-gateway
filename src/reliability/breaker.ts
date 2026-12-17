export type BreakerState = "closed" | "open" | "half_open";
export type Outcome = "success" | "failure" | "timeout" | "rate_limited";

export interface BreakerConfig {
  windowMs: number;
  minRequests: number;
  /** Trip when the failure rate in the window reaches this. */
  failureRate: number;
  /** Also trip at this lower rate when it is relFactor times the peers' rate. */
  relFailureRate: number;
  relFactor: number;
  consecutiveFailures: number;
  cooldownMs: number;
  maxCooldownMs: number;
  /** Closed this long without a trip resets the cooldown to its base. */
  stableMs: number;
  halfOpenProbes: number;
  halfOpenSuccesses: number;
  rateLimitBackoffMs: number;
  maxRateLimitBackoffMs: number;
}

export const DEFAULT_BREAKER: BreakerConfig = {
  windowMs: 30_000,
  minRequests: 10,
  failureRate: 0.5,
  relFailureRate: 0.2,
  relFactor: 4,
  consecutiveFailures: 5,
  cooldownMs: 5_000,
  maxCooldownMs: 300_000,
  stableMs: 60_000,
  halfOpenProbes: 1,
  halfOpenSuccesses: 2,
  rateLimitBackoffMs: 1_000,
  maxRateLimitBackoffMs: 60_000,
};

interface Entry {
  state: BreakerState;
  events: { t: number; bad: boolean }[];
  consecutive: number;
  trips: number;
  openUntil: number;
  closedAt: number;
  probes: number;
  probeSuccesses: number;
  consecutive429: number;
  backoffUntil: number;
}

export interface Transition {
  endpointId: string;
  from: BreakerState;
  to: BreakerState;
  reason: string;
  at: number;
  cooldownMs?: number;
}

export class Breaker {
  private entries = new Map<string, Entry>();
  readonly cfg: BreakerConfig;
  private now: () => number;
  private peersOf: (id: string) => string[];
  onTransition: (t: Transition) => void = () => {};

  constructor(opts: { cfg?: Partial<BreakerConfig>; now?: () => number; peersOf?: (id: string) => string[] } = {}) {
    this.cfg = { ...DEFAULT_BREAKER, ...opts.cfg };
    this.now = opts.now ?? Date.now;
    this.peersOf = opts.peersOf ?? (() => []);
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = {
        state: "closed",
        events: [],
        consecutive: 0,
        trips: 0,
        openUntil: 0,
        closedAt: this.now(),
        probes: 0,
        probeSuccesses: 0,
        consecutive429: 0,
        backoffUntil: 0,
      };
      this.entries.set(id, e);
    }
    return e;
  }

  private move(id: string, e: Entry, to: BreakerState, reason: string, cooldownMs?: number) {
    const from = e.state;
    e.state = to;
    this.onTransition({ endpointId: id, from, to, reason, at: this.now(), cooldownMs });
  }

  private refresh(id: string, e: Entry) {
    if (e.state === "open" && this.now() >= e.openUntil) {
      e.probes = 0;
      e.probeSuccesses = 0;
      this.move(id, e, "half_open", "cooldown elapsed");
    }
  }

  private prune(e: Entry) {
    const cutoff = this.now() - this.cfg.windowMs;
    let i = 0;
    while (i < e.events.length && e.events[i]!.t < cutoff) i++;
    if (i) e.events.splice(0, i);
  }

  private rate(e: Entry): { total: number; rate: number } {
    this.prune(e);
    const bad = e.events.reduce((a, ev) => a + (ev.bad ? 1 : 0), 0);
    return { total: e.events.length, rate: e.events.length ? bad / e.events.length : 0 };
  }

  reset(): void {
    this.entries.clear();
  }

  state(id: string): BreakerState {
    const e = this.entry(id);
    this.refresh(id, e);
    return e.state;
  }

  /** True while the endpoint must get no traffic: breaker open, or backing off after 429s. */
  isBlocked(id: string): boolean {
    return this.state(id) === "open" || this.now() < this.entry(id).backoffUntil;
  }

  isProbing(id: string): boolean {
    return this.state(id) === "half_open";
  }

  /** Milliseconds until the endpoint may be tried again. 0 when it is not blocked. */
  retryInMs(id: string): number {
    const e = this.entry(id);
    const until = Math.max(this.state(id) === "open" ? e.openUntil : 0, e.backoffUntil);
    return Math.max(0, until - this.now());
  }

  /**
   * Asks to send one request. Returns false when refused, "probe" when the request takes a half-open probe slot,
   * else "normal". Pass the same value back to record() or release().
   */
  allow(id: string): false | "normal" | "probe" {
    if (this.isBlocked(id)) return false;
    const e = this.entry(id);
    if (e.state === "half_open") {
      if (e.probes >= this.cfg.halfOpenProbes) return false;
      e.probes++;
      return "probe";
    }
    return "normal";
  }

  /** Releases a probe slot without recording a result (client cancelled, request-level error). */
  release(id: string, permit: "normal" | "probe" = "probe"): void {
    const e = this.entry(id);
    if (permit === "probe" && e.state === "half_open" && e.probes > 0) e.probes--;
  }

  private trip(id: string, e: Entry, reason: string) {
    e.trips++;
    const cooldown = Math.min(this.cfg.cooldownMs * 2 ** (e.trips - 1), this.cfg.maxCooldownMs);
    e.openUntil = this.now() + cooldown;
    e.consecutive = 0;
    e.events = [];
    this.move(id, e, "open", reason, cooldown);
  }

  record(id: string, outcome: Outcome, opts: { retryAfterMs?: number; permit?: "normal" | "probe" } = {}): void {
    const isProbe = opts.permit !== "normal";
    const e = this.entry(id);
    this.refresh(id, e);
    const now = this.now();

    if (outcome === "rate_limited") {
      // A 429 means the endpoint is alive but full. It pauses the endpoint and never counts toward opening the breaker.
      if (now >= e.backoffUntil) e.consecutive429++;
      const backoff =
        opts.retryAfterMs ?? Math.min(this.cfg.rateLimitBackoffMs * 2 ** (e.consecutive429 - 1), this.cfg.maxRateLimitBackoffMs);
      e.backoffUntil = Math.max(e.backoffUntil, now + Math.min(backoff, this.cfg.maxRateLimitBackoffMs));
      if (isProbe && e.state === "half_open" && e.probes > 0) e.probes--;
      return;
    }
    if (outcome === "success") e.consecutive429 = 0;

    const bad = outcome !== "success";
    if (e.state === "half_open") {
      // A request that started before the breaker opened says nothing about recovery.
      if (!isProbe) return;
      if (e.probes > 0) e.probes--;
      if (bad) {
        this.trip(id, e, `probe ${outcome}`);
        return;
      }
      if (++e.probeSuccesses >= this.cfg.halfOpenSuccesses) {
        e.closedAt = now;
        e.events = [];
        e.consecutive = 0;
        this.move(id, e, "closed", "probes succeeded");
      }
      return;
    }
    if (e.state === "open") return;

    if (!bad && e.trips > 0 && now - e.closedAt >= this.cfg.stableMs) e.trips = 0;
    this.prune(e);
    e.events.push({ t: now, bad });
    e.consecutive = bad ? e.consecutive + 1 : 0;
    if (!bad) return;

    if (e.consecutive >= this.cfg.consecutiveFailures) {
      this.trip(id, e, `${e.consecutive} consecutive failures`);
      return;
    }
    const { total, rate } = this.rate(e);
    if (total < this.cfg.minRequests) return;
    if (rate >= this.cfg.failureRate) {
      this.trip(id, e, `failure rate ${rate.toFixed(2)}`);
      return;
    }
    const peers = this.peersOf(id)
      .map((p) => this.rate(this.entry(p)))
      .filter((p) => p.total >= this.cfg.minRequests);
    if (peers.length && rate >= this.cfg.relFailureRate) {
      const peerRate = peers.reduce((a, p) => a + p.rate, 0) / peers.length;
      if (rate >= Math.max(peerRate, 0.01) * this.cfg.relFactor)
        this.trip(id, e, `failure rate ${rate.toFixed(2)} vs peers ${peerRate.toFixed(2)}`);
    }
  }
}
