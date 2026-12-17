import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ChatRequestSchema } from "../../src/api/schema.ts";
import { GatewayError } from "../../src/errors.ts";
import { eligibleByModel, fixedOrder, ineligibility } from "../../src/gateway/candidates.ts";
import { estimateInputTokens, estimateTextTokens } from "../../src/gateway/estimate.ts";
import { type AttemptRecord, dispatch, type ExecuteContext } from "../../src/gateway/execute.ts";
import { countInputTokens, countTokens, loadTokenizers } from "../../src/gateway/tokenizer.ts";
import { Registry } from "../../src/providers/registry.ts";
import type { Endpoint } from "../../src/providers/types.ts";
import { EndpointGate, type ReliabilityConfig } from "../../src/reliability/gate.ts";
import { clampShares, MemoryAffinity, Router } from "../../src/routing/router.ts";
import { StatsStore } from "../../src/routing/stats.ts";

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
    contextLength: 1000,
    maxOutputTokens: 100,
    capabilities: { tools: true, vision: true, jsonMode: true, jsonSchema: true },
    pricing: { version: "v1", inputPerM: 1, outputPerM: 2, cachedInputPerM: 0.5 },
    ...over,
  };
}

const noCaps = { tools: false, vision: false, jsonMode: false, jsonSchema: false };

describe("candidate eligibility", () => {
  test("rejects an ignored provider and prices above max_price", () => {
    const ep = endpoint({ pricing: { version: "v1", inputPerM: 5, outputPerM: 10, cachedInputPerM: 1 } });
    expect(ineligibility(parse({ provider: { ignore: ["p"], max_price: { prompt: 0.000001, completion: 0.000001 } } }), ep, 10)).toEqual([
      "provider in provider.ignore",
      "input price above provider.max_price.prompt",
      "output price above provider.max_price.completion",
    ]);
    expect(ineligibility(parse({ provider: { max_price: { prompt: 1, completion: 1 } } }), ep, 10)).toEqual([]);
    expect(ineligibility(parse({ provider: { max_price: {} } }), ep, 10)).toEqual([]);
  });

  test("rejects tools, json modes, images and parameters the endpoint cannot serve", () => {
    const ep = endpoint({ capabilities: noCaps, adapter: "anthropic/2026-10-21", provider: "anthropic" });
    const tools = [{ type: "function", function: { name: "f" } }];
    const image = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://i" } }] }];
    expect(ineligibility(parse({ tools, messages: image, seed: 1 }), ep, 10)).toEqual([
      "unsupported parameter: seed",
      "unsupported parameter: tools",
      "unsupported modality: image input",
    ]);
    expect(ineligibility(parse({ response_format: { type: "json_object" } }), ep, 10)).toContain(
      "unsupported parameter: response_format.json_object",
    );
    expect(ineligibility(parse({ response_format: { type: "json_schema", json_schema: { name: "s" } } }), ep, 10)).toContain(
      "unsupported parameter: response_format.json_schema",
    );
  });

  test("accepts text-only array content on an endpoint without vision", () => {
    const ep = endpoint({ capabilities: noCaps });
    expect(ineligibility(parse({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }), ep, 10)).toEqual([]);
  });

  test("rejects max_tokens above the endpoint limit and input over the context length", () => {
    const ep = endpoint();
    expect(ineligibility(parse({ max_tokens: 200 }), ep, 900)).toEqual([
      "max_tokens above endpoint limit 100",
      "estimated 900 input tokens exceed context length 1000",
    ]);
    expect(ineligibility(parse({}), ep, 1001)).toEqual(["estimated 1001 input tokens exceed context length 1000"]);
  });

  test("eligibleByModel names the unsupported features when no endpoint fits", () => {
    const reg = new Registry([endpoint({ capabilities: noCaps })], {});
    const err = (() => {
      try {
        eligibleByModel(reg, parse({ tools: [{ type: "function", function: { name: "f" } }] }), ["m"]);
      } catch (e) {
        return e as GatewayError;
      }
    })();
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ status: 400, code: "unsupported_parameter" });
  });

  test("fixedOrder without provider.order sorts by input price then id", () => {
    const a = endpoint({ id: "b", pricing: { version: "v", inputPerM: 1, outputPerM: 1, cachedInputPerM: 1 } });
    const b = endpoint({ id: "a", pricing: { version: "v", inputPerM: 1, outputPerM: 1, cachedInputPerM: 1 } });
    const c = endpoint({ id: "c", pricing: { version: "v", inputPerM: 0.5, outputPerM: 1, cachedInputPerM: 1 } });
    expect(fixedOrder([a, b, c], parse({})).map((e) => e.id)).toEqual(["c", "a", "b"]);
  });
});

