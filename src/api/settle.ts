import type { SettleResult } from "../billing/ledger.ts";
import type { AttemptRecord } from "../gateway/execute.ts";
import { countInputTokens, countTokens } from "../gateway/tokenizer.ts";
import type { Completion, Endpoint, Pricing, Usage } from "../providers/types.ts";
import { type Admission, type AdmissionDeps, freeSlot, releaseHolds } from "./admission.ts";
import type { ChatRequest } from "./schema.ts";

export type Outcome = "success" | "partial" | "client_disconnect";
export type Settled = SettleResult | "deferred";

export const chargeOf = (r: Settled): number | undefined => (typeof r === "object" && r.status === "settled" ? r.chargeMicro : undefined);
export const costOf = (r: Settled): number | undefined =>
  typeof r === "object" && r.status === "settled" ? r.providerCostMicro : undefined;

export function billedAttempts(attempts: AttemptRecord[], pricingAt: Map<string, Pricing>) {
  return attempts.map((record) => ({ record, pricingVersion: pricingAt.get(record.endpointId)?.version ?? "unknown" }));
}

export function toOpenAIUsage(u: Usage, costMicro?: number) {
  return {
    prompt_tokens: u.inputTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.inputTokens + u.outputTokens,
    prompt_tokens_details: { cached_tokens: u.cachedInputTokens, cache_write_tokens: u.cacheWriteTokens },
    completion_tokens_details: { reasoning_tokens: u.reasoningTokens },
    ...(u.estimated ? { estimated: true } : {}),
    ...(u.recovered ? { recovered: true } : {}),
    ...(costMicro !== undefined ? { cost_micro_usd: costMicro } : {}),
  };
}

export function countUsage(endpoint: Endpoint, req: ChatRequest, outputText: string): { input: number; output: number } {
  return { input: countInputTokens(endpoint, req), output: countTokens(endpoint, outputText) };
}

/** The provider reported no usage. Bill an estimate instead of nothing. */
export function fillMissingUsage(endpoint: Endpoint, req: ChatRequest, completion: Completion): void {
  if (completion.usage.inputTokens !== 0 || completion.usage.outputTokens !== 0) return;
  const text =
    (completion.content ?? "") +
    (completion.reasoning ?? "") +
    completion.toolCalls.map((t) => t.function.name + t.function.arguments).join("");
  const counted = countUsage(endpoint, req, text);
  completion.usage = { ...completion.usage, inputTokens: counted.input, outputTokens: counted.output, estimated: true };
}

/** Money, limits and slot effects of a request that produced output. Runs exactly once per request. */
export async function settle(
  ad: AdmissionDeps,
  adm: Admission,
  r: {
    requestId: string;
    endpoint: Endpoint;
    pricing: Pricing;
    attempts: ReturnType<typeof billedAttempts>;
    servedAttemptId?: string;
    prior?: { attemptId: string; pricing: Pricing; usage: Usage };
  },
  outcome: Outcome,
  usage: Usage,
  errorCode?: string,
): Promise<Settled> {
  try {
    return await ad.ledger.settleOrQueue({
      requestId: r.requestId,
      outcome,
      endpoint: r.endpoint,
      pricing: r.pricing,
      usage,
      attempts: r.attempts,
      errorCode,
      servedAttemptId: r.servedAttemptId,
      prior: r.prior,
    });
  } finally {
    const used = usage.inputTokens + usage.outputTokens + (r.prior ? r.prior.usage.inputTokens + r.prior.usage.outputTokens : 0);
    void ad.limiter.adjust(adm.keyId, adm.limits, adm.tpmHeld - used).catch(() => ad.swallowed?.("tpm_adjust"));
    freeSlot(ad, adm);
  }
}

/** Releases everything held by a request that failed before any output. */
export async function failBeforeOutput(
  ad: AdmissionDeps,
  adm: Admission,
  requestId: string,
  attempts: ReturnType<typeof billedAttempts>,
  code: string,
): Promise<void> {
  // Each step is best effort and independent: the hold expires and a stale idempotency key is detected on its next use.
  try {
    if (adm.reserved) await ad.ledger.failOrQueue(requestId, attempts, code);
  } catch {
    ad.swallowed?.("fail_before_output");
  }
  try {
    await releaseHolds(ad, adm);
  } catch {
    ad.swallowed?.("release_holds");
  }
  freeSlot(ad, adm);
}
