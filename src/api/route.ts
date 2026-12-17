import { createHash } from "node:crypto";
import { fixedOrder, type ModelCandidates } from "../gateway/candidates.ts";
import type { Endpoint } from "../providers/types.ts";
import type { Router, RoutingDecision } from "../routing/router.ts";
import type { ChatRequest } from "./schema.ts";

export function affinityKey(accountId: string, model: string, req: ChatRequest): string {
  const firstUser = req.messages.findIndex((m) => m.role === "user");
  const prefix = req.messages.slice(0, firstUser === -1 ? 1 : firstUser + 1);
  return createHash("sha1")
    .update(`${accountId}\n${model}\n${JSON.stringify(prefix)}`)
    .digest("base64url");
}

/** Remembers which model served a session after a fallback, so later turns start there. */
export class StickyModels {
  private pins = new Map<string, { model: string; exp: number }>();
  private ttlMs: number;
  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
  }
  get(key: string): string | undefined {
    const p = this.pins.get(key);
    if (!p) return undefined;
    if (p.exp <= Date.now()) {
      this.pins.delete(key);
      return undefined;
    }
    return p.model;
  }
  set(key: string, model: string): void {
    if (this.pins.size >= 100_000) this.pins.clear();
    this.pins.set(key, { model, exp: Date.now() + this.ttlMs });
  }
}

/** Moves the session's pinned model first, when it is one of the asked models. */
export function orderModels(sticky: StickyModels, stickyKey: string | undefined, asked: string[]): string[] {
  const pinned = stickyKey && asked.length > 1 ? sticky.get(stickyKey) : undefined;
  return pinned && asked.includes(pinned) ? [pinned, ...asked.filter((m) => m !== pinned)] : asked;
}

/** Each model's endpoints are ranked on their own; a model's endpoints are all tried before the next model. */
export function rankCandidates(
  router: Router,
  groups: ModelCandidates[],
  req: ChatRequest,
  accountId: string,
): { candidates: Endpoint[]; routing: RoutingDecision | undefined } {
  const candidates: Endpoint[] = [];
  let routing: RoutingDecision | undefined;
  for (const g of groups) {
    let part: Endpoint[];
    let decision: RoutingDecision;
    if (req.provider?.order?.length) {
      part = fixedOrder(g.eligible, req);
      decision = { strategy: "order", candidates: [], order: part.map((e) => e.id), affinity: "none" };
    } else {
      decision = req.provider?.sort
        ? router.sorted(g.eligible, req.provider.sort)
        : router.route(g.eligible, { affinityKey: affinityKey(accountId, g.model, req) });
      part = decision.order.map((id) => g.eligible.find((e) => e.id === id)!);
      if (req.provider?.allow_fallbacks === false) part = part.slice(0, 1);
    }
    candidates.push(...part);
    routing = routing
      ? { ...routing, candidates: [...routing.candidates, ...decision.candidates], order: [...routing.order, ...decision.order] }
      : decision;
  }
  return { candidates, routing };
}
