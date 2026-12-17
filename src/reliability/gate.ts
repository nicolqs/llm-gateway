import type { AttemptRecord } from "../gateway/execute.ts";
import type { Endpoint, Usage } from "../providers/types.ts";
import type { Router } from "../routing/router.ts";
import { Breaker, type BreakerConfig } from "./breaker.ts";
import { type ConcurrencyConfig, ConcurrencyLimiter } from "./concurrency.ts";
import { RetryBudget } from "./retry.ts";

export interface ReliabilityConfig {
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  totalDeadlineMs: number;
  /** Per attempt: time allowed until the first token (streaming) or the full response (non-streaming). */
  firstTokenDeadlineMs: number;
  attemptTimeoutMs: number;
  /** Longest gap allowed between two stream events after the first token. */
  stallTimeoutMs: number;
  retryBudgetRatio: number;
  retryBudgetMax: number;
  /** Smallest deadline a client may ask for with X-Request-Timeout-Ms. */
  minRequestTimeoutMs: number;
  breaker: Partial<BreakerConfig>;
  concurrency: Partial<ConcurrencyConfig>;
}

export const DEFAULT_RELIABILITY: ReliabilityConfig = {
  maxAttempts: 3,
  backoffBaseMs: 25,
  backoffCapMs: 1000,
  totalDeadlineMs: 120_000,
  firstTokenDeadlineMs: 15_000,
  attemptTimeoutMs: 60_000,
  stallTimeoutMs: 15_000,
  retryBudgetRatio: 0.2,
  retryBudgetMax: 20,
  minRequestTimeoutMs: 1000,
  breaker: {},
  concurrency: {},
};

function toolCallsValid(args: string[]): boolean | undefined {
  if (args.length === 0) return undefined;
  return args.every((a) => {
    try {
      JSON.parse(a);
      return true;
    } catch {
      return false;
    }
  });
}

/** Admission and feedback for endpoints: breaker, concurrency limit, retry budget, routing stats. */
export class EndpointGate {
  readonly cfg: ReliabilityConfig;
  readonly breaker: Breaker;
  readonly limiter: ConcurrencyLimiter;
  readonly retryBudget: RetryBudget;
  readonly router: Router;
  readonly rng: () => number;

  constructor(
    router: Router,
    opts: {
      cfg?: Partial<ReliabilityConfig>;
      now?: () => number;
      rng?: () => number;
      peersOf?: (id: string) => string[];
    } = {},
  ) {
    this.cfg = { ...DEFAULT_RELIABILITY, ...opts.cfg };
    this.router = router;
    this.rng = opts.rng ?? Math.random;
    this.breaker = new Breaker({ cfg: this.cfg.breaker, now: opts.now, peersOf: opts.peersOf });
    this.limiter = new ConcurrencyLimiter({ cfg: this.cfg.concurrency, now: opts.now });
    this.retryBudget = new RetryBudget(this.cfg.retryBudgetRatio, this.cfg.retryBudgetMax);
    router.isBlocked = (id) => this.breaker.isBlocked(id);
    router.isProbing = (id) => this.breaker.isProbing(id);
  }

  /** Takes a breaker permit and a concurrency slot for one attempt. Every success must be paired with end(). */
  tryBegin(ep: Endpoint): { ok: true; permit: "normal" | "probe" } | { ok: false; reason: "circuit_open" | "at_capacity" } {
    const permit = this.breaker.allow(ep.id);
    if (!permit) return { ok: false, reason: "circuit_open" };
    if (!this.limiter.acquire(ep.id, ep.maxConcurrency)) {
      this.breaker.release(ep.id, permit);
      return { ok: false, reason: "at_capacity" };
    }
    this.router.stats.begin(ep.id);
    return { ok: true, permit };
  }

  end(ep: Endpoint, a: AttemptRecord, extra: { usage?: Usage; toolArgs?: string[] } = {}): void {
    this.router.stats.end(ep.id);
    if (a.status === "cancelled" || a.status === "rejected") {
      this.breaker.release(ep.id, a.permit);
      this.limiter.release(ep.id, "neutral");
      return;
    }
    const rateLimited = a.httpStatus === 429;
    const timedOut = a.status === "timeout";
    const ok = a.status === "success";
    this.breaker.record(ep.id, ok ? "success" : rateLimited ? "rate_limited" : timedOut ? "timeout" : "failure", {
      retryAfterMs: a.retryAfterMs,
      permit: a.permit,
    });
    this.limiter.release(ep.id, ok ? "success" : rateLimited || timedOut ? "overload" : "neutral");

    const u = extra.usage;
    const genMs = a.ttftMs === undefined ? undefined : a.durationMs - a.ttftMs;
    this.router.observe(ep, {
      ok,
      ttftMs: a.ttftMs,
      tokensPerSec: u && genMs !== undefined && genMs > 0 && u.outputTokens > 1 ? u.outputTokens / (genMs / 1000) : undefined,
      toolCallsValid: extra.toolArgs ? toolCallsValid(extra.toolArgs) : undefined,
      cacheHitRate: u && u.inputTokens > 0 && !u.estimated ? u.cachedInputTokens / u.inputTokens : undefined,
    });
    if (u && ok) this.router.observeMix(ep.model, u.inputTokens, u.outputTokens);
  }
}
