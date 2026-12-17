import { Idempotency } from "../billing/idempotency.ts";
import type { Ledger } from "../billing/ledger.ts";
import { GatewayError } from "../errors.ts";
import { requestedOutputTokens } from "../gateway/candidates.ts";
import { estimateInputTokens } from "../gateway/estimate.ts";
import { type Limits, type RateLimiter, rateLimitHeaders } from "../limits/ratelimit.ts";
import type { Endpoint } from "../providers/types.ts";
import type { ConcurrencyLimiter } from "../reliability/concurrency.ts";
import type { ChatRequest } from "./schema.ts";

export interface AdmissionDeps {
  ledger: Ledger;
  idempotency: Idempotency;
  limiter: RateLimiter;
  /** Requests running per account id. */
  running: Map<string, number>;
  maxPerAccount: number;
  defaultTpmOut: number;
  /** Load at which low priority requests are shed. */
  shedAt: number;
  /** Counts an error caught on purpose so the request can finish. */
  swallowed?: (site: string) => void;
}

/** What one request holds. Each flag is set once its hold is taken, so cleanup releases only what was taken. */
export interface Admission {
  accountId: string;
  keyId: string;
  limits: Limits;
  idemKey: string | undefined;
  requestId: string;
  idemStarted: boolean;
  tpmHeld: number;
  reserved: boolean;
  slotTaken: boolean;
  /** False for zero data retention requests: the idempotency record keeps no response body. */
  keepBody: boolean;
}

export function newAdmission(
  accountId: string,
  keyId: string,
  limits: Limits,
  idemKey: string | undefined,
  requestId: string,
  keepBody = true,
): Admission {
  return { accountId, keyId, limits, idemKey, requestId, idemStarted: false, tpmHeld: 0, reserved: false, slotTaken: false, keepBody };
}

export function checkIdempotencyKey(idemKey: string | undefined): void {
  if (idemKey !== undefined && (idemKey.length === 0 || idemKey.length > 255)) {
    throw new GatewayError(400, "invalid_idempotency_key", "Idempotency-Key must be 1 to 255 characters.");
  }
}

const ledgerUnavailable = () =>
  new GatewayError(503, "ledger_unavailable", "The ledger is unavailable. No request was sent.", {
    type: "api_error",
    retryAfterSec: 1,
  });

/** Returns the stored response when this key already completed, else marks the key as started. */
export async function beginIdempotency(ad: AdmissionDeps, adm: Admission, body: unknown, requestId: string): Promise<Response | undefined> {
  if (adm.idemKey === undefined) return undefined;
  let start: Awaited<ReturnType<Idempotency["begin"]>>;
  try {
    start = await ad.idempotency.begin(adm.accountId, adm.idemKey, Idempotency.hash(body), requestId);
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    throw ledgerUnavailable();
  }
  if (start.kind === "replay") {
    return new Response(start.body, {
      status: start.status,
      headers: {
        "content-type": "application/json",
        "idempotent-replayed": "true",
        "x-request-id": requestId,
        "x-original-request-id": start.requestId,
      },
    });
  }
  adm.idemStarted = true;
  return undefined;
}

export async function completeIdempotency(ad: AdmissionDeps, adm: Admission, payload: string | null): Promise<void> {
  if (!adm.idemStarted) return;
  try {
    await ad.idempotency.complete(adm.accountId, adm.idemKey!, adm.requestId, 200, adm.keepBody ? payload : null);
  } catch {
    // The request is settled. A retry with this key finds the settled request and is refused, not run again.
  }
}

export function takeSlot(ad: AdmissionDeps, adm: Admission): void {
  if ((ad.running.get(adm.accountId) ?? 0) >= ad.maxPerAccount) {
    throw new GatewayError(429, "account_concurrency_exceeded", `This account already has ${ad.maxPerAccount} requests running.`, {
      retryAfterSec: 1,
    });
  }
  ad.running.set(adm.accountId, (ad.running.get(adm.accountId) ?? 0) + 1);
  adm.slotTaken = true;
}

export function freeSlot(ad: AdmissionDeps, adm: Admission): void {
  if (!adm.slotTaken) return;
  adm.slotTaken = false;
  const n = (ad.running.get(adm.accountId) ?? 1) - 1;
  if (n <= 0) ad.running.delete(adm.accountId);
  else ad.running.set(adm.accountId, n);
}

