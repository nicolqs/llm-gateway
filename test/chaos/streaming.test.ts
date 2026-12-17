import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { CONTINUE_INSTRUCTION } from "../../src/providers/openai.ts";
import { type Harness, readSse, startHarness, user } from "../helpers.ts";

const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i} `).join("");
const AB = { order: ["mock-a", "mock-b"], only: ["mock-a", "mock-b"] };

describe("provider continuation", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(() => h.close());
  beforeEach(() => {
    h.reset();
    h.control("mock-a", { wordPrefix: "a" });
    h.control("mock-b", { wordPrefix: "b" });
  });
  const ask = (extra: Record<string, unknown>) =>
    h.chat({ model: "mock/chat", messages: user("hi"), provider: AB, stream: true, stream_options: { include_usage: true }, ...extra });

  test("a mid-stream drop continues on another endpoint in the same stream, both attempts billed", async () => {
    h.control("mock-a", { disconnectAfterTokens: 3 });
    const { chunks, text, done, ids, raw } = await readSse(await ask({ stream_recovery: true }));
    expect(text).toBe(`${words("a", 3)}${words("b", 12)}`);
    expect(done).toBe(true);
    expect(raw.match(/\[DONE\]/g)).toHaveLength(1);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => i + 1));
    expect(new Set(chunks.map((c) => (c as { id?: string }).id)).size).toBe(1);
    expect(chunks.some((c) => c.error)).toBe(false);
    expect(chunks.filter((c) => c.choices?.[0]?.delta.role)).toHaveLength(1);
    expect(chunks[0]!.provider).toBe("mock-a");
    expect(chunks.at(-2)!.provider).toBe("mock-b");
    expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: 15, recovered: true, estimated: true });

    const sent = (h.stats("mock-b").lastBody as { messages: unknown[] }).messages;
    expect(sent.slice(-2)).toEqual([
      { role: "assistant", content: words("a", 3) },
      { role: "user", content: CONTINUE_INSTRUCTION },
    ]);

    const rec = h.records[0]!;
    expect(rec).toMatchObject({ status: "success", provider: "mock-b", usage: { outputTokens: 15, recovered: true } });
    expect(rec.attempts.map((a) => [a.provider, a.status])).toEqual([
      ["mock-a", "partial"],
      ["mock-b", "success"],
    ]);
    const attempts = await h.db.all<{ provider: string; output_tokens: number; provider_cost_micro: number }>(
      "SELECT provider, output_tokens, provider_cost_micro FROM attempts WHERE request_id = ? ORDER BY started_at",
      [rec.requestId],
    );
    expect(attempts.map((a) => [a.provider, a.output_tokens])).toEqual([
      ["mock-a", 3],
      ["mock-b", 12],
    ]);
    const ev = await h.db.get<{ output_tokens: number; provider_cost_micro: number; estimated: number }>(
      "SELECT output_tokens, provider_cost_micro, estimated FROM usage_events WHERE request_id = ?",
      [rec.requestId],
    );
    expect(ev).toMatchObject({ output_tokens: 15, estimated: 1 });
    expect(ev!.provider_cost_micro).toBe(attempts[0]!.provider_cost_micro + attempts[1]!.provider_cost_micro);
    expect(attempts[0]!.provider_cost_micro).toBeGreaterThan(0);
    expect(await h.ledger.audit()).toEqual([]);
  });

  test("Anthropic continuation sends the delivered text as an assistant prefill", async () => {
    h.control("mock-a", { disconnectAfterTokens: 2 });
    const { text, done } = await readSse(
      await ask({ stream_recovery: true, provider: { order: ["mock-a", "mock-c"], only: ["mock-a", "mock-c"] } }),
    );
    expect(done).toBe(true);
    expect(text).toBe(`${words("a", 2)}${words("w", 12)}`);
    const sent = (h.stats("mock-c").lastBody as { messages: { role: string; content: unknown }[] }).messages;
    expect(sent.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "a0 a1" }] });
  });

  test("a failed continuation ends the stream with the original error and bills only the first attempt", async () => {
    h.control("mock-a", { disconnectAfterTokens: 3 });
    h.control("mock-b", { down: true });
    const { chunks, text, done } = await readSse(await ask({ stream_recovery: true }));
    expect(text).toBe(words("a", 3));
    expect(chunks.at(-2)!.error!.code).toBe("upstream_stream_error");
    expect(chunks.at(-1)!.usage).toMatchObject({ completion_tokens: 3 });
    expect(chunks.at(-1)!.usage!.recovered).toBeUndefined();
    expect(done).toBe(true);
    const rec = h.records[0]!;
    expect(rec.attempts.map((a) => [a.provider, a.status])).toEqual([
      ["mock-a", "partial"],
      ["mock-b", "failed"],
    ]);
    const attempts = await h.db.all<{ provider: string; output_tokens: number | null }>(
      "SELECT provider, output_tokens FROM attempts WHERE request_id = ? ORDER BY started_at",
      [rec.requestId],
    );
    expect(attempts.map((a) => [a.provider, a.output_tokens])).toEqual([
      ["mock-a", 3],
      ["mock-b", null],
    ]);
    expect(h.events).toContainEqual({ event: "swallowed_error", site: "stream_recover" });
  });

  test("without stream_recovery a mid-stream drop ends the stream with an error", async () => {
    h.control("mock-a", { disconnectAfterTokens: 3 });
    const { chunks, text, done } = await readSse(await ask({}));
    expect(text).toBe(words("a", 3));
    expect(chunks.at(-2)!.error!.code).toBe("upstream_stream_error");
    expect(chunks.at(-1)!.usage!.recovered).toBeUndefined();
    expect(done).toBe(true);
    expect(h.stats("mock-b").requests).toBe(0);
  });

  test("no continuation while a tool call is in flight", async () => {
    h.control("mock-a", { disconnectAfterTokens: 1 });
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }];
    const { chunks, done } = await readSse(await ask({ stream_recovery: true, tools, messages: user("[tool] go") }));
    expect(chunks.some((c) => c.choices?.[0]?.delta.tool_calls)).toBe(true);
    expect(chunks.at(-2)!.error!.code).toBe("upstream_stream_error");
    expect(done).toBe(true);
    expect(h.stats("mock-b").requests).toBe(0);
  });
});
