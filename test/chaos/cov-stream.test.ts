import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createApp } from "../../src/app.ts";
import type { RequestRecord } from "../../src/gateway/record.ts";
import { LocalRateLimiter } from "../../src/limits/ratelimit.ts";
import { type Harness, mockEndpoint, readSse, startHarness, user } from "../helpers.ts";

const chunk = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const upstream = new Hono();
upstream.post("/oa/v1/chat/completions", () => {
  const body = `${chunk({ role: "assistant", content: "hello " })}data: ${JSON.stringify({ error: { message: "overloaded mid-stream" } })}\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
});
upstream.post("/an/v1/messages", (c) =>
  c.json({
    id: "msg_1",
    content: [
      { type: "thinking", thinking: "let me think" },
      { type: "text", text: "answer" },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 7 },
  }),
);

let server: ServerType;
let h: Harness;
beforeAll(async () => {
  const url = await new Promise<string>((resolve) => {
    server = serve({ fetch: upstream.fetch, port: 0, hostname: "127.0.0.1" }, (i: AddressInfo) => resolve(`http://127.0.0.1:${i.port}`));
  });
  h = await startHarness(() => [
    mockEndpoint(url, "oa", { id: "oa/fake", model: "fake/oa" }),
    mockEndpoint(url, "an", { id: "an/fake", model: "fake/an", adapter: "anthropic/2026-10-21" }),
  ]);
});
afterAll(async () => {
  await h.close();
  await new Promise((r) => server.close(r));
});
beforeEach(() => h.reset());

describe("upstream content", () => {
  test("an error event after the first token ends the stream with upstream_stream_error and [DONE]", async () => {
    const res = await h.chat({ model: "fake/oa", messages: user("hi"), stream: true });
    expect(res.status).toBe(200);
    const { chunks, done, text } = await readSse(res);
    expect(text).toBe("hello ");
    expect(chunks.at(-1)!.error).toMatchObject({ code: "upstream_stream_error", message: "oa: overloaded mid-stream" });
    expect(done).toBe(true);
    expect(h.records[0]).toMatchObject({ status: "partial", errorCode: "upstream_stream_error" });
  });

  test("a JSON completion with thinking returns the reasoning next to the content", async () => {
    const res = await h.chat({ model: "fake/an", messages: user("hi") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "answer", reasoning: "let me think" });
    expect(body.usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 7 });
  });
});

describe("client abort", () => {
  test("a client that leaves during admission is recorded as client_disconnect and nothing is charged", async () => {
    const slow = new LocalRateLimiter();
    const admit = slow.admit.bind(slow);
    slow.admit = async (...args) => {
      await new Promise((r) => setTimeout(r, 80));
      return admit(...args);
    };
    const records: RequestRecord[] = [];
    const app = createApp({
      db: h.db,
      registry: h.registry,
      gate: h.gate,
      ledger: h.ledger,
      limiter: slow,
      sink: (r) => records.push(r),
      env: {},
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const res = await app.fetch(
      new Request("http://gw/v1/chat/completions", {
        method: "POST",
        signal: ac.signal,
        headers: { authorization: `Bearer ${h.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "fake/an", messages: user("hi") }),
      }),
    );
    expect(res.status).toBe(499);
    expect(((await res.json()) as any).error.code).toBe("client_closed_request");
    expect(records[0]).toMatchObject({ status: "client_disconnect", errorCode: "client_closed_request" });
    const row = await h.db.get<{ status: string }>("SELECT status FROM requests WHERE id = ?", [records[0]!.requestId]);
    expect(row?.status).toBe("failed");
  });
});
