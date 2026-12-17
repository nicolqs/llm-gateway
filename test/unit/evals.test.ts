import { expect, test } from "vitest";
import { type EvalOutcome, passes, scoreEndpoints } from "../../src/evals/score.ts";
import type { Endpoint } from "../../src/providers/types.ts";
import { Router } from "../../src/routing/router.ts";
import { mockEndpoint } from "../helpers.ts";

test("checks: exact, contains, regex, json_keys", () => {
  expect(passes({ type: "exact", value: "42" }, " 42\n")).toBe(true);
  expect(passes({ type: "exact", value: "42" }, "42.")).toBe(false);
  expect(passes({ type: "contains", value: "paris" }, "It is Paris.")).toBe(true);
  expect(passes({ type: "regex", value: "^\\d{4}$" }, "2026")).toBe(true);
  expect(passes({ type: "json_keys", value: ["a", "b"] }, '{"a":1,"b":2}')).toBe(true);
  expect(passes({ type: "json_keys", value: ["a"] }, "[1]")).toBe(false);
  expect(passes({ type: "json_keys", value: ["a"] }, "null")).toBe(false);
  expect(passes({ type: "json_keys", value: ["a"] }, "not json")).toBe(false);
});

test("scores are pass rates per endpoint; too few cases gives no score", () => {
  const o = (endpoint: string, pass: boolean): EvalOutcome => ({ endpoint, caseId: "c", pass });
  const outcomes = [...[true, true, true, false, false].map((p) => o("a", p)), o("b", true)];
  expect(scoreEndpoints(outcomes)).toEqual({ a: 0.6 });
  expect(scoreEndpoints(outcomes, 1)).toEqual({ a: 0.6, b: 1 });
});

test("a lower eval score makes an endpoint cost more per good answer, so the router prefers the other", () => {
  const eps = [mockEndpoint("http://x", "mock-a"), mockEndpoint("http://x", "mock-b")] as Endpoint[];
  const r = new Router(eps);
  const cost = () => {
    r.tick();
    return Object.fromEntries(r.snapshot().map((s) => [s.endpoint, s.cost!.total]));
  };
  const before = cost();
  r.setEvalScores({ "mock-a/mock-chat": 0.2, "mock-b/mock-chat": 7 });
  const after = cost();
  expect(after["mock-a/mock-chat"]!).toBeGreaterThan(before["mock-a/mock-chat"]!);
  expect(after["mock-b/mock-chat"]).toBe(before["mock-b/mock-chat"]);
});
