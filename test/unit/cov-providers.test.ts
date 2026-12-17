import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { type ChatRequest, ChatRequestSchema } from "../../src/api/schema.ts";
import { UpstreamError } from "../../src/errors.ts";
import { anthropic20230601, anthropic20261021 } from "../../src/providers/anthropic.ts";
import { callUpstream } from "../../src/providers/call.ts";
import { CONTINUE_INSTRUCTION, openaiV1 } from "../../src/providers/openai.ts";
import { getAdapter, Registry } from "../../src/providers/registry.ts";
import type { Endpoint, StreamItem } from "../../src/providers/types.ts";

const parse = (r: Record<string, unknown>) => ChatRequestSchema.parse({ model: "m", messages: [{ role: "user", content: "x" }], ...r });

function endpoint(over: Partial<Endpoint> = {}): Endpoint {
  return {
    id: "p/m",
    provider: "p",
    adapter: "openai/v1",
    baseUrl: "http://127.0.0.1:1",
    model: "m",
    upstreamModel: "up-m",
    region: "us",
    contextLength: 10_000,
    maxOutputTokens: 500,
    capabilities: { tools: true, vision: true, jsonMode: true, jsonSchema: true },
    pricing: { version: "v1", inputPerM: 1, outputPerM: 2, cachedInputPerM: 0.5 },
    ...over,
  };
}