/**
 * Load is the higher of the account's running share of its concurrency cap and the eligible endpoints' inflight share of
 * their concurrency limits. At shedAt or above, low priority requests are refused.
 */
export function shedLowPriority(
  ad: AdmissionDeps,
  adm: Admission,
  priority: "high" | "low",
  eligible: Endpoint[],
  limiter: ConcurrencyLimiter,
): void {
  if (priority !== "low") return;
  const account = (ad.running.get(adm.accountId) ?? 0) / ad.maxPerAccount;
  let inflight = 0;
  let limit = 0;
  for (const e of eligible) {
    inflight += limiter.inflight(e.id);
    limit += Math.min(limiter.limit(e.id), e.maxConcurrency ?? Infinity);
  }
  if (Math.max(account, limit > 0 ? inflight / limit : 0) < ad.shedAt) return;
  throw new GatewayError(429, "shed_low_priority", "The gateway is near capacity and is refusing low priority requests. Retry later.", {
    retryAfterSec: 1,
  });
}

/** Admits the request against RPM and TPM, fills rate headers, and returns the estimated input tokens. */
export async function admitRate(ad: AdmissionDeps, adm: Admission, req: ChatRequest, rateHeaders: Record<string, string>): Promise<number> {
  const estInput = estimateInputTokens(req);
  const tpmTokens = estInput + (req.max_completion_tokens ?? req.max_tokens ?? ad.defaultTpmOut);
  const res = await ad.limiter.admit(adm.keyId, adm.limits, tpmTokens);
  const whose = res.scope === "account" ? "account" : "key";
  if (!res.ok) {
    if (res.impossible) {
      throw new GatewayError(
        400,
        "request_exceeds_tpm_limit",
        `This request needs about ${tpmTokens} tokens, more than the ${whose}'s limit of ${res.limitValue} per minute.`,
      );
    }
    const what = res.limit === "rpm" ? "requests" : "tokens";
    throw new GatewayError(
      429,
      "rate_limit_exceeded",
      `Rate limit reached for ${what} per minute on this ${whose === "key" ? "API key" : "account"}.`,
      {
        retryAfterSec: Math.max(1, Math.ceil((res.retryAfterMs ?? 1000) / 1000)),
        metadata: { limit: res.limit, limit_scope: whose },
        headers: rateLimitHeaders(res),
      },
    );
  }
  adm.tpmHeld = tpmTokens;
  Object.assign(rateHeaders, rateLimitHeaders(res));
  if (res.remainingRequests !== undefined) rateHeaders["x-ratelimit-remaining-requests"] = String(res.remainingRequests);
  if (res.remainingTokens !== undefined) rateHeaders["x-ratelimit-remaining-tokens"] = String(res.remainingTokens);
  return estInput;
}

export async function reserveCredit(
  ad: AdmissionDeps,
  adm: Admission,
  r: { requestId: string; clientRequestId?: string; model: string; req: ChatRequest; estInput: number; eligible: Endpoint[] },
): Promise<void> {
  const candidatesForEstimate = r.eligible.map((e) => ({ pricing: e.pricing, maxOutputTokens: requestedOutputTokens(r.req, e) }));
  const amountMicro = ad.ledger.estimate(r.estInput, candidatesForEstimate);
  try {
    await ad.ledger.reserve({
      requestId: r.requestId,
      clientRequestId: r.clientRequestId,
      accountId: adm.accountId,
      apiKeyId: adm.keyId,
      model: r.model,
      stream: Boolean(r.req.stream),
      estInputTokens: r.estInput,
      estOutputTokens: Math.max(...candidatesForEstimate.map((x) => x.maxOutputTokens)),
      amountMicro,
    });
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    throw ledgerUnavailable();
  }
  adm.reserved = true;
}

/** Returns held TPM and abandons the idempotency key. Throws if abandoning fails. */
export async function releaseHolds(ad: AdmissionDeps, adm: Admission): Promise<void> {
  if (adm.tpmHeld) await ad.limiter.adjust(adm.keyId, adm.limits, adm.tpmHeld).catch(() => ad.swallowed?.("tpm_release"));
  if (adm.idemStarted) await ad.idempotency.abandon(adm.accountId, adm.idemKey!, adm.requestId);
}
