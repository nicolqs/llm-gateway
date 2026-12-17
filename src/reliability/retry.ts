/** Caps retries at a share of recent first attempts, so a provider incident cannot multiply load. */
export class RetryBudget {
  private tokens = new Map<string, number>();
  private ratio: number;
  private max: number;

  constructor(ratio = 0.2, max = 20) {
    this.ratio = ratio;
    this.max = max;
  }

  onRequest(key: string): void {
    this.tokens.set(key, Math.min(this.max, (this.tokens.get(key) ?? this.max) + this.ratio));
  }

  tryRetry(key: string): boolean {
    const t = this.tokens.get(key) ?? this.max;
    if (t < 1) return false;
    this.tokens.set(key, t - 1);
    return true;
  }
}

/** Exponential backoff with full jitter: uniform in [0, min(cap, base * 2^(attempt-1))]. */
export function backoffMs(attempt: number, baseMs: number, capMs: number, rng: () => number = Math.random): number {
  return rng() * Math.min(capMs, baseMs * 2 ** (attempt - 1));
}

export class TimeoutError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Rejects with TimeoutError after ms. onTimeout runs first, to cancel the underlying work. */
export function withTimeout<T>(p: Promise<T>, ms: number, code: string, onTimeout?: () => void): Promise<T> {
  if (!Number.isFinite(ms)) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        onTimeout?.();
        reject(new TimeoutError(code, `${code} after ${Math.round(ms)}ms`));
      },
      Math.max(0, ms),
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
