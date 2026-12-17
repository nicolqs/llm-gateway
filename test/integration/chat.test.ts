import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createApiKey } from "../../src/auth.ts";
import { EXPECTED_TEXT, type Harness, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(async () => h.reset());

const ORDER = { order: ["mock-a", "mock-b", "mock-c"] };
const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } } }];

test("non-streaming completion over the OpenAI wire format", async () => {
  const res = await h.chat(
    { model: "mock/chat", messages: user("hi"), provider: ORDER },
    { headers: { "x-request-id": "my-request-0001" } },
  );
  expect(res.status).toBe(200);
  const requestId = res.headers.get("x-request-id")!;
  expect(requestId).toMatch(/^req_/);
  expect(res.headers.get("x-client-request-id")).toBe("my-request-0001");
  const body = (await res.json()) as any;
  expect(body).toMatchObject({
    id: `gen-${requestId}`,
    object: "chat.completion",
    model: "mock/chat",
    provider: "mock-a",
    choices: [{ index: 0, message: { role: "assistant", content: EXPECTED_TEXT }, finish_reason: "stop" }],
    usage: { completion_tokens: 12 },
  });
  expect(h.records).toHaveLength(1);
  expect(h.records[0]).toMatchObject({ status: "success", endpointId: "mock-a/mock-chat", accountId: h.accountId });
  expect(h.records[0]!.attempts).toHaveLength(1);
});

test("non-streaming completion over the Anthropic wire format, usage normalized", async () => {
  h.control("mock-c", { cachedFraction: 0.5 });
  const res = await h.chat({
    model: "mock/chat",
    messages: [{ role: "system", content: "s".repeat(400) }, ...user("hi")],
    max_tokens: 5,
    provider: { only: ["mock-c"] },
  });
  const body = (await res.json()) as any;
  expect(body.provider).toBe("mock-c");
  expect(body.choices[0]).toMatchObject({ finish_reason: "length", native_finish_reason: "max_tokens" });
  expect(body.choices[0].message.content).toBe("w0 w1 w2 w3 w4 ");
  const u = body.usage;
  expect(u.completion_tokens).toBe(5);
  expect(u.prompt_tokens_details.cached_tokens).toBe(Math.floor(u.prompt_tokens / 2));
  const stats = (await (await fetch(`${h.mockUrl}/_stats/mock-c`)).json()) as any;
  expect(stats.lastBody.system).toBe("s".repeat(400));
  expect(stats.lastHeaders["anthropic-version"]).toBe("2026-10-21");
});

test.each(["mock-a", "mock-c"])("streaming via %s produces well-formed SSE with usage and [DONE]", async (provider) => {
  const res = await h.chat({
    model: "mock/chat",
    messages: user("hi"),
    stream: true,
    stream_options: { include_usage: true },
    provider: { only: [provider] },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const { chunks, done, text } = await readSse(res);
  expect(done).toBe(true);
  expect(text).toBe(EXPECTED_TEXT);
  expect(chunks[0]!.choices![0]!.delta.role).toBe("assistant");
  expect(chunks.at(-2)!.choices![0]!.finish_reason).toBe("stop");
  expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { completion_tokens: 12 } });
  expect(chunks.at(-1)!.usage!.estimated).toBeUndefined();
  expect(chunks.every((c) => c.provider === provider)).toBe(true);
  expect(h.records[0]).toMatchObject({ status: "success", usage: { outputTokens: 12 } });
  expect(h.records[0]!.ttftMs).toBeGreaterThanOrEqual(0);
});

test.each(["mock-a", "mock-c"])("tool calls via %s are normalized, streaming and not", async (provider) => {
  const base = { model: "mock/chat", messages: user("[tool] please"), tools, provider: { only: [provider] } };
  const json = (await (await h.chat(base)).json()) as any;
  expect(json.choices[0].finish_reason).toBe("tool_calls");
  expect(json.choices[0].message.tool_calls).toEqual([
    { id: expect.any(String), type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } },
  ]);

  const { chunks } = await readSse(await h.chat({ ...base, stream: true, stream_options: { include_usage: true } }));
  const deltas = chunks.flatMap((c) => c.choices?.[0]?.delta.tool_calls ?? []);
  expect(deltas[0]).toMatchObject({ index: 0, id: expect.any(String), function: { name: "lookup" } });
  expect(deltas.map((d) => d.function.arguments ?? "").join("")).toBe('{"q":"x"}');
  expect(chunks.at(-2)!.choices![0]!.finish_reason).toBe("tool_calls");
});

