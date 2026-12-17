import type { Pricing, Usage } from "../providers/types.ts";

/** Provider cost in micro-USD, rounded up. */
export function providerCost(
  pricing: Pricing,
  u: Pick<Usage, "inputTokens" | "outputTokens" | "cachedInputTokens"> & { cacheWriteTokens?: number },
): number {
  const cached = Math.min(u.cachedInputTokens, u.inputTokens);
  const written = Math.min(u.cacheWriteTokens ?? 0, u.inputTokens - cached);
  const uncached = u.inputTokens - cached - written;
  const input = uncached * pricing.inputPerM + written * (pricing.cacheWritePerM ?? pricing.inputPerM) + cached * pricing.cachedInputPerM;
  return Math.ceil((input + u.outputTokens * pricing.outputPerM) / 1e6);
}

export function customerCharge(costMicro: number, markupBps: number): number {
  return Math.ceil((costMicro * (10_000 + markupBps)) / 10_000);
}
