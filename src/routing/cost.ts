import type { Endpoint } from "../providers/types.ts";
import type { EndpointStats } from "./stats.ts";

export interface CostConfig {
  /** What one second of waiting is worth, in micro-USD. */
  latencyMicroUsdPerSec: number;
  /** Extra cost of a failed try, as a multiple of the price. */
  errorPenalty: number;
  /** Extra cost of a bad answer (malformed tool call or failed eval), as a multiple of the price. */
  qualityPenalty: number;
  minSuccessProb: number;
}

export interface TokenMix {
  inputTokens: number;
  outputTokens: number;
}

export interface CostBreakdown {
  price: number;
  latency: number;
  failure: number;
  quality: number;
  successProb: number;
  total: number;
}

export function effectivePrice(ep: Endpoint, mix: TokenMix, cacheHitRate: number): number {
  const p = ep.pricing;
  const input = mix.inputTokens * ((1 - cacheHitRate) * p.inputPerM + cacheHitRate * p.cachedInputPerM);
  return (input + mix.outputTokens * p.outputPerM) / 1e6;
}

/** Expected cost of one good answer, in micro-USD: cost of a try divided by how often a try works. */
export function routingCost(ep: Endpoint, s: EndpointStats, mix: TokenMix, cfg: CostConfig, cacheHitRate = s.cacheHitRate): CostBreakdown {
  const price = effectivePrice(ep, mix, cacheHitRate);
  const seconds = s.ttftMs / 1000 + mix.outputTokens / Math.max(s.tokensPerSec, 1);
  const latency = seconds * cfg.latencyMicroUsdPerSec;
  const failure = price * cfg.errorPenalty * (1 - s.successProb);
  const quality = price * cfg.qualityPenalty * (1 - s.toolCallValidity * (s.evalScore ?? 1));
  const successProb = Math.max(s.successProb, cfg.minSuccessProb);
  return { price, latency, failure, quality, successProb, total: (price + latency + failure + quality) / successProb };
}
