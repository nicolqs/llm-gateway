import { describe, expect, test, vi } from "vitest";
import { type Admission, type AdmissionDeps, admitRate, freeSlot, newAdmission, shedLowPriority } from "../../src/api/admission.ts";
import { affinityKey, StickyModels } from "../../src/api/route.ts";
import { type ChatRequest, textOf } from "../../src/api/schema.ts";
import { billedAttempts, failBeforeOutput, fillMissingUsage } from "../../src/api/settle.ts";
import { streamBody } from "../../src/api/stream.ts";
import type { Idempotency } from "../../src/billing/idempotency.ts";
import type { Ledger } from "../../src/billing/ledger.ts";
import { GatewayError } from "../../src/errors.ts";
import type { AttemptRecord } from "../../src/gateway/execute.ts";
import type { RequestRecord } from "../../src/gateway/record.ts";
import { redactPii } from "../../src/guardrails/index.ts";
import type { Limits, RateLimiter } from "../../src/limits/ratelimit.ts";
import type { Completion, Endpoint, StreamItem } from "../../src/providers/types.ts";
import { ConcurrencyLimiter } from "../../src/reliability/concurrency.ts";
import type { EndpointGate } from "../../src/reliability/gate.ts";
import { parseSse, sseText } from "../../src/streaming/sse.ts";
import { mockEndpoint, parseSseText } from "../helpers.ts";

const ep: Endpoint = mockEndpoint("http://127.0.0.1:1", "fake");
const req = (over: Partial<ChatRequest> = {}) =>
  ({ model: "mock/chat", messages: [{ role: "user", content: "hi" }], ...over }) as ChatRequest;
const limits = { rpm: null, tpm: null } as unknown as Limits;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("route", () => {
  test("affinity key of a request without a user message depends only on the first message", () => {
    const a = affinityKey(
      "acct",
      "m",
      req({
        messages: [
          { role: "system", content: "s" },
          { role: "assistant", content: "x" },
        ],
      } as never),
    );
    const b = affinityKey(
      "acct",
      "m",
      req({
        messages: [
          { role: "system", content: "s" },
          { role: "assistant", content: "y" },
        ],
      } as never),
    );
    const c = affinityKey("acct", "m", req({ messages: [{ role: "system", content: "t" }] } as never));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  test("a sticky model expires after its TTL", () => {
    const s = new StickyModels(0);
    s.set("k", "m");
    expect(s.get("k")).toBeUndefined();
    expect(s.get("k")).toBeUndefined();
  });

  test("sticky models are cleared when the map reaches 100k sessions", () => {
    const s = new StickyModels(60_000);
    for (let i = 0; i < 100_000; i++) s.set(`k${i}`, "m");
    expect(s.get("k0")).toBe("m");
    s.set("new", "n");
    expect(s.get("k0")).toBeUndefined();
    expect(s.get("new")).toBe("n");
  });
});

describe("schema", () => {
  test("textOf joins text parts and maps null to an empty string", () => {
    expect(
      textOf([
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ]),
    ).toBe("ab");
    expect(textOf(null)).toBe("");
  });
});

describe("settle", () => {
  test("an attempt on an endpoint without known pricing is billed with pricing version unknown", () => {
    const record = { endpointId: "gone/x" } as AttemptRecord;
    expect(billedAttempts([record], new Map())).toEqual([{ record, pricingVersion: "unknown" }]);
  });

  test("missing usage of a tool-call-only completion is estimated from the tool name and arguments", () => {
    const completion: Completion = {
      content: null,
      toolCalls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: '{"city":"Paris and more"}' } }],
      finishReason: "tool_calls",
      nativeFinishReason: "tool_calls",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    };
    fillMissingUsage(ep, req(), completion);
    expect(completion.usage.estimated).toBe(true);
    expect(completion.usage.inputTokens).toBeGreaterThan(0);
    expect(completion.usage.outputTokens).toBeGreaterThan(0);
  });

  test("failBeforeOutput reports ledger and hold release failures and still frees the slot", async () => {
    const swallowed: string[] = [];
    const ad = {
      ledger: { failOrQueue: async () => Promise.reject(new Error("db down")) } as unknown as Ledger,
      idempotency: { abandon: async () => Promise.reject(new Error("db down")) } as unknown as Idempotency,
      limiter: {} as RateLimiter,
      running: new Map([["acct", 1]]),
      maxPerAccount: 5,
      defaultTpmOut: 1,
      shedAt: 1,
      swallowed: (s) => swallowed.push(s),
    } satisfies AdmissionDeps;
    const adm: Admission = { ...newAdmission("acct", "key", limits, "idem", "req_1"), reserved: true, idemStarted: true, slotTaken: true };
    await failBeforeOutput(ad, adm, "req_1", [], "upstream_error");
    expect(swallowed).toEqual(["fail_before_output", "release_holds"]);
    expect(ad.running.has("acct")).toBe(false);
    expect(adm.slotTaken).toBe(false);
  });
});

