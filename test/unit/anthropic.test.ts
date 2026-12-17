import { expect, test } from "vitest";
import { ChatRequestSchema } from "../../src/api/schema.ts";
import { anthropic20230601, anthropic20261021 } from "../../src/providers/anthropic.ts";
import type { Endpoint } from "../../src/providers/types.ts";

const ep = { provider: "anthropic", baseUrl: "https://x/v1", upstreamModel: "claude-x", maxOutputTokens: 1000 } as Endpoint;

test("maps system, tool calls and tool results to Messages format", () => {
  const req = ChatRequestSchema.parse({
    model: "m",
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "t1", type: "function", function: { name: "w", arguments: '{"c":"Paris"}' } },
          { id: "t2", type: "function", function: { name: "w", arguments: '{"c":"Rome"}' } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "sunny" },
      { role: "tool", tool_call_id: "t2", content: "rain" },
    ],
    tools: [{ type: "function", function: { name: "w", parameters: { type: "object" } } }],
    tool_choice: "required",
    parallel_tool_calls: false,
    stop: "END",
    provider_options: { anthropic: { output_config: { effort: "low" } } },
  });
  const built = anthropic20261021.buildRequest(req, ep, "k");
  expect(built.url).toBe("https://x/v1/messages");
  expect(built.headers).toMatchObject({ "anthropic-version": "2026-10-21", "x-api-key": "k" });
  expect(built.body).toEqual({
    model: "claude-x",
    max_tokens: 1000,
    system: "be brief",
    stop_sequences: ["END"],
    messages: [
      { role: "user", content: [{ type: "text", text: "weather?" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "w", input: { c: "Paris" } },
          { type: "tool_use", id: "t2", name: "w", input: { c: "Rome" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "sunny" },
          { type: "tool_result", tool_use_id: "t2", content: "rain" },
        ],
      },
    ],
    tools: [{ name: "w", input_schema: { type: "object" } }],
    tool_choice: { type: "any", disable_parallel_tool_use: true },
    output_config: { effort: "low" },
  });
});

test("declares unsupported parameters per API version", () => {
  const req = ChatRequestSchema.parse({ model: "m", messages: [{ role: "user", content: "x" }], temperature: 0.5, seed: 1 });
  expect(anthropic20261021.unsupported(req)).toEqual(["seed", "temperature"]);
  expect(anthropic20230601.unsupported(req)).toEqual(["seed"]);
});

test("normalizes usage with cache tokens and stop reasons", () => {
  const c = anthropic20261021.parseResponse({
    id: "msg_1",
    content: [
      { type: "thinking", thinking: "hm" },
      { type: "text", text: "hi" },
      { type: "tool_use", id: "t", name: "f", input: { a: 1 } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 7 },
  });
  expect(c).toMatchObject({
    content: "hi",
    reasoning: "hm",
    finishReason: "tool_calls",
    nativeFinishReason: "tool_use",
    toolCalls: [{ id: "t", type: "function", function: { name: "f", arguments: '{"a":1}' } }],
    usage: { inputTokens: 45, cachedInputTokens: 30, cacheWriteTokens: 5, outputTokens: 7 },
  });
});

test("stream decoder assigns tool call indexes and throws on error events", () => {
  const d = anthropic20261021.createStreamDecoder();
  const push = (o: unknown) => d.push({ data: JSON.stringify(o) });
  expect(push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })).toEqual([]);
  expect(push({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "a", name: "f" } })).toEqual([
    { type: "delta", toolCalls: [{ index: 0, id: "a", name: "f", arguments: "" }] },
  ]);
  expect(push({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "b", name: "g" } })[0]).toMatchObject({
    toolCalls: [{ index: 1 }],
  });
  expect(push({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{" } })).toEqual([
    { type: "delta", toolCalls: [{ index: 1, arguments: "{" }] },
  ]);
  expect(push({ type: "ping" })).toEqual([]);
  expect(() => push({ type: "error", error: { type: "overloaded_error", message: "busy" } })).toThrow("overloaded_error: busy");
});

test("OpenAI-only fields: logprobs and logit_bias are unsupported, reasoning_effort maps to output_config.effort, the rest is dropped", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] };
  const req = ChatRequestSchema.parse({ ...base, logprobs: true, top_logprobs: 2, logit_bias: { "1": 5 } });
  expect(anthropic20230601.unsupported(req)).toEqual(["logprobs", "logit_bias"]);
  for (const [given, sent] of [["none", "low"] as const, ["minimal", "low"], ["high", "high"], ["max", "max"]]) {
    const r = ChatRequestSchema.parse({
      ...base,
      reasoning_effort: given,
      store: true,
      metadata: { a: "b" },
      service_tier: "default",
      n: 1,
    });
    const body = anthropic20261021.buildRequest(r, ep, "k").body as Record<string, unknown>;
    expect(body.output_config).toEqual({ effort: sent });
    for (const k of ["store", "metadata", "service_tier", "n", "reasoning_effort"]) expect(body[k]).toBeUndefined();
  }
});

test("n above 1, and top_logprobs without logprobs, are refused by the schema", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] };
  expect(ChatRequestSchema.safeParse({ ...base, n: 2 }).error?.issues[0]).toMatchObject({ path: ["n"] });
  expect(ChatRequestSchema.safeParse({ ...base, top_logprobs: 3 }).error?.issues[0]).toMatchObject({ path: ["top_logprobs"] });
  expect(ChatRequestSchema.safeParse({ ...base, n: 1, logprobs: true, top_logprobs: 3 }).success).toBe(true);
});
