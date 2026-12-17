export interface Limits {
  rpm: number | null;
  tpm: number | null;
  /** The key's account. Its limits apply to all of its keys together. */
  accountId?: string;
  accountRpm?: number | null;
  accountTpm?: number | null;
}

export type Scope = "key" | "account";

export interface BucketState {
  scope: Scope;
  kind: "rpm" | "tpm";
  limit: number;
  remaining: number;
}

export interface Admission {
  ok: boolean;
  limit?: "rpm" | "tpm";
  /** Whose limit refused the request. */
  scope?: Scope;
  /** The limit that refused the request. */
  limitValue?: number;
  retryAfterMs?: number;
  /** True when the request can never fit (more tokens than the whole per-minute limit). */
  impossible?: boolean;
  remainingRequests?: number;
  remainingTokens?: number;
  /** Every limited bucket after an admitted request. */
  buckets?: BucketState[];
}

export interface RateLimiter {
  admit(keyId: string, limits: Limits, tokens: number): Promise<Admission>;
  /** Returns unused tokens to the TPM buckets, or takes the extra when usage exceeded the estimate. */
  adjust(keyId: string, limits: Limits, deltaTokens: number): Promise<void>;
}

interface Spec {
  scope: Scope;
  kind: "rpm" | "tpm";
  /** Bucket name, without prefix. */
  name: string;
  limit: number;
  cost: number;
}

/** The limited buckets for a request, key buckets first. */
function specs(keyId: string, l: Limits, tokens: number): Spec[] {
  const tag = l.accountId ?? keyId;
  const k = l.accountId ? `${tag}:${keyId}` : tag;
  const per = (v: number | null | undefined) => v ?? 0;
  const all: Spec[] = [
    { scope: "key", kind: "rpm", name: `${k}:rpm`, limit: per(l.rpm), cost: 1 },
    { scope: "key", kind: "tpm", name: `${k}:tpm`, limit: per(l.tpm), cost: tokens },
    { scope: "account", kind: "rpm", name: `${tag}:acct:rpm`, limit: l.accountId ? per(l.accountRpm) : 0, cost: 1 },
    { scope: "account", kind: "tpm", name: `${tag}:acct:tpm`, limit: l.accountId ? per(l.accountTpm) : 0, cost: tokens },
  ];
  return all.filter((s) => s.limit > 0);
}

function admitted(list: Spec[], rem: number[]): Admission {
  const buckets = list.map((s, i) => ({ scope: s.scope, kind: s.kind, limit: s.limit, remaining: rem[i]! }));
  const least = (kind: "rpm" | "tpm") => {
    const r = buckets.filter((b) => b.kind === kind).map((b) => b.remaining);
    return r.length ? Math.min(...r) : undefined;
  };
  return { ok: true, remainingRequests: least("rpm"), remainingTokens: least("tpm"), buckets };
}

function denied(s: Spec, retryAfterMs: number | undefined, impossible = false): Admission {
  return {
    ok: false,
    limit: s.kind,
    scope: s.scope,
    limitValue: s.limit,
    retryAfterMs,
    ...(impossible ? { impossible } : {}),
  };
}

interface Bucket {
  v: number;
  ts: number;
}

/** Token buckets in memory, refilled continuously to their per-minute limit. A request takes from all of them or none. */
export class LocalRateLimiter implements RateLimiter {
  private buckets = new Map<string, Bucket>();
  private now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  private peek(key: string, limit: number, now: number): number {
    const b = this.buckets.get(key);
    return b ? Math.min(limit, b.v + ((now - b.ts) * limit) / 60000) : limit;
  }

  async admit(keyId: string, limits: Limits, tokens: number): Promise<Admission> {
    const now = this.now();
    const list = specs(keyId, limits, tokens);
    for (const s of list) if (s.cost > s.limit) return denied(s, undefined, true);
    const v: number[] = [];
    for (const s of list) {
      const x = this.peek(s.name, s.limit, now);
      if (x < s.cost) return denied(s, Math.ceil(((s.cost - x) * 60000) / s.limit));
      v.push(x - s.cost);
    }
    for (const [i, s] of list.entries()) this.buckets.set(s.name, { v: v[i]!, ts: now });
    return admitted(
      list,
      v.map((x) => Math.floor(x)),
    );
  }

  async adjust(keyId: string, limits: Limits, deltaTokens: number): Promise<void> {
    const now = this.now();
    for (const s of specs(keyId, limits, 0)) {
      if (s.kind !== "tpm" || !this.buckets.has(s.name)) continue;
      this.buckets.set(s.name, { v: Math.max(-s.limit, Math.min(s.limit, this.peek(s.name, s.limit, now) + deltaTokens)), ts: now });
    }
  }
}

/** Standard RateLimit-* headers for the tightest request limit, or the tightest token limit when no request limit is set. */
export function rateLimitHeaders(a: Admission): Record<string, string> {
  if (!a.ok) {
    if (a.limitValue === undefined) return {};
    const reset = Math.max(1, Math.ceil((a.retryAfterMs ?? 1000) / 1000));
    return { "ratelimit-limit": String(a.limitValue), "ratelimit-remaining": "0", "ratelimit-reset": String(reset) };
  }
  const b = a.buckets ?? [];
  const pool = b.some((x) => x.kind === "rpm") ? b.filter((x) => x.kind === "rpm") : b;
  if (pool.length === 0) return {};
  const tight = pool.reduce((m, x) => (x.remaining / x.limit < m.remaining / m.limit ? x : m));
  const remaining = Math.max(0, tight.remaining);
  return {
    "ratelimit-limit": String(tight.limit),
    "ratelimit-remaining": String(remaining),
    "ratelimit-reset": String(Math.ceil(((tight.limit - remaining) * 60) / tight.limit)),
  };
}