describe("admission", () => {
  const deps = (limiter: Partial<RateLimiter> = {}): AdmissionDeps => ({
    ledger: {} as Ledger,
    idempotency: {} as Idempotency,
    limiter: limiter as RateLimiter,
    running: new Map(),
    maxPerAccount: 5,
    defaultTpmOut: 10,
    shedAt: 1,
  });

  test("freeing a slot whose account has no running entry leaves the map empty", () => {
    const ad = deps();
    const adm = { ...newAdmission("acct", "key", limits, undefined, "req_1"), slotTaken: true };
    freeSlot(ad, adm);
    expect(ad.running.size).toBe(0);
    expect(adm.slotTaken).toBe(false);
  });

  test("account load alone sheds low priority requests", () => {
    const ad = { ...deps(), running: new Map([["acct", 8]]), maxPerAccount: 10, shedAt: 0.8 };
    const adm = newAdmission("acct", "key", limits, undefined, "req_1");
    const limiter = new ConcurrencyLimiter();
    expect(() => shedLowPriority(ad, adm, "high", [], limiter)).not.toThrow();
    expect(() => shedLowPriority(ad, adm, "low", [], limiter)).toThrow("near capacity");
    ad.running.set("acct", 7);
    expect(() => shedLowPriority(ad, adm, "low", [], limiter)).not.toThrow();
  });

  test("a refusal without retry time asks the client to retry after one second", async () => {
    const ad = deps({ admit: async () => ({ ok: false, limit: "tpm", scope: "account" }) });
    const adm = newAdmission("acct", "key", limits, undefined, "req_1");
    const err = (await admitRate(ad, adm, req(), {}).catch((e) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(429);
    expect(err.retryAfterSec).toBe(1);
    expect(err.message).toBe("Rate limit reached for tokens per minute on this account.");
    expect(adm.tpmHeld).toBe(0);
  });
});

describe("sse", () => {
  test("parseSse ignores id and retry fields and reads a bare data line as empty data", async () => {
    const body = new Response("id: 3\nretry: 10\ndata: x\n\ndata\n\n").body!;
    const events = [];
    for await (const e of parseSse(body)) events.push(e);
    expect(events).toEqual([
      { event: undefined, data: "x" },
      { event: undefined, data: "" },
    ]);
  });

  test("sseText without an id writes only the data line", () => {
    expect(sseText("[DONE]")).toBe("data: [DONE]\n\n");
    expect(sseText({ a: 1 })).toBe('data: {"a":1}\n\n');
  });
});

describe("guardrails", () => {
  test("a card number whose doubled digits exceed 9 passes the Luhn check and is redacted", () => {
    expect(redactPii("card 5555 5555 5555 4444")).toEqual({ text: "card [CARD]", found: ["card"] });
  });
});

function upstream() {
  type R = IteratorResult<StreamItem> | Error;
  const waiting: { resolve: (r: IteratorResult<StreamItem>) => void; reject: (e: Error) => void }[] = [];
  const queued: R[] = [];
  const rest = {
    next: () =>
      new Promise<IteratorResult<StreamItem>>((resolve, reject) => {
        const q = queued.shift();
        if (q) q instanceof Error ? reject(q) : resolve(q);
        else waiting.push({ resolve, reject });
      }),
    return: vi.fn(async () => ({ done: true, value: undefined }) as IteratorResult<StreamItem>),
    throw: async (e: unknown) => Promise.reject(e),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  const send = (r: R) => {
    const w = waiting.shift();
    if (!w) queued.push(r);
    else if (r instanceof Error) w.reject(r);
    else w.resolve(r);
  };
  return {
    rest,
    push: (item: StreamItem) => send({ done: false, value: item }),
    end: () => send({ done: true, value: undefined }),
    fail: (e: Error) => send(e),
  };
}

const usageItem: StreamItem = { type: "usage", usage: { inputTokens: 3, outputTokens: 4 } };

function dispatchOf(buffered: StreamItem[], endpoint = ep) {
  const up = upstream();
  const attempt: AttemptRecord = {
    attemptId: `att_${endpoint.provider}`,
    endpointId: endpoint.id,
    provider: endpoint.provider,
    startedAt: Date.now(),
    durationMs: 0,
    status: "failed",
    ttftMs: 1,
  };
  const d = {
    kind: "stream" as const,
    endpoint,
    attempt,
    buffered,
    rest: up.rest as unknown as AsyncGenerator<StreamItem>,
    abort: new AbortController(),
    hrStart: performance.now(),
  };
  return { d, up, attempt };
}

function run(buffered: StreamItem[], over: Partial<Parameters<typeof streamBody>[0]> = {}) {
  const { d, up, attempt } = dispatchOf(buffered);
  const records: RequestRecord[] = [];
  const gate = { end: vi.fn(), router: { pin: vi.fn() }, cfg: { stallTimeoutMs: 10_000 } } as unknown as EndpointGate;
  const abort = new AbortController();
  const close = vi.fn(async () => "deferred" as const);
  const stream = streamBody({
    d,
    req: req({ stream: true }),
    common: { id: "gen-1", created: 1, model: "mock/chat", provider: ep.provider },
    base: {
      requestId: "req_1",
      accountId: "acct",
      apiKeyId: "key",
      model: "mock/chat",
      stream: true,
      attempts: [attempt],
      startedAt: Date.now(),
    },
    hr0: performance.now(),
    abort,
    sink: (r) => records.push(r),
    gate,
    pinKey: "pin",
    deadlineAt: Date.now() + 60_000,
    heartbeatMs: 60_000,
    close,
    cleanup: async () => {},
    ...over,
  });
  return { stream, up, d, attempt, records, gate, abort, close };
}

const payloads = async (s: ReadableStream<Uint8Array>) => parseSseText(await new Response(s).text()).payloads;

describe("streamBody", () => {
  test("a client that leaves before the first token is settled without a TTFT, even if the upstream cannot be closed", async () => {
    const t = run([]);
    t.up.rest.return.mockImplementation(async () => Promise.reject(new Error("generator already closed")));
    await t.stream.cancel();
    expect(t.up.rest.return).toHaveBeenCalledTimes(1);
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({ status: "client_disconnect", ttftMs: undefined, gatewayOverheadMs: undefined });
  });

  test("an upstream error after the request was aborted settles as client_disconnect and errors the client stream", async () => {
    const t = run([{ type: "delta", content: "hi" }]);
    const reader = t.stream.getReader();
    await reader.read();
    const pending = reader.read();
    await tick();
    t.abort.abort();
    t.up.fail(new Error("aborted"));
    await expect(pending).rejects.toThrow("aborted");
    expect(t.records[0]).toMatchObject({ status: "client_disconnect", errorCode: "client_disconnect" });
    expect(t.attempt.status).toBe("cancelled");
  });

  test("reasoning and tool call deltas without a name or arguments are passed through as sent", async () => {
    const t = run([
      { type: "delta", reasoning: "think" },
      { type: "delta", toolCalls: [{ index: 0, id: "c1", name: "f" }] },
      { type: "delta", toolCalls: [{ index: 0, arguments: "{}" }] },
      usageItem,
      { type: "done" },
    ]);
    const frames = (await payloads(t.stream)).slice(0, 3).map((f) => JSON.parse(f).choices[0].delta);
    expect(frames[0]).toEqual({ role: "assistant", reasoning: "think" });
    expect(frames[1]).toEqual({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f" } }] });
    expect(frames[2]).toEqual({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] });
    expect(t.records[0]).toMatchObject({ status: "success", finishReason: "stop" });
  });

  test("a client cancel while the stream is settling does not cancel the upstream", async () => {
    let release!: () => void;
    const t = run([{ type: "delta", content: "hi" }, usageItem, { type: "done" }]);
    t.close.mockImplementation(() => new Promise((r) => (release = () => r("deferred"))));
    const reader = t.stream.getReader();
    await reader.read();
    void reader.read().catch(() => {});
    await tick(10);
    expect(t.close).toHaveBeenCalledTimes(1);
    await reader.cancel();
    release();
    await tick(10);
    expect(t.abort.signal.aborted).toBe(false);
    expect(t.up.rest.return).not.toHaveBeenCalled();
    expect(t.records).toHaveLength(1);
    expect(t.records[0]!.status).toBe("success");
  });

  test("a continuation that arrives after the client left is stopped and recorded as cancelled", async () => {
    const next = dispatchOf([{ type: "delta", content: "more" }], mockEndpoint("http://127.0.0.1:1", "fake-b"));
    let deliver!: () => void;
    const recover = vi.fn(() => new Promise<typeof next.d>((r) => (deliver = () => r(next.d))));
    const t = run([{ type: "delta", content: "hi" }], { recover });
    const reader = t.stream.getReader();
    await reader.read();
    void reader.read().catch(() => {});
    await tick();
    t.up.fail(new Error("socket hang up"));
    await tick(10);
    expect(recover).toHaveBeenCalledWith("hi", expect.any(Number));
    await reader.cancel();
    deliver();
    await tick(10);
    expect(next.up.rest.return).toHaveBeenCalled();
    expect(next.attempt).toMatchObject({ status: "cancelled", ambiguous: true });
    expect(t.gate.end).toHaveBeenCalledWith(next.d.endpoint, next.attempt);
    expect(t.records).toHaveLength(1);
    expect(t.records[0]!.errorCode).toBe("client_disconnect");
  });
});
