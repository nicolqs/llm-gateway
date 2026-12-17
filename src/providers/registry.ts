import { anthropic20230601, anthropic20261021 } from "./anthropic.ts";
import { openaiV1 } from "./openai.ts";
import type { Endpoint, ProviderAdapter } from "./types.ts";

const adapters = new Map<string, ProviderAdapter>([openaiV1, anthropic20261021, anthropic20230601].map((a) => [a.id, a]));

export function getAdapter(id: string): ProviderAdapter {
  const a = adapters.get(id);
  if (!a) throw new Error(`unknown adapter "${id}"`);
  return a;
}

export class Registry {
  private byModel = new Map<string, Endpoint[]>();

  constructor(endpoints: Endpoint[], env: Record<string, string | undefined> = {}) {
    for (const ep of endpoints) {
      getAdapter(ep.adapter);
      if (ep.apiKeyEnv && !env[ep.apiKeyEnv]) continue;
      const list = this.byModel.get(ep.model) ?? [];
      list.push(ep);
      this.byModel.set(ep.model, list);
    }
  }

  forModel(model: string): Endpoint[] {
    return this.byModel.get(model) ?? [];
  }

  models(): { model: string; endpoints: Endpoint[] }[] {
    return [...this.byModel].map(([model, endpoints]) => ({ model, endpoints }));
  }

  get(id: string): Endpoint | undefined {
    return this.all().find((e) => e.id === id);
  }

  /** Ids of the other endpoints that serve the same model. */
  peersOf = (id: string): string[] =>
    this.forModel(this.get(id)!.model)
      .map((e) => e.id)
      .filter((peer) => peer !== id);

  all(): Endpoint[] {
    return [...this.byModel.values()].flat();
  }

  add(ep: Endpoint): void {
    getAdapter(ep.adapter);
    const list = this.byModel.get(ep.model) ?? [];
    list.push(ep);
    this.byModel.set(ep.model, list);
  }

  /** Installs a new price for an endpoint. Requests already running keep the price they started with. */
  updatePricing(endpointId: string, pricing: Endpoint["pricing"]): Endpoint {
    const ep = this.get(endpointId);
    if (!ep) throw new Error(`unknown endpoint "${endpointId}"`);
    ep.pricing = { ...pricing };
    return ep;
  }
}