describe("anthropic adapter", () => {
  const ep = endpoint({ provider: "anthropic", adapter: "anthropic/2026-10-21", baseUrl: "https://a/v1" });

  test("lists every unsupported sampling and format parameter", () => {
    const req = parse({
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      logprobs: true,
      logit_bias: { "1": 1 },
      response_format: { type: "json_object" },
      top_p: 0.5,
    });
    expect(anthropic20261021.unsupported(req)).toEqual([
      "frequency_penalty",
      "presence_penalty",
      "logprobs",
      "logit_bias",
      "response_format.json_object",
      "top_p",
    ]);
  });

  test("accepts text response_format and rejects temperature above 1 on the sampling version", () => {
    expect(anthropic20230601.unsupported(parse({ response_format: { type: "text" }, temperature: 1.5 }))).toEqual(["temperature>1"]);
    expect(anthropic20230601.unsupported(parse({ temperature: 0.7, top_p: 0.9 }))).toEqual([]);
  });

  test("converts image parts to base64 and url sources and merges consecutive user turns", () => {
    const req = parse({
      messages: [
        { role: "developer", content: "dev rule" },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            { type: "image_url", image_url: { url: "https://img/x.png" } },
          ],
        },
        { role: "user", content: "and this" },
      ],
    });
    const body = anthropic20230601.buildRequest(req, ep, undefined).body as Record<string, unknown>;
    expect(body.system).toBe("dev rule");
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
          { type: "image", source: { type: "url", url: "https://img/x.png" } },
          { type: "text", text: "and this" },
        ],
      },
    ]);
  });

  test("keeps assistant text, defaults empty tool arguments to {} and drops empty assistant turns", () => {
    const req = parse({
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "thinking out loud" },
        { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "" } }] },
        { role: "assistant", content: "" },
      ],
    });
    const body = anthropic20230601.buildRequest(req, ep, undefined).body as { messages: unknown[] };
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "q" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "thinking out loud" },
          { type: "tool_use", id: "t", name: "f", input: {} },
        ],
      },
    ]);
  });

  test("maps sampling, stop list, user, stream and low effort to request fields without an api key header", () => {
    const req = parse({
      stream: true,
      temperature: 0.3,
      top_p: 0.8,
      stop: ["A", "B"],
      user: "u1",
      reasoning_effort: "minimal",
      max_tokens: 42,
    });
    const built = anthropic20230601.buildRequest(req, ep, undefined);
    expect(built.headers).toEqual({ "content-type": "application/json", "anthropic-version": "2023-06-01" });
    expect(built.body).toMatchObject({
      max_tokens: 42,
      stream: true,
      temperature: 0.3,
      top_p: 0.8,
      stop_sequences: ["A", "B"],
      metadata: { user_id: "u1" },
      output_config: { effort: "low" },
    });
    expect(anthropic20230601.buildRequest(parse({ reasoning_effort: "none" }), ep, undefined).body).toMatchObject({
      output_config: { effort: "low" },
    });
    expect(anthropic20230601.buildRequest(parse({ reasoning_effort: "high" }), ep, undefined).body).toMatchObject({
      output_config: { effort: "high" },
    });
  });

  test("maps tool definitions and each tool_choice form", () => {
    const tools = [
      { type: "function", function: { name: "a", description: "does a", parameters: { type: "object" }, strict: true } },
      { type: "function", function: { name: "b" } },
    ];
    const choice = (r: Record<string, unknown>) =>
      (anthropic20261021.buildRequest(parse({ tools, ...r }), ep, "k").body as { tool_choice?: unknown }).tool_choice;
    const body = anthropic20261021.buildRequest(parse({ tools }), ep, "k").body as Record<string, unknown>;
    expect(body.tools).toEqual([
      { name: "a", description: "does a", input_schema: { type: "object" }, strict: true },
      { name: "b", input_schema: { type: "object", properties: {} } },
    ]);
    expect(body.tool_choice).toBeUndefined();
    expect(choice({ tool_choice: "none", parallel_tool_calls: false })).toEqual({ type: "none" });
    expect(choice({ tool_choice: { type: "function", function: { name: "b" } } })).toEqual({ type: "tool", name: "b" });
    expect(choice({ tool_choice: "auto" })).toEqual({ type: "auto" });
    expect(choice({ parallel_tool_calls: false })).toEqual({ type: "auto", disable_parallel_tool_use: true });
  });

  test("parses responses with refusal, max_tokens, missing stop reason and missing usage", () => {
    expect(() => anthropic20261021.parseResponse({ id: "x" })).toThrow("upstream response has no content array");
    const refusal = anthropic20261021.parseResponse({ content: [], stop_reason: "refusal", usage: { output_tokens: 3 } });
    expect(refusal).toMatchObject({ content: "", finishReason: "content_filter", nativeFinishReason: "refusal" });
    expect(refusal.usage).toEqual({ inputTokens: 0, outputTokens: 3, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
    const length = anthropic20261021.parseResponse({ content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" });
    expect(length.finishReason).toBe("length");
    const tool = anthropic20261021.parseResponse({ content: [{ type: "tool_use", id: "t", name: "f" }, { type: "server_tool" }] });
    expect(tool).toMatchObject({
      content: null,
      finishReason: "stop",
      nativeFinishReason: "end_turn",
      toolCalls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }],
    });
    expect(tool.reasoning).toBeUndefined();
    expect(tool.usage.inputTokens).toBe(0);
  });

  test("decodes stream events: usage-less start, text blocks, thinking, tool json, usage-only and finish-only deltas, unknown and error", () => {
    const d = anthropic20261021.createStreamDecoder();
    const push = (ev: Record<string, unknown>) => d.push({ data: JSON.stringify(ev) });
    expect(push({ type: "message_start", message: {} })).toEqual([]);
    expect(push({ type: "content_block_start", index: 0, content_block: { type: "text" } })).toEqual([]);
    expect(push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "" } })).toEqual([]);
    expect(push({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } })).toEqual([
      { type: "delta", reasoning: "hmm" },
    ]);
    expect(push({ type: "content_block_start", content_block: { type: "tool_use", id: "t", name: "f" } })).toEqual([
      { type: "delta", toolCalls: [{ index: 0, id: "t", name: "f", arguments: "" }] },
    ]);
    expect(push({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a"' } })).toEqual([
      { type: "delta", toolCalls: [{ index: 0, arguments: '{"a"' }] },
    ]);
    expect(push({ type: "content_block_delta", index: 7, delta: { type: "input_json_delta", partial_json: ":1}" } })).toEqual([
      { type: "delta", toolCalls: [{ index: 0, arguments: ":1}" }] },
    ]);
    expect(push({ type: "message_delta", usage: { output_tokens: 5 }, delta: {} })).toEqual([
      { type: "usage", usage: { outputTokens: 5 } },
    ]);
    expect(push({ type: "message_delta", delta: { stop_reason: "max_tokens" } })).toEqual([
      { type: "finish", finishReason: "length", nativeFinishReason: "max_tokens" },
    ]);
    expect(push({ type: "ping" })).toEqual([]);
    expect(() => push({ type: "error" })).toThrow("error: upstream stream error");
    expect(() => push({ type: "error", error: { type: "overloaded_error", message: "busy" } })).toThrow("overloaded_error: busy");
  });

  test("parses error bodies with and without an error object", () => {
    expect(anthropic20261021.parseError(500, '{"error":{"type":"api_error","message":"boom"}}')).toEqual({
      code: "api_error",
      message: "boom",
    });
    expect(anthropic20261021.parseError(503, '{"detail":"x"}')).toEqual({ code: "http_503", message: '{"detail":"x"}' });
    expect(anthropic20261021.parseError(502, "<html>bad gateway")).toEqual({ code: "http_502", message: "<html>bad gateway" });
  });
});

