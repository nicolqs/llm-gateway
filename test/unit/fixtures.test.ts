import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { anthropic20261021 } from "../../src/providers/anthropic.ts";
import { openaiV1 } from "../../src/providers/openai.ts";
import type { ProviderAdapter, StreamItem } from "../../src/providers/types.ts";
import { parseSse } from "../../src/streaming/sse.ts";

async function decode(adapter: ProviderAdapter, file: string): Promise<StreamItem[]> {
  const bytes = new TextEncoder().encode(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), "utf8"));
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 37) c.enqueue(bytes.slice(i, i + 37));
      c.close();
    },
  });
  const dec = adapter.createStreamDecoder();
  const items: StreamItem[] = [];
  for await (const ev of parseSse(body)) items.push(...dec.push(ev));
  return items;
}

const text = (items: StreamItem[]) => items.map((i) => (i.type === "delta" ? (i.content ?? "") : "")).join("");
const args = (items: StreamItem[]) =>
  items
    .flatMap((i) => (i.type === "delta" ? (i.toolCalls ?? []) : []))
    .map((t) => t.arguments ?? "")
    .join("");
const usage = (items: StreamItem[]) => Object.assign({}, ...items.flatMap((i) => (i.type === "usage" ? [i.usage] : [])));

test("Anthropic docs text stream: text, ping ignored, end_turn maps to stop, usage from start and delta", async () => {
  const items = await decode(anthropic20261021, "anthropic-text.sse");
  expect(text(items)).toBe("Hello!");
  expect(items.find((i) => i.type === "finish")).toMatchObject({ finishReason: "stop", nativeFinishReason: "end_turn" });
  expect(usage(items)).toMatchObject({ inputTokens: 25, outputTokens: 15 });
});

test("Anthropic docs tool stream: text then one tool call with its JSON arguments, tool_use maps to tool_calls", async () => {
  const items = await decode(anthropic20261021, "anthropic-tool.sse");
  expect(text(items)).toBe("Okay, let's check the weather for San Francisco, CA:");
  const calls = items.flatMap((i) => (i.type === "delta" ? (i.toolCalls ?? []) : []));
  expect(calls[0]).toMatchObject({ index: 0, id: "toolu_01T1x1fJ34qAmk2tNTrN7Up6", name: "get_weather" });
  expect(JSON.parse(args(items))).toEqual({ location: "San Francisco, CA" });
  expect(items.find((i) => i.type === "finish")).toMatchObject({ finishReason: "tool_calls" });
  expect(usage(items)).toMatchObject({ inputTokens: 472, outputTokens: 89 });
});

test("OpenAI schema tool stream: arguments joined, usage chunk with cached tokens, [DONE]", async () => {
  const items = await decode(openaiV1, "openai-tool.sse");
  expect(JSON.parse(args(items))).toEqual({ location: "San Francisco, CA" });
  expect(items.find((i) => i.type === "finish")).toMatchObject({ finishReason: "tool_calls" });
  expect(usage(items)).toMatchObject({ inputTokens: 80, outputTokens: 20, cachedInputTokens: 64 });
  expect(items.at(-1)).toEqual({ type: "done" });
});