describe("token estimates", () => {
  test("estimateTextTokens rounds characters up at 4 per token", () => {
    expect(estimateTextTokens(9)).toBe(3);
    expect(estimateTextTokens(0)).toBe(0);
  });

  test("counts assistant tool calls and skips null content", () => {
    const calls = [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }];
    const withCalls = parse({ messages: [{ role: "assistant", content: null, tool_calls: calls }] });
    const without = parse({ messages: [{ role: "assistant", content: null }] });
    expect(estimateInputTokens(without)).toBe(4);
    expect(estimateInputTokens(withCalls)).toBe(4 + Math.ceil(JSON.stringify(calls).length / 4));
  });
});

describe("tokenizer", () => {
  const cl = endpoint({ tokenizer: "cl100k_base" });

  beforeAll(() => loadTokenizers([cl, cl, endpoint()]));

  test("counts with the loaded cl100k_base tokenizer", () => {
    expect(countTokens(cl, "hello world")).toBe(2);
    expect(countTokens(endpoint(), "hello world")).toBe(3);
  });

  test("counts text parts, images, tool calls and tools with the endpoint tokenizer", () => {
    const calls = [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }];
    const tools = [{ type: "function", function: { name: "f" } }];
    const req = parse({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hello world" },
            { type: "image_url", image_url: { url: "https://i" } },
          ],
        },
        { role: "assistant", content: null, tool_calls: calls },
        { role: "assistant", content: null },
      ],
      tools,
    });
    const expected = 3 * 4 + 2 + 1500 + countTokens(cl, JSON.stringify(calls)) + countTokens(cl, JSON.stringify(tools));
    expect(countInputTokens(cl, req)).toBe(expected);
  });
});

describe("router edge cases", () => {
  test("MemoryAffinity clears itself past 100k entries", () => {
    const a = new MemoryAffinity(() => 0);
    a.set("first", "e", 1000);
    for (let i = 0; i < 100_001; i++) a.set(`k${i}`, "e", 1000);
    expect(a.get("first")).toBeUndefined();
    a.set("after", "e2", 1000);
    expect(a.get("after")).toBe("e2");
  });

  test("add puts an endpoint for a new model in its own group", () => {
    const r = new Router([endpoint()]);
    r.add(endpoint({ id: "q/n", model: "n" }));
    expect(r.snapshot().map((s) => s.endpoint)).toEqual(["p/m", "q/n"]);
    expect(r.snapshot().find((s) => s.endpoint === "q/n")).toMatchObject({ model: "n", weight: 0.05 });
  });

  test("route explains an unregistered endpoint with weight 0 and a fresh cost", () => {
    const r = new Router([endpoint()]);
    const stranger = endpoint({ id: "x/z", model: "z" });
    const d = r.route([stranger]);
    expect(r.weight("x/z")).toBe(0);
    expect(d.candidates[0]).toMatchObject({ endpoint: "x/z", weight: 0, samples: 0 });
    expect(d.candidates[0]!.cost.total).toBeGreaterThan(0);
    expect(d.order).toEqual([]);
  });

  test("an override taking the whole budget leaves the free endpoint at 0", () => {
    const r = new Router([endpoint({ id: "a" }), endpoint({ id: "b" })], { cfg: { overrides: { a: 1 } } });
    r.tick();
    expect(r.weight("a")).toBe(1);
    expect(r.weight("b")).toBe(0);
  });

  test("sorted by price breaks ties by id", () => {
    const r = new Router([endpoint({ id: "b" }), endpoint({ id: "a" })]);
    expect(r.sorted([endpoint({ id: "b" }), endpoint({ id: "a" })], "price").order).toEqual(["a", "b"]);
  });

  test("clampShares handles empty, all-zero, all-over-ceiling and zero-rest inputs", () => {
    expect(clampShares([], 0.1, 0.9)).toEqual([]);
    expect(clampShares([0, 0], 0, 1)).toEqual([0.5, 0.5]);
    expect(clampShares([1, 1], 0, 0.4)).toEqual([0.5, 0.5]);
    const s = clampShares([1, 0], 0, 0.9);
    expect(s[0]).toBeCloseTo(0.9);
    expect(s[1]).toBeCloseTo(0.1);
  });

  test("StatsStore.end ignores unknown endpoints and never goes below zero", () => {
    const s = new StatsStore(0.1, () => 0);
    s.end("nobody");
    expect(s.get("nobody")).toBeUndefined();
    s.begin("e");
    s.end("e");
    s.end("e");
    expect(s.get("e")!.inflight).toBe(0);
  });
});