describe("openai adapter", () => {
  const ep = endpoint({ provider: "openai" });

  test("sends a bearer token, strips gateway-only fields and asks for stream usage", () => {
    const req = parse({ stream: true, session_id: "s", models: ["m"], provider: { sort: "price" }, stream_recovery: true });
    const built = openaiV1.buildRequest(req, ep, "sk");
    expect(built.headers).toEqual({ "content-type": "application/json", authorization: "Bearer sk" });
    expect(built.body).toEqual({
      model: "up-m",
      messages: [{ role: "user", content: "x" }],
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  test("sends either token limit as max_completion_tokens", () => {
    const body = (r: Record<string, unknown>) => openaiV1.buildRequest(parse(r), ep, undefined).body as Record<string, unknown>;
    expect(body({ max_tokens: 5 })).toMatchObject({ max_completion_tokens: 5 });
    expect(body({ max_tokens: 5 })).not.toHaveProperty("max_tokens");
    expect(body({ max_tokens: 5, max_completion_tokens: 7 })).toMatchObject({ max_completion_tokens: 7 });
  });

  test("appends the continuation and an instruction to continue", () => {
    const body = openaiV1.buildRequest(parse({}), ep, undefined, "partial").body as { messages: unknown[] };
    expect(body.messages).toEqual([
      { role: "user", content: "x" },
      { role: "assistant", content: "partial" },
      { role: "user", content: CONTINUE_INSTRUCTION },
    ]);
  });

  test("maps finish reasons, including function_call and unknown values", () => {
    const finish = (reason?: string) =>
      openaiV1.parseResponse({ choices: [{ message: { content: "x" }, ...(reason ? { finish_reason: reason } : {}) }] }).finishReason;
    expect(finish("content_filter")).toBe("content_filter");
    expect(finish("function_call")).toBe("tool_calls");
    expect(finish("weird")).toBe("stop");
    expect(finish()).toBe("stop");
  });

  test("rejects a response without choices", () => {
    expect(() => openaiV1.parseResponse({ choices: [] })).toThrow("upstream response has no choices[0].message");
    expect(() => openaiV1.parseResponse({})).toThrow("upstream response has no choices[0].message");
  });

  test("throws the stream error message, or a default one", () => {
    const d = openaiV1.createStreamDecoder();
    expect(() => d.push({ data: '{"error":{"message":"quota"}}' })).toThrow("quota");
    expect(() => d.push({ data: '{"error":{"code":"x"}}' })).toThrow("upstream stream error");
  });

  test("parses error code from code, then type, then status", () => {
    expect(openaiV1.parseError(429, '{"error":{"code":"rate_limit","message":"slow"}}')).toEqual({ code: "rate_limit", message: "slow" });
    expect(openaiV1.parseError(400, '{"error":{"type":"invalid_request_error"}}')).toEqual({
      code: "invalid_request_error",
      message: '{"error":{"type":"invalid_request_error"}}',
    });
    expect(openaiV1.parseError(500, "{}")).toEqual({ code: "http_500", message: "{}" });
    expect(openaiV1.parseError(500, "not json")).toEqual({ code: "http_500", message: "not json" });
  });
});

describe("registry", () => {
  test("rejects an unknown adapter id", () => {
    expect(() => getAdapter("nope/v0")).toThrow('unknown adapter "nope/v0"');
    expect(() => new Registry([endpoint({ adapter: "nope/v0" })], {})).toThrow('unknown adapter "nope/v0"');
  });

  test("add creates a new model group and validates the adapter", () => {
    const reg = new Registry([endpoint()], {});
    reg.add(endpoint({ id: "q/n", model: "n" }));
    reg.add(endpoint({ id: "q/m" }));
    expect(reg.models().map((m) => [m.model, m.endpoints.map((e) => e.id)])).toEqual([
      ["m", ["p/m", "q/m"]],
      ["n", ["q/n"]],
    ]);
    expect(reg.peersOf("p/m")).toEqual(["q/m"]);
    expect(() => reg.add(endpoint({ id: "z", adapter: "bad" }))).toThrow('unknown adapter "bad"');
  });

  test("updatePricing replaces the price and rejects an unknown endpoint", () => {
    const reg = new Registry([endpoint()], {});
    const price = { version: "v2", inputPerM: 3, outputPerM: 4, cachedInputPerM: 1 };
    expect(reg.updatePricing("p/m", price).pricing).toEqual(price);
    expect(() => reg.updatePricing("missing", price)).toThrow('unknown endpoint "missing"');
  });
});

describe("callUpstream", () => {
  let server: Server;
  let base: string;
  let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void = (_q, res) => res.end();

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => handler(req, res, body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  afterEach(() => vi.restoreAllMocks());

  const opts = (over: Partial<Parameters<typeof callUpstream>[2]> = {}) => ({
    signal: new AbortController().signal,
    attemptId: "att_1",
    env: {},
    ...over,
  });
  const sse = (events: unknown[]) => events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  async function collect(items: AsyncGenerator<StreamItem>) {
    const out: StreamItem[] = [];
    for await (const i of items) out.push(i);
    return out;
  }
  async function streamOf(body: string) {
    handler = (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body);
    };
    const up = await callUpstream(endpoint({ baseUrl: base }), parse({ stream: true }), opts());
    if (up.kind !== "stream") throw new Error("expected stream");
    return up.items;
  }

  test("reads the api key from process.env by default and sends the attempt id", async () => {
    let seen: IncomingMessage["headers"] = {};
    handler = (req, res) => {
      seen = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }));
    };
    vi.stubEnv("COV_PROVIDER_KEY", "secret");
    const up = await callUpstream(endpoint({ baseUrl: base, apiKeyEnv: "COV_PROVIDER_KEY" }), parse({}), {
      signal: new AbortController().signal,
      attemptId: "att_env",
    });
    vi.unstubAllEnvs();
    expect(up).toMatchObject({ kind: "json", completion: { content: "hi", upstreamId: "c1" } });
    expect(seen.authorization).toBe("Bearer secret");
    expect(seen["x-gateway-attempt-id"]).toBe("att_env");
  });

  test("turns a request the adapter cannot build into a non-retryable 400", async () => {
    const req = {
      model: "m",
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{bad" } }] },
      ],
    } as ChatRequest;
    const err = await callUpstream(endpoint({ adapter: "anthropic/2023-06-01", provider: "anthropic" }), req, opts()).catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 400, code: "invalid_request", retryable: false });
    expect(err.message).toMatch(/^request cannot be sent to anthropic: /);
  });

  test("reports an unreachable provider as retryable status 0", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const err = await callUpstream(endpoint({ baseUrl: `http://127.0.0.1:${port}` }), parse({}), opts()).catch((e) => e);
    expect(err).toMatchObject({ status: 0, code: "upstream_unreachable", retryable: true });
    expect(err.message).toMatch(/^could not reach p: /);
  });

  test("rethrows the abort error when the caller cancelled the fetch", async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await callUpstream(endpoint({ baseUrl: base }), parse({}), opts({ signal: ac.signal })).catch((e) => e);
    expect(err).not.toBeInstanceOf(UpstreamError);
    expect((err as Error).name).toBe("AbortError");
  });

  test("passes retry-after through in milliseconds and marks 422 as not retryable", async () => {
    handler = (_q, res) => {
      res.writeHead(429, { "retry-after": "3" });
      res.end('{"error":{"code":"rate_limited","message":"slow down"}}');
    };
    const limited = await callUpstream(endpoint({ baseUrl: base }), parse({}), opts()).catch((e) => e);
    expect(limited).toMatchObject({ status: 429, code: "rate_limited", message: "slow down", retryable: true, retryAfterMs: 3000 });
    handler = (_q, res) => {
      res.writeHead(422);
      res.end("bad");
    };
    const rejected = await callUpstream(endpoint({ baseUrl: base }), parse({}), opts()).catch((e) => e);
    expect(rejected).toMatchObject({ status: 422, code: "http_422", retryable: false, retryAfterMs: undefined });
  });

  test("uses an empty error body when the error body cannot be read", async () => {
    const broken = new ReadableStream({ start: (c) => c.error(new Error("socket reset")) });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(broken, { status: 503 }));
    const err = await callUpstream(endpoint(), parse({}), opts()).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "http_503", message: "" });
  });

  test("maps an unparseable json body to a 502 invalid response", async () => {
    handler = (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not json");
    };
    const err = await callUpstream(endpoint({ baseUrl: base }), parse({}), opts()).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "upstream_invalid_response" });
  });

  test("rethrows the body error unchanged when the caller aborted while the body was read", async () => {
    const ac = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      ac.abort();
      return new Response("{not json", { status: 200 });
    });
    const err = await callUpstream(endpoint(), parse({}), opts({ signal: ac.signal })).catch((e) => e);
    expect(err).toBeInstanceOf(SyntaxError);
  });

  test("rejects a streaming response with no body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const err = await callUpstream(endpoint(), parse({ stream: true }), opts()).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "upstream_invalid_response", message: "streaming response has no body" });
  });

  test("stops reading the stream at the terminator event", async () => {
    const items = await collect(
      await streamOf(sse([{ choices: [{ delta: { content: "a" } }] }, "[DONE]", { choices: [{ delta: { content: "after" } }] }])),
    );
    expect(items).toEqual([{ type: "delta", content: "a", toolCalls: undefined, logprobs: undefined }, { type: "done" }]);
  });

  test("ends a stream that reported a finish reason but sent no terminator", async () => {
    const items = await collect(await streamOf(sse([{ choices: [{ delta: { content: "a" }, finish_reason: "length" }] }])));
    expect(items.map((i) => i.type)).toEqual(["delta", "finish", "done"]);
    expect(items[1]).toEqual({ type: "finish", finishReason: "length", nativeFinishReason: "length" });
  });

  test("fails a stream that closed before any finish reason as truncated", async () => {
    const items = await streamOf(sse([{ choices: [{ delta: { content: "a" } }] }]));
    const err = await collect(items).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "upstream_stream_truncated" });
  });

  test("wraps a decoder error as an upstream stream error", async () => {
    const items = await streamOf(sse([{ error: { message: "model crashed" } }]));
    const err = await collect(items).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "upstream_stream_error", message: "model crashed" });
  });

  test("passes an UpstreamError thrown into the stream through unchanged", async () => {
    const items = await streamOf(sse([{ choices: [{ delta: { content: "a" } }] }, "[DONE]"]));
    expect((await items.next()).value).toMatchObject({ type: "delta", content: "a" });
    const injected = new UpstreamError("p/m", 504, "stall_timeout", "stalled");
    await expect(items.throw(injected)).rejects.toBe(injected);
  });
});
