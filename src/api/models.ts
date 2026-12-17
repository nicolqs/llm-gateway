import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import type { Registry } from "../providers/registry.ts";

export function modelsHandler(registry: Registry) {
  return (c: Context<AppEnv>) =>
    c.json({
      object: "list",
      data: registry.models().map(({ model, endpoints }) => ({
        id: model,
        object: "model",
        context_length: Math.max(...endpoints.map((e) => e.contextLength)),
        max_output_tokens: Math.max(...endpoints.map((e) => e.maxOutputTokens)),
        endpoints: endpoints.map((e) => ({
          id: e.id,
          provider: e.provider,
          adapter: e.adapter,
          region: e.region,
          context_length: e.contextLength,
          max_output_tokens: e.maxOutputTokens,
          zdr: e.zdr === true,
          data_collection: e.dataCollection ?? "allow",
          capabilities: {
            streaming: true,
            tools: e.capabilities.tools,
            vision: e.capabilities.vision,
            json_mode: e.capabilities.jsonMode,
            json_schema: e.capabilities.jsonSchema,
          },
          pricing: {
            version: e.pricing.version,
            unit: "micro_usd_per_1m_tokens",
            input: e.pricing.inputPerM,
            output: e.pricing.outputPerM,
            cached_input: e.pricing.cachedInputPerM,
            cache_write: e.pricing.cacheWritePerM ?? e.pricing.inputPerM,
          },
        })),
      })),
    });
}
