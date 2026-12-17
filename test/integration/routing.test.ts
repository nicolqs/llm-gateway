import { afterAll, beforeAll, expect, test } from "vitest";
import { type Harness, readSse, startHarness, user } from "../helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());

test("every request records an explainable routing decision", async () => {
  await h.chat({ model: "mock/chat", messages: user("explain") });
  const d = h.records.at(-1)!.routing!;
  expect(d.strategy).toBe("adaptive");
  expect(d.candidates).toHaveLength(3);
  for (const c of d.candidates) {
    expect(c.weight).toBeGreaterThan(0);
    expect(c.cost).toMatchObject({ price: expect.any(Number), latency: expect.any(Number), total: expect.any(Number) });
  }
  expect(d.order[0]).toBe(h.records.at(-1)!.endpointId);
});

test("traffic is spread across endpoints and feeds the stats", async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const res = await h.chat({ model: "mock/chat", messages: user(`q${i}`), stream: true });
    seen.add((await readSse(res)).chunks[0]!.provider!);
  }
  expect(seen.size).toBeGreaterThan(1);
  const s = h.router.stats.get(`${[...seen][0]}/mock-chat`)!;
  expect(s.samples).toBeGreaterThan(0);
  expect(s.successProb).toBeGreaterThan(0.9);
  expect(s.ttftMs).toBeLessThan(DEFAULT_TTFT);
  expect(s.inflight).toBe(0);
});
const DEFAULT_TTFT = 800;

test("a follow-up in the same conversation stays on the same endpoint", async () => {
  const first = [{ role: "system", content: "sticky" }, ...user("turn one")];
  const a = (await (await h.chat({ model: "mock/chat", messages: first })).json()) as any;
  for (let i = 0; i < 15; i++) {
    const follow = [...first, { role: "assistant", content: "ok" }, ...user(`turn ${i}`)];
    const b = (await (await h.chat({ model: "mock/chat", messages: follow })).json()) as any;
    expect(b.provider).toBe(a.provider);
    expect(h.records.at(-1)!.routing!.affinity).toBe("hit");
  }
});

test("provider.sort bypasses adaptive routing", async () => {
  const res = await h.chat({ model: "mock/chat", messages: user("sorted"), provider: { sort: "price" } });
  expect(((await res.json()) as any).provider).toBe("mock-a");
  expect(h.records.at(-1)!.routing!.strategy).toBe("sort:price");
});

test("malformed tool calls lower the endpoint's quality signal", async () => {
  h.control("mock-b", { badToolCallRate: 1 });
  const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
  const before = h.router.stats.get("mock-b/mock-chat")?.toolCallValidity ?? 1;
  for (let i = 0; i < 5; i++) {
    await readSse(await h.chat({ model: "mock/chat", messages: user(`[tool] ${i}`), tools, stream: true, provider: { only: ["mock-b"] } }));
  }
  expect(h.router.stats.get("mock-b/mock-chat")!.toolCallValidity).toBeLessThan(before - 0.2);
});