test("unknown parameters are rejected, not dropped", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), best_of: 2 });
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error).toMatchObject({ code: "unsupported_parameter", param: "best_of" });
  expect(h.records).toHaveLength(0);
});

test("a parameter the only allowed endpoint cannot honor returns 400 and is never sent upstream", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), temperature: 0.2, seed: 7, provider: { only: ["mock-c"] } });
  expect(res.status).toBe(400);
  const { error } = (await res.json()) as any;
  expect(error.code).toBe("unsupported_parameter");
  expect(error.message).toContain("seed");
  expect(error.message).toContain("temperature");
  expect(((await (await fetch(`${h.mockUrl}/_stats/mock-c`)).json()) as any).requests).toBe(0);
});

test("common OpenAI fields are accepted; logprobs reach the client, streaming and not", async () => {
  const extra = {
    n: 1,
    logprobs: true,
    top_logprobs: 2,
    store: false,
    metadata: { team: "a" },
    service_tier: "auto",
    reasoning_effort: "low",
  };
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: { only: ["mock-a"] }, ...extra });
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  expect(body.choices[0].logprobs.content[0]).toMatchObject({ token: EXPECTED_TEXT, logprob: -0.1 });
  const { chunks } = await readSse(
    await h.chat({ model: "mock/chat", messages: user("hi"), stream: true, provider: { only: ["mock-a"] }, ...extra }),
  );
  expect(chunks.filter((c) => (c.choices?.[0] as any)?.logprobs).length).toBeGreaterThan(0);
  const plain = (await (await h.chat({ model: "mock/chat", messages: user("hi"), provider: { only: ["mock-a"] } })).json()) as any;
  expect(plain.choices[0].logprobs).toBeNull();
});

test("n above 1 is refused with a clear message", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), n: 3 });
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error.message).toContain("only n=1 is supported");
});

test("logprobs on an Anthropic-only route returns 400 and is never sent upstream", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), logprobs: true, provider: { only: ["mock-c"] } });
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error.message).toContain("logprobs");
});

test("endpoints that cannot honor a parameter are skipped when another can", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), seed: 7, provider: { order: ["mock-c", "mock-b"] } });
  expect(((await res.json()) as any).provider).toBe("mock-b");
});

test("provider_options reach only the named provider", async () => {
  await h.chat({
    model: "mock/chat",
    messages: user("hi"),
    provider: ORDER,
    provider_options: { "mock-a": { verbosity: "low" }, "mock-b": { x: 1 } },
  });
  const { lastBody } = (await (await fetch(`${h.mockUrl}/_stats/mock-a`)).json()) as any;
  expect(lastBody.verbosity).toBe("low");
  expect(lastBody.x).toBeUndefined();
  expect(lastBody.provider_options).toBeUndefined();
  expect(lastBody.model).toBe("mock-chat");
});

