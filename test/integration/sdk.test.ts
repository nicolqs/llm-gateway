import OpenAI from "openai";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { EXPECTED_TEXT, type Harness, startHarness } from "../helpers.ts";

let h: Harness;
let client: OpenAI;
beforeAll(async () => {
  h = await startHarness();
  client = new OpenAI({ baseURL: `${h.url}/v1`, apiKey: h.key, maxRetries: 0 });
});
afterAll(() => h.close());
beforeEach(() => h.reset());

const messages = [{ role: "user" as const, content: "hi" }];

test("the official OpenAI SDK reads a completion, with logprobs and the common optional fields", async () => {
  const r = await client.chat.completions.create({
    model: "mock/chat",
    messages,
    n: 1,
    logprobs: true,
    top_logprobs: 1,
    store: false,
    metadata: { team: "sdk" },
    service_tier: "auto",
  });
  expect(r.object).toBe("chat.completion");
  expect(r.choices[0]!.message.content).toBe(EXPECTED_TEXT);
  expect(r.choices[0]!.finish_reason).toBe("stop");
  expect(r.usage?.completion_tokens).toBe(12);
});

test("the SDK streams text, ends cleanly, and gets usage only when it asks", async () => {
  let text = "";
  const chunks: OpenAI.Chat.Completions.ChatCompletionChunk[] = [];
  for await (const c of await client.chat.completions.create({ model: "mock/chat", messages, stream: true })) {
    chunks.push(c);
    text += c.choices[0]?.delta.content ?? "";
  }
  expect(text).toBe(EXPECTED_TEXT);
  expect(chunks.some((c) => c.usage)).toBe(false);

  const withUsage = await client.chat.completions.create({
    model: "mock/chat",
    messages,
    stream: true,
    stream_options: { include_usage: true },
  });
  let last: OpenAI.Chat.Completions.ChatCompletionChunk | undefined;
  for await (const c of withUsage) last = c;
  expect(last?.choices).toEqual([]);
  expect(last?.usage?.completion_tokens).toBe(12);
});

test("a mid-stream failure reaches the SDK as an APIError, not as a fake choice", async () => {
  h.control("mock-a", { errorAfterTokens: 3 });
  const stream = await client.chat.completions.create({
    model: "mock/chat",
    messages,
    stream: true,
    provider: { only: ["mock-a"] },
  } as never);
  let text = "";
  const read = async () => {
    for await (const c of stream as unknown as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>)
      text += c.choices[0]?.delta.content ?? "";
  };
  await expect(read()).rejects.toBeInstanceOf(OpenAI.APIError);
  expect(text.length).toBeGreaterThan(0);
});

test("gateway errors map to the SDK's typed errors", async () => {
  await expect(client.chat.completions.create({ model: "no/such-model", messages })).rejects.toMatchObject({ status: 404 });
  await expect(client.chat.completions.create({ model: "mock/chat", messages, n: 2 })).rejects.toBeInstanceOf(OpenAI.BadRequestError);
  const bad = new OpenAI({ baseURL: `${h.url}/v1`, apiKey: "sk-wrong", maxRetries: 0 });
  await expect(bad.chat.completions.create({ model: "mock/chat", messages })).rejects.toBeInstanceOf(OpenAI.AuthenticationError);
});
