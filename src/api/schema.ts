import { z } from "zod";

const TextPart = z.strictObject({ type: z.literal("text"), text: z.string() });
const ImagePart = z.strictObject({
  type: z.literal("image_url"),
  image_url: z.strictObject({ url: z.string(), detail: z.enum(["auto", "low", "high"]).optional() }),
});
const TextContent = z.union([z.string(), z.array(TextPart)]);

function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

const ToolCall = z.strictObject({
  id: z.string(),
  type: z.literal("function"),
  function: z.strictObject({ name: z.string(), arguments: z.string().refine((s) => s === "" || isJson(s), "must be valid JSON") }),
});

/** Fields the gateway sets itself. They size the credit hold and select the model, so provider_options may not carry them. */
export const RESERVED_PROVIDER_OPTIONS = [
  // These change the provider's price.
  "service_tier",
  "speed",
  "inference_geo",
  "web_search_options",
  "model",
  "models",
  "session_id",
  "messages",
  "system",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "tools",
  "tool_choice",
  "n",
];

const Message = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("system"), content: TextContent, name: z.string().optional() }),
  z.strictObject({ role: z.literal("developer"), content: TextContent, name: z.string().optional() }),
  z.strictObject({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(z.discriminatedUnion("type", [TextPart, ImagePart]))]),
    name: z.string().optional(),
  }),
  z
    .strictObject({
      role: z.literal("assistant"),
      content: TextContent.nullable().optional(),
      tool_calls: z.array(ToolCall).optional(),
      name: z.string().optional(),
      reasoning: z.string().nullable().optional(),
      refusal: z.string().nullable().optional(),
    })
    .transform(({ reasoning: _r, refusal: _f, ...m }) => m),
  z.strictObject({ role: z.literal("tool"), tool_call_id: z.string(), content: TextContent }),
]);

const Tool = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({
    name: z.string(),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().optional(),
  }),
});

const ProviderPrefs = z.strictObject({
  order: z.array(z.string()).optional(),
  only: z.array(z.string()).optional(),
  ignore: z.array(z.string()).optional(),
  allow_fallbacks: z.boolean().optional(),
  require_parameters: z.literal(true).optional(),
  sort: z.enum(["price", "throughput", "latency"]).optional(),
  max_price: z.strictObject({ prompt: z.number().optional(), completion: z.number().optional() }).optional(),
  regions: z.array(z.string()).optional(),
  zdr: z.boolean().optional(),
  data_collection: z.enum(["allow", "deny"]).optional(),
});

export const MAX_FALLBACK_MODELS = 5;

export const ChatRequestSchema = z
  .strictObject({
    model: z.string().min(1).optional(),
    /** Fallback models, tried in order after `model`. */
    models: z.array(z.string().min(1)).min(1).max(MAX_FALLBACK_MODELS).optional(),
    /** Groups requests of one conversation, so a model fallback stays in place for the rest of it. */
    session_id: z.string().min(1).max(256).optional(),
    messages: z.array(Message).min(1),
    stream: z.boolean().optional(),
    stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
    /** After a mid-stream provider failure, continue the answer on another endpoint. */
    stream_recovery: z.boolean().optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
    seed: z.number().int().optional(),
    /** One choice per request. More than one is refused with a clear error. */
    n: z.number().int().min(1).optional(),
    logprobs: z.boolean().optional(),
    top_logprobs: z.number().int().min(0).max(20).optional(),
    logit_bias: z.record(z.string(), z.number().min(-100).max(100)).optional(),
    reasoning_effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    store: z.boolean().optional(),
    metadata: z.record(z.string().max(64), z.string().max(512)).optional(),
    service_tier: z.enum(["auto", "default"]).optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
    tools: z.array(Tool).optional(),
    tool_choice: z
      .union([
        z.enum(["auto", "none", "required"]),
        z.strictObject({ type: z.literal("function"), function: z.strictObject({ name: z.string() }) }),
      ])
      .optional(),
    parallel_tool_calls: z.boolean().optional(),
    response_format: z
      .discriminatedUnion("type", [
        z.strictObject({ type: z.literal("text") }),
        z.strictObject({ type: z.literal("json_object") }),
        z.strictObject({
          type: z.literal("json_schema"),
          json_schema: z.strictObject({
            name: z.string(),
            description: z.string().optional(),
            schema: z.record(z.string(), z.unknown()).optional(),
            strict: z.boolean().optional(),
          }),
        }),
      ])
      .optional(),
    user: z.string().optional(),
    provider: ProviderPrefs.optional(),
    provider_options: z
      .record(
        z.string(),
        z
          .record(z.string(), z.unknown())
          .refine((o) => !Object.keys(o).some((k) => RESERVED_PROVIDER_OPTIONS.includes(k)), {
            message: `must not set ${RESERVED_PROVIDER_OPTIONS.join(", ")}`,
          })
          .refine((o) => (o.cache_control as { ttl?: unknown } | undefined)?.ttl !== "1h", {
            message: "cache_control.ttl 1h is not supported",
          }),
      )
      .optional(),
  })
  .refine((r) => (r.n ?? 1) === 1, { message: "only n=1 is supported; send separate requests for more choices", path: ["n"] })
  .refine((r) => r.top_logprobs === undefined || r.logprobs === true, {
    message: "top_logprobs requires logprobs: true",
    path: ["top_logprobs"],
  })
  .refine((r) => r.model !== undefined || r.models !== undefined, { message: "set model or models", path: ["model"] })
  .refine((r) => new Set([...(r.model ? [r.model] : []), ...(r.models ?? [])]).size <= MAX_FALLBACK_MODELS, {
    message: `at most ${MAX_FALLBACK_MODELS} models in total`,
    path: ["models"],
  });

export type ChatRequest = z.infer<typeof ChatRequestSchema>;

/** The models to try, in order: `model` first, then `models`, without repeats. */
export function requestedModels(req: ChatRequest): string[] {
  return [...new Set([...(req.model ? [req.model] : []), ...(req.models ?? [])])];
}
export type ChatMessage = ChatRequest["messages"][number];
export type ToolCallT = z.infer<typeof ToolCall>;

export function textOf(content: string | { type: "text"; text: string }[] | null | undefined): string {
  if (content == null) return "";
  return typeof content === "string" ? content : content.map((p) => p.text).join("");
}
