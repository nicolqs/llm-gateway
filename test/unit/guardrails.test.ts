import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ChatRequestSchema } from "../../src/api/schema.ts";
import { applyGuardrails, HttpModerator, redactPii } from "../../src/guardrails/index.ts";

const req = (content: unknown) => ChatRequestSchema.parse({ model: "m", messages: [{ role: "user", content }] });

test("redactPii finds email, card (Luhn checked), SSN and phone, and leaves other numbers", () => {
  const r = redactPii(
    "mail a.b+c@ex.co.uk, card 4111 1111 1111 1111, bad 4111 1111 1111 1112, ssn 123-45-6789, call +1 415-555-0100, order 12345",
  );
  expect(r.text).toBe("mail [EMAIL], card [CARD], bad 4111 1111 1111 1112, ssn [SSN], call [PHONE], order 12345");
  expect(r.found.sort()).toEqual(["card", "email", "phone", "ssn"]);
  expect(redactPii("nothing here").found).toEqual([]);
});

test("redactPii stays linear on long runs of word characters", () => {
  const t = performance.now();
  expect(redactPii("a".repeat(200_000)).found).toEqual([]);
  expect(redactPii(`${"a".repeat(200_000)}@x.io`).found).toEqual(["email"]);
  expect(performance.now() - t).toBeLessThan(500);
});

test("no policy, or a clean prompt, passes the request through unchanged", async () => {
  const r = req("hello");
  expect(await applyGuardrails(r, undefined)).toBe(r);
  expect(await applyGuardrails(r, { pii: "redact", maxInputTokens: 100 })).toBe(r);
});

test("pii redact rewrites string and text-part content, keeps images; block refuses", async () => {
  const seen: string[] = [];
  const report = (rule: string, action: string) => seen.push(`${rule}:${action}`);
  const parts = req([
    { type: "text", text: "me@x.io" },
    { type: "image_url", image_url: { url: "https://x/i.png" } },
  ]);
  const out = await applyGuardrails(parts, { pii: "redact" }, { report });
  expect(out.messages[0]!.content).toEqual([
    { type: "text", text: "[EMAIL]" },
    { type: "image_url", image_url: { url: "https://x/i.png" } },
  ]);
  await expect(applyGuardrails(req("ssn 123-45-6789"), { pii: "block" }, { report })).rejects.toMatchObject({
    status: 400,
    code: "pii_detected",
  });
  expect(seen).toEqual(["pii:redact", "pii:block"]);
  const withNull = ChatRequestSchema.parse({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }] },
    ],
  });
  expect(await applyGuardrails(withNull, { pii: "redact" })).toBe(withNull);
});

test("a prompt over max_input_tokens is refused", async () => {
  await expect(applyGuardrails(req("word ".repeat(500)), { maxInputTokens: 50 })).rejects.toMatchObject({
    status: 400,
    code: "input_too_large",
  });
});

test("moderation: flagged is refused; down is allowed or refused per policy; missing service counts as down", async () => {
  const flagged = { check: async () => ({ flagged: true, categories: ["violence"] }) };
  const flaggedNoCat = { check: async () => ({ flagged: true, categories: [] }) };
  const clean = { check: async () => ({ flagged: false, categories: [] }) };
  const down = { check: async () => Promise.reject(new Error("down")) };
  await expect(applyGuardrails(req("x"), { moderation: "fail_open" }, { moderator: flagged })).rejects.toMatchObject({
    code: "content_flagged",
    message: expect.stringContaining("violence"),
  });
  await expect(applyGuardrails(req("x"), { moderation: "fail_open" }, { moderator: flaggedNoCat })).rejects.toMatchObject({
    message: expect.stringContaining("unspecified"),
  });
  expect((await applyGuardrails(req("x"), { moderation: "fail_closed" }, { moderator: clean })).messages).toHaveLength(1);
  expect((await applyGuardrails(req("x"), { moderation: "fail_open" }, { moderator: down })).messages).toHaveLength(1);
  await expect(applyGuardrails(req("x"), { moderation: "fail_closed" }, { moderator: down })).rejects.toMatchObject({
    status: 503,
    code: "moderation_unavailable",
  });
  await expect(applyGuardrails(req("x"), { moderation: "fail_closed" })).rejects.toMatchObject({ code: "moderation_unavailable" });
});

let url = "";
let srv: ReturnType<typeof serve>;
beforeAll(async () => {
  const app = new Hono();
  app.post("/ok", async (c) => {
    const { input } = (await c.req.json()) as { input: string };
    expect(c.req.header("authorization")).toBe("Bearer k");
    return c.json({ results: [{ flagged: input.includes("bad"), categories: { hate: input.includes("bad"), violence: false } }] });
  });
  app.post("/empty", (c) => c.json({ results: [] }));
  app.post("/fail", (c) => c.json({}, 500));
  app.post("/bare", (c) => c.json({ results: [{}] }));
  await new Promise<void>((r) => {
    srv = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => r());
  });
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => srv.close(r)));

test("HttpModerator reads an OpenAI-style moderation response and throws on bad ones", async () => {
  expect(await new HttpModerator(`${url}/ok`, "k").check("bad words")).toEqual({ flagged: true, categories: ["hate"] });
  expect(await new HttpModerator(`${url}/ok`, "k").check("fine")).toEqual({ flagged: false, categories: [] });
  expect(await new HttpModerator(`${url}/bare`).check("x")).toEqual({ flagged: false, categories: [] });
  await expect(new HttpModerator(`${url}/empty`).check("x")).rejects.toThrow("no results");
  await expect(new HttpModerator(`${url}/fail`).check("x")).rejects.toThrow("500");
});