describe("dispatch", () => {
  let server: Server;
  let base: string;
  let respond: (res: ServerResponse, n: number) => void = (res) => res.end();
  let hits = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => respond(res, ++hits));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const ok = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }));
  };
  const status = (code: number) => (res: ServerResponse) => {
    res.writeHead(code);
    res.end("{}");
  };

  function setup(eps: Endpoint[], cfg: Partial<ReliabilityConfig> = {}, ctxOver: Partial<ExecuteContext> = {}, rng = () => 1) {
    hits = 0;
    const gate = new EndpointGate(new Router(eps), { cfg: { backoffBaseMs: 1, backoffCapMs: 1, ...cfg }, rng });
    const ctx: ExecuteContext = {
      requestId: "r",
      signal: new AbortController().signal,
      attempts: [] as AttemptRecord[],
      deadlineAt: Date.now() + 10_000,
      gate,
      skipped: [],
      env: {},
      ...ctxOver,
    };
    return { gate, ctx };
  }
  const fail = (p: Promise<unknown>) =>
    p.then(
      () => Promise.reject(new Error("expected failure")),
      (e) => e as GatewayError,
    );

  test("with no candidates fails as no available endpoint", async () => {
    const { ctx } = setup([]);
    const err = await fail(dispatch([], parse({}), ctx));
    expect(err).toMatchObject({ status: 503, code: "no_available_endpoint", retryAfterSec: 1 });
  });

  test("honors a per-request attempt limit", async () => {
    respond = status(500);
    const { ctx } = setup([endpoint({ baseUrl: base })], {}, { maxAttempts: 1 });
    const err = await fail(dispatch([endpoint({ baseUrl: base })], parse({}), ctx));
    expect(err).toMatchObject({ status: 502, code: "all_providers_failed" });
    expect(ctx.attempts).toHaveLength(1);
  });

  test("stops before the first attempt when the deadline already passed", async () => {
    const { ctx } = setup([endpoint({ baseUrl: base })], {}, { deadlineAt: Date.now() - 1 });
    const err = await fail(dispatch([endpoint({ baseUrl: base })], parse({}), ctx));
    expect(err).toMatchObject({ status: 504, code: "deadline_exceeded" });
    expect((err.metadata as { stopped: string }).stopped).toBe("deadline_exceeded");
    expect(ctx.attempts).toHaveLength(0);
  });

  test("cancels the attempt when the client had already disconnected", async () => {
    respond = ok;
    const ac = new AbortController();
    ac.abort();
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep], {}, { signal: ac.signal });
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 499, code: "client_closed_request" });
    expect(ctx.attempts[0]).toMatchObject({ status: "cancelled", errorCode: "client_disconnect", ambiguous: true });
  });

  test("returns 499 when the client disconnects during the retry backoff", async () => {
    const ac = new AbortController();
    respond = (res) => {
      status(500)(res);
      setTimeout(() => ac.abort(), 30);
    };
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep], { backoffBaseMs: 400, backoffCapMs: 400 }, { signal: ac.signal });
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 499, code: "client_closed_request" });
    expect(ctx.attempts).toHaveLength(1);
    expect(hits).toBe(1);
  });

  test("retries without sleeping when the drawn backoff is zero", async () => {
    respond = (res, n) => (n === 1 ? status(500)(res) : ok(res));
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep], { backoffBaseMs: 10_000, backoffCapMs: 10_000 }, {}, () => 0);
    const started = Date.now();
    const result = await dispatch([ep], parse({}), ctx);
    expect(result.kind).toBe("json");
    expect(ctx.attempts.map((a) => a.status)).toEqual(["failed", "success"]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("treats a non-upstream error as a retryable 502 upstream_error", async () => {
    const ep = endpoint({ adapter: "missing/v1" });
    const { ctx } = setup([ep], { maxAttempts: 2 });
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 502, code: "all_providers_failed" });
    expect(ctx.attempts.map((a) => [a.httpStatus, a.errorCode, a.status])).toEqual([
      [502, "upstream_error", "failed"],
      [502, "upstream_error", "failed"],
    ]);
  });

  test("does not retry an endpoint that answered 401", async () => {
    respond = status(401);
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep]);
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 502, code: "all_providers_failed" });
    expect(ctx.attempts).toHaveLength(1);
  });

  test("an upstream 504 before the deadline is reported as all providers failed", async () => {
    respond = status(504);
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep], { maxAttempts: 1 });
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 502, code: "all_providers_failed" });
  });

  test("a 429 without retry-after suggests retrying in 1 second", async () => {
    respond = status(429);
    const ep = endpoint({ baseUrl: base });
    const { ctx } = setup([ep], { maxAttempts: 1 });
    const err = await fail(dispatch([ep], parse({}), ctx));
    expect(err).toMatchObject({ status: 429, code: "upstream_rate_limited", retryAfterSec: 1 });
  });
});

test("clampShares stays finite when floor × count exceeds 1", async () => {
  const { clampShares } = await import("../../src/routing/router.ts");
  const shares = clampShares([1, 1, 1], 0.5, 1);
  expect(shares.every(Number.isFinite)).toBe(true);
});
