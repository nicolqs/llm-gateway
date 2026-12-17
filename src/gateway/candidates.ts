import type { ChatRequest } from "../api/schema.ts";
import { GatewayError } from "../errors.ts";
import { getAdapter, type Registry } from "../providers/registry.ts";
import type { Endpoint } from "../providers/types.ts";
import { estimateInputTokens } from "./estimate.ts";

export interface Rejection {
  endpoint: string;
  reasons: string[];
}

export function requestedOutputTokens(req: ChatRequest, ep: Endpoint): number {
  return req.max_completion_tokens ?? req.max_tokens ?? ep.maxOutputTokens;
}

/** Data rules that come from the API key. They add to the request's rules and can never be loosened by it. */
export interface DataPolicy {
  zdrOnly: boolean;
  denyDataCollection: boolean;
}

export const OPEN_POLICY: DataPolicy = { zdrOnly: false, denyDataCollection: false };

/** Reasons this endpoint cannot serve the request. Empty means eligible. */
export function ineligibility(req: ChatRequest, ep: Endpoint, inputTokens: number, policy: DataPolicy = OPEN_POLICY): string[] {
  const reasons: string[] = [];
  const p = req.provider;
  if ((p?.zdr || policy.zdrOnly) && ep.zdr !== true) reasons.push("not a zero data retention endpoint");
  if ((p?.data_collection === "deny" || policy.denyDataCollection) && ep.dataCollection !== "deny")
    reasons.push("provider may store or train on data");
  if (p?.only && !p.only.includes(ep.provider)) reasons.push("provider not in provider.only");
  if (p?.ignore?.includes(ep.provider)) reasons.push("provider in provider.ignore");
  if (p?.regions && !p.regions.includes(ep.region)) reasons.push(`region ${ep.region} not in provider.regions`);
  if (p?.max_price) {
    const usdIn = ep.pricing.inputPerM / 1e6;
    const usdOut = ep.pricing.outputPerM / 1e6;
    if (p.max_price.prompt !== undefined && usdIn > p.max_price.prompt) reasons.push("input price above provider.max_price.prompt");
    if (p.max_price.completion !== undefined && usdOut > p.max_price.completion) {
      reasons.push("output price above provider.max_price.completion");
    }
  }

  for (const f of getAdapter(ep.adapter).unsupported(req)) reasons.push(`unsupported parameter: ${f}`);
  if (req.tools?.length && !ep.capabilities.tools) reasons.push("unsupported parameter: tools");
  if (req.response_format?.type === "json_object" && !ep.capabilities.jsonMode) {
    reasons.push("unsupported parameter: response_format.json_object");
  }
  if (req.response_format?.type === "json_schema" && !ep.capabilities.jsonSchema) {
    reasons.push("unsupported parameter: response_format.json_schema");
  }
  const hasImage = req.messages.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c) => c.type === "image_url"));
  if (hasImage && !ep.capabilities.vision) reasons.push("unsupported modality: image input");

  const explicitMax = req.max_completion_tokens ?? req.max_tokens;
  if (explicitMax !== undefined && explicitMax > ep.maxOutputTokens) reasons.push(`max_tokens above endpoint limit ${ep.maxOutputTokens}`);
  if (inputTokens + (explicitMax ?? 0) > ep.contextLength)
    reasons.push(`estimated ${inputTokens} input tokens exceed context length ${ep.contextLength}`);
  return [...new Set(reasons)];
}

export interface ModelCandidates {
  model: string;
  eligible: Endpoint[];
  rejected: Rejection[];
}

/**
 * Eligible endpoints for each requested model, in the order the models were given.
 * Models without an eligible endpoint are dropped. Fails when none is left.
 */
export function eligibleByModel(
  registry: Registry,
  req: ChatRequest,
  models: string[],
  policy: DataPolicy = OPEN_POLICY,
): ModelCandidates[] {
  const unknown = models.filter((m) => registry.forModel(m).length === 0);
  if (unknown.length) {
    throw new GatewayError(404, "model_not_found", `No endpoint serves model ${unknown.map((m) => `"${m}"`).join(", ")}.`, {
      param: req.model && unknown.includes(req.model) ? "model" : "models",
    });
  }
  const inputTokens = estimateInputTokens(req);
  const groups = models.map((model) => {
    const eligible: Endpoint[] = [];
    const rejected: Rejection[] = [];
    for (const ep of registry.forModel(model)) {
      const reasons = ineligibility(req, ep, inputTokens, policy);
      if (reasons.length) rejected.push({ endpoint: ep.id, reasons });
      else eligible.push(ep);
    }
    return { model, eligible, rejected };
  });
  const usable = groups.filter((g) => g.eligible.length > 0);
  if (usable.length === 0) {
    const rejected = groups.flatMap((g) => g.rejected);
    const unsupported = rejected.flatMap((r) => r.reasons).filter((r) => r.startsWith("unsupported"));
    const label = models.map((m) => `"${m}"`).join(", ");
    throw new GatewayError(
      unsupported.length ? 400 : 404,
      unsupported.length ? "unsupported_parameter" : "no_eligible_endpoint",
      unsupported.length
        ? `No endpoint for ${label} supports this request: ${[...new Set(unsupported)].join("; ")}.`
        : `No endpoint for ${label} matches the request constraints.`,
      { metadata: { rejected } },
    );
  }
  return usable;
}

/** Fixed order: provider.order first, then cheapest input price, then id. */
export function fixedOrder(endpoints: Endpoint[], req: ChatRequest): Endpoint[] {
  const order = req.provider?.order ?? [];
  const rank = (ep: Endpoint) => {
    const i = order.indexOf(ep.provider);
    return i === -1 ? order.length : i;
  };
  const sorted = [...endpoints].sort((a, b) => rank(a) - rank(b) || a.pricing.inputPerM - b.pricing.inputPerM || a.id.localeCompare(b.id));
  if (order.length && req.provider?.allow_fallbacks === false) return sorted.filter((ep) => order.includes(ep.provider));
  return sorted;
}
