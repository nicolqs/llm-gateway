import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createApiKey } from "../../src/auth.ts";
import type { GuardrailPolicy } from "../../src/guardrails/index.ts";
import { type Harness, startHarness, user } from "../helpers.ts";

let h: Harness;
let moderatorUp = true;
let moderatorCalls = 0;
beforeAll(async () => {
  h = await startHarness(
    undefined,
    {},
    {},
    {
      moderator: {
        check: async (text) => {
          moderatorCalls++;
          if (!moderatorUp) throw new Error("down");
          return { flagged: text.includes("forbidden"), categories: text.includes("forbidden") ? ["harassment"] : [] };
        },
      },
    },
  );
});
afterAll(() => h.close());
beforeEach(() => {
  h.reset();
  moderatorUp = true;
  moderatorCalls = 0;
});

const keyWith = async (guardrails: GuardrailPolicy) => (await createApiKey(h.db, h.accountId, { guardrails })).key;
const sent = async () => ((await (await fetch(`${h.mockUrl}/_stats/mock-a`)).json()) as any).lastBody;
const A = { only: ["mock-a"] };

test("a redact key sends the prompt upstream with PII replaced", async () => {
  const key = await keyWith({ pii: "redact" });
  const res = await h.chat({ model: "mock/chat", messages: user("my email is jo@ex.com"), provider: A }, { key });
  expect(res.status).toBe(200);
  expect((await sent()).messages[0].content).toBe("my email is [EMAIL]");
});

test("block, size and moderation rules refuse before anything is sent or charged", async () => {
  const before = (await h.ledger.account(h.accountId)).balance_micro;
  const cases = [
    [{ pii: "block" }, "ssn 123-45-6789", 400, "pii_detected"],
    [{ maxInputTokens: 10 }, "word ".repeat(200), 400, "input_too_large"],
    [{ moderation: "fail_open" }, "something forbidden", 400, "content_flagged"],
  ] as const;
  for (const [policy, text, status, code] of cases) {
    const res = await h.chat({ model: "mock/chat", messages: user(text), provider: A }, { key: await keyWith(policy) });
    expect(res.status).toBe(status);
    expect(((await res.json()) as any).error.code).toBe(code);
  }
  expect(h.stats("mock-a").requests).toBe(0);
  expect((await h.ledger.account(h.accountId)).balance_micro).toBe(before);
  expect(h.events).toContainEqual({ event: "guardrail", rule: "pii", action: "block" });
  expect(h.events).toContainEqual({ event: "guardrail", rule: "moderation", action: "block" });
});

test("moderation down: fail_open serves, fail_closed returns 503 with retry-after", async () => {
  moderatorUp = false;
  expect(
    (await h.chat({ model: "mock/chat", messages: user("hi"), provider: A }, { key: await keyWith({ moderation: "fail_open" }) })).status,
  ).toBe(200);
  const res = await h.chat(
    { model: "mock/chat", messages: user("hi"), provider: A },
    { key: await keyWith({ moderation: "fail_closed" }) },
  );
  expect(res.status).toBe(503);
  expect(res.headers.get("retry-after")).toBe("1");
});

test("requests over the rate limit are refused before the moderation service is called", async () => {
  const { key } = await createApiKey(h.db, h.accountId, { rpmLimit: 1, guardrails: { moderation: "fail_closed" } });
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await h.chat({ model: "mock/chat", messages: user("hi"), provider: A }, { key })).status);
  expect(statuses).toEqual([200, 429, 429]);
  expect(moderatorCalls).toBe(1);
});