test("authentication and scopes", async () => {
  const body = { model: "mock/chat", messages: user("hi") };
  const none = await fetch(`${h.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify(body) });
  expect(none.status).toBe(401);
  expect(((await none.json()) as any).error.code).toBe("missing_api_key");
  expect((await h.chat(body, { key: "sk-gw-wrong" })).status).toBe(401);
  const readOnly = await createApiKey(h.db, h.accountId, { scopes: ["models:read"] });
  const denied = await h.chat(body, { key: readOnly.key });
  expect(denied.status).toBe(403);
  expect(((await denied.json()) as any).error.code).toBe("insufficient_scope");
  const models = await fetch(`${h.url}/v1/models`, { headers: { authorization: `Bearer ${readOnly.key}` } });
  expect(models.status).toBe(200);
});

test("model discovery lists endpoints with capabilities and pricing", async () => {
  const res = await fetch(`${h.url}/v1/models`, { headers: { authorization: `Bearer ${h.key}` } });
  const { data } = (await res.json()) as any;
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({ id: "mock/chat", context_length: 128000 });
  expect(data[0].endpoints.map((e: { provider: string }) => e.provider)).toEqual(["mock-a", "mock-b", "mock-c"]);
  expect(data[0].endpoints[2]).toMatchObject({
    adapter: "anthropic/2026-10-21",
    capabilities: { json_mode: false },
    pricing: { input: 600000 },
  });
});

test("unknown model returns 404", async () => {
  const res = await h.chat({ model: "nope", messages: user("hi") });
  expect(res.status).toBe(404);
  expect(((await res.json()) as any).error.code).toBe("model_not_found");
});

test("fails over to the next endpoint before any output", async () => {
  h.control("mock-a", { down: true });
  for (const stream of [false, true]) {
    const res = await h.chat({ model: "mock/chat", messages: user("hi"), stream, provider: ORDER });
    expect(res.status).toBe(200);
    if (stream) expect((await readSse(res)).chunks[0]!.provider).toBe("mock-b");
    else expect(((await res.json()) as any).provider).toBe("mock-b");
  }
  expect(h.records[0]!.attempts.map((a) => [a.provider, a.status, a.httpStatus])).toEqual([
    ["mock-a", "failed", 503],
    ["mock-b", "success", 200],
  ]);
});

test("allow_fallbacks=false stops after the first endpoint", async () => {
  h.control("mock-a", { down: true });
  const res = await h.chat({ model: "mock/chat", messages: user("hi"), provider: { order: ["mock-a"], allow_fallbacks: false } });
  expect(res.status).toBe(502);
  expect(((await res.json()) as any).error.code).toBe("all_providers_failed");
  expect(((await (await fetch(`${h.mockUrl}/_stats/mock-b`)).json()) as any).requests).toBe(0);
});

test.each([
  ["mid-stream error event", { errorAfterTokens: 3 }, "mock-a"],
  ["dropped connection", { disconnectAfterTokens: 3 }, "mock-a"],
  ["mid-stream error event", { errorAfterTokens: 3 }, "mock-c"],
] as const)("never restarts after output started: %s on %s", async (_name, profile, provider) => {
  h.control(provider, profile);
  const res = await h.chat({
    model: "mock/chat",
    messages: user("hi"),
    stream: true,
    stream_options: { include_usage: true },
    provider: { order: [provider] },
  });
  expect(res.status).toBe(200);
  const { chunks, done, text } = await readSse(res);
  expect(text).toBe("w0 w1 w2 ");
  expect(done).toBe(true);
  const errChunk = chunks.at(-2)!;
  expect(errChunk.error).toBeDefined();
  expect(errChunk.choices).toBeUndefined();
  expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: 3, estimated: true });
  for (const other of ["mock-a", "mock-b", "mock-c"].filter((p) => p !== provider)) {
    expect(((await (await fetch(`${h.mockUrl}/_stats/${other}`)).json()) as any).requests).toBe(0);
  }
  expect(h.records[0]).toMatchObject({ status: "partial", usage: { outputTokens: 3, estimated: true } });
  expect(h.records[0]!.attempts).toHaveLength(1);
});

test("a stream that fails before its first token fails over", async () => {
  h.control("mock-a", { errorAfterTokens: 0 });
  const { chunks, text } = await readSse(
    await h.chat({ model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: ORDER }),
  );
  expect(chunks[0]!.provider).toBe("mock-b");
  expect(text).toBe(EXPECTED_TEXT);
});

test("all providers rate limited returns 429 with Retry-After", async () => {
  for (const p of ["mock-a", "mock-b", "mock-c"]) h.control(p, { rateLimitRate: 1, retryAfterSec: p === "mock-b" ? 3 : 7 });
  const res = await h.chat({ model: "mock/chat", messages: user("hi") });
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("3");
  expect(((await res.json()) as any).error.code).toBe("upstream_rate_limited");
  expect(h.records[0]!.attempts).toHaveLength(3);
});

test("client disconnect cancels the upstream stream", async () => {
  h.control("mock-a", { outputTokens: 2000, tokensPerSec: 200 });
  const ac = new AbortController();
  const res = await h.chat(
    { model: "mock/chat", messages: user("hi"), stream: true, stream_options: { include_usage: true }, provider: ORDER },
    { signal: ac.signal },
  );
  const reader = res.body!.getReader();
  await reader.read();
  ac.abort();
  await expect.poll(async () => ((await (await fetch(`${h.mockUrl}/_stats/mock-a`)).json()) as any).cancelled, { timeout: 3000 }).toBe(1);
  await expect.poll(() => h.records[0]?.status, { timeout: 3000 }).toBe("client_disconnect");
  expect(((await (await fetch(`${h.mockUrl}/_stats/mock-a`)).json()) as any).active).toBe(0);
  expect(h.records[0]!.usage!.outputTokens).toBeLessThan(2000);
});
