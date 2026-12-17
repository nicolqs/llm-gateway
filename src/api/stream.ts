import { sumUsage } from "../billing/ledger.ts";
import { UpstreamError } from "../errors.ts";
import type { Dispatch } from "../gateway/execute.ts";
import type { RequestRecord, RequestSink } from "../gateway/record.ts";
import { type Endpoint, emptyUsage, type FinishReason, type StreamItem, type Usage } from "../providers/types.ts";
import type { EndpointGate } from "../reliability/gate.ts";
import { TimeoutError, withTimeout } from "../reliability/retry.ts";
import { sseComment, sseText } from "../streaming/sse.ts";
import type { ChatRequest } from "./schema.ts";
import { chargeOf, costOf, countUsage, type Outcome, type Settled, toOpenAIUsage } from "./settle.ts";

type StreamDispatch = Extract<Dispatch, { kind: "stream" }>;

const ignore = () => {};
const stopUpstream = (d: StreamDispatch) => {
  d.abort.abort();
  d.rest.return(undefined).catch(ignore);
};

export interface Served {
  endpoint: Endpoint;
  attemptId: string;
  /** The attempt that failed mid-stream before a continuation, with what it delivered. */
  prior?: { attemptId: string; endpoint: Endpoint; usage: Usage };
}

export function sseResponse(stream: ReadableStream<Uint8Array>, requestId: string, rateHeaders: Record<string, string>): Response {
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-request-id": requestId,
      ...rateHeaders,
    },
  });
}

export function streamBody(a: {
  d: StreamDispatch;
  req: ChatRequest;
  common: { id: string; created: number; model: string; provider: string };
  base: Omit<RequestRecord, "status" | "durationMs">;
  /** performance.now() when the request arrived. */
  hr0: number;
  abort: AbortController;
  sink: RequestSink;
  gate: EndpointGate;
  pinKey: string;
  deadlineAt: number;
  heartbeatMs: number;
  close: (outcome: Outcome, usage: Usage, errorCode: string | undefined, served: Served) => Promise<Settled>;
  cleanup: () => Promise<void>;
  /** Starts a continuation attempt on another endpoint. Set when the request asked for stream_recovery. */
  recover?: (sentText: string, sentTokens: number) => Promise<StreamDispatch>;
  swallowed?: (site: string) => void;
}): ReadableStream<Uint8Array> {
  const { req, common, base, abort, sink } = a;
  let d = a.d;
  const toolArgs: string[] = [];
  let endpoint: Endpoint = d.endpoint;
  let pending: StreamItem[] = [...d.buffered];
  let usage: Partial<Usage> = {};
  let countReq = req;
  // Output text is kept only to count tokens when the provider never reports usage.
  let outputText = "";
  // Answer text sent to the client: the prefix a continuation extends.
  let sentText = "";
  let prior: Served["prior"];
  let lastWriteAt = Date.now();
  let counted: { input: number; output: number } | undefined;
  let finishReason: FinishReason | undefined;
  let nativeFinish: string | undefined;
  let firstWriteAt: number | undefined;
  let closed = false;
  let seq = 0;
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const enc = new TextEncoder();

  const emit = (payload: unknown) => {
    const frame = sseText(payload, ++seq);
    try {
      ctl?.enqueue(enc.encode(frame));
    } catch {
      // The client side is already closed.
    }
    lastWriteAt = Date.now();
  };

  const chunk = (delta: Record<string, unknown>, finish: FinishReason | null, extra: Record<string, unknown> = {}) =>
    emit({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish, ...extra }] });

  const finalUsage = (): Usage => {
    const estimated = usage.inputTokens === undefined || usage.outputTokens === undefined;
    if (estimated) counted ??= countUsage(endpoint, countReq, outputText);
    return {
      ...emptyUsage(),
      ...usage,
      inputTokens: usage.inputTokens ?? counted!.input,
      outputTokens: usage.outputTokens ?? counted!.output,
      ...(estimated ? { estimated: true } : {}),
    };
  };

  const totalUsage = (): Usage => (prior ? sumUsage(prior.usage, finalUsage()) : finalUsage());

  /** Closes the attempt and settles. Returns the customer charge when known. */
  const finish = async (status: Outcome, errorCode?: string): Promise<number | undefined> => {
    if (closed) return undefined;
    closed = true;
    const now = performance.now();
    const u = finalUsage();
    d.attempt.durationMs = now - d.hrStart;
    clearTimeout(deadlineTimer);
    clearInterval(heartbeatTimer);
    // Running out of the request's own deadline, like a client disconnect, says nothing about the provider.
    d.attempt.status =
      status === "success" ? "success" : status === "client_disconnect" || errorCode === "deadline_exceeded" ? "cancelled" : "partial";
    if (status !== "success") d.attempt.ambiguous = true;
    if (errorCode) d.attempt.errorCode = errorCode;
    a.gate.end(endpoint, d.attempt, { usage: u, toolArgs: status === "success" ? toolArgs : undefined });
    if (status === "success") a.gate.router.pin(a.pinKey, endpoint.id);
    let settled: Settled = "deferred";
    try {
      settled = await a.close(status, u, errorCode, { endpoint, attemptId: d.attempt.attemptId, prior });
    } catch {
      // The stream must still end. Money is settled by the queued retry or the hold expiry.
      a.swallowed?.("stream_settle");
    }
    const charge = chargeOf(settled);
    try {
      await a.cleanup();
    } catch {
      // Cleanup must not change what the client receives.
    }
    const ttftMs = firstWriteAt === undefined ? undefined : firstWriteAt - a.hr0;
    // Time to first token not spent waiting on a provider: admission, routing, backoff, and the write path.
    const first = base.attempts.findIndex((at) => at.ttftMs !== undefined);
    const upstreamWaitMs = base.attempts.slice(0, first + 1).reduce((sum, at, i) => sum + (i === first ? at.ttftMs! : at.durationMs), 0);
    sink({
      ...base,
      endpointId: endpoint.id,
      provider: endpoint.provider,
      status,
      errorCode,
      finishReason,
      usage: totalUsage(),
      chargeMicro: charge,
      providerCostMicro: costOf(settled),
      durationMs: now - a.hr0,
      ttftMs,
      gatewayOverheadMs: ttftMs === undefined || first === -1 ? undefined : Math.max(0, ttftMs - upstreamWaitMs),
    });
    return charge;
  };

  const writeTail = (charge: number | undefined) => {
    if (req.stream_options?.include_usage) {
      emit({ ...common, object: "chat.completion.chunk", choices: [], usage: toOpenAIUsage(totalUsage(), charge) });
    }
    emit("[DONE]");
    try {
      ctl?.close();
    } catch {
      // The client side is already closed.
    }
  };

  const failStream = async (up: UpstreamError) => {
    finishReason = "error";
    const charge = await finish("partial", up.code);
    // OpenAI's own mid-stream error shape: SDKs raise on a frame with an `error` object.
    emit({ error: { message: `${endpoint.provider}: ${up.message}`, type: "api_error", code: up.code } });
    writeTail(charge);
  };

  /** Continues the answer on another endpoint after a mid-stream failure. True when the stream goes on. */
  const tryRecover = async (up: UpstreamError): Promise<boolean> => {
    if (!a.recover || prior || toolArgs.length || up.code === "deadline_exceeded" || Date.now() >= a.deadlineAt) return false;
    stopUpstream(d);
    let next: StreamDispatch;
    try {
      next = await a.recover(sentText, finalUsage().outputTokens);
    } catch {
      a.swallowed?.("stream_recover");
      return closed;
    }
    if (closed) {
      stopUpstream(next);
      Object.assign(next.attempt, { status: "cancelled", ambiguous: true, durationMs: performance.now() - next.hrStart });
      a.gate.end(next.endpoint, next.attempt);
      return true;
    }
    const u = finalUsage();
    Object.assign(d.attempt, { status: "partial", ambiguous: true, errorCode: up.code, durationMs: performance.now() - d.hrStart });
    a.gate.end(endpoint, d.attempt, { usage: u });
    prior = { attemptId: d.attempt.attemptId, endpoint, usage: u };
    d = next;
    endpoint = next.endpoint;
    common.provider = endpoint.provider;
    pending = [...next.buffered];
    usage = {};
    counted = undefined;
    outputText = "";
    countReq = { ...req, messages: [...req.messages, { role: "assistant", content: sentText }] };
    return true;
  };

  const hardCancel = async () => {
    abort.abort();
    stopUpstream(d);
    await finish("client_disconnect", "client_disconnect");
  };

  /** Reads upstream until one event is written or the stream ends. False when it switched to a continuation instead. */
  const step = async (): Promise<boolean> => {
    try {
      for (;;) {
        let item = pending.shift();
        if (!item) {
          const untilDeadline = a.deadlineAt - Date.now();
          const stall = endpoint.timeouts?.stallMs ?? a.gate.cfg.stallTimeoutMs;
          const cur = d;
          const next = await withTimeout(
            cur.rest.next(),
            Math.min(stall, untilDeadline),
            untilDeadline <= stall ? "deadline_exceeded" : "upstream_stream_stalled",
            () => cur.abort.abort(),
          );
          item = next.done ? { type: "done" } : next.value;
        }
        if (item.type === "usage") {
          Object.assign(usage, item.usage);
          continue;
        }
        if (item.type === "delta") {
          const delta: Record<string, unknown> = {};
          if (firstWriteAt === undefined) {
            firstWriteAt = performance.now();
            delta.role = "assistant";
          }
          if (item.content) {
            delta.content = item.content;
            outputText += item.content;
            sentText += item.content;
          }
          if (item.reasoning) {
            delta.reasoning = item.reasoning;
            outputText += item.reasoning;
          }
          if (item.toolCalls?.length) {
            delta.tool_calls = item.toolCalls.map((t) => {
              outputText += (t.name ?? "") + (t.arguments ?? "");
              toolArgs[t.index] = (toolArgs[t.index] ?? "") + (t.arguments ?? "");
              return {
                index: t.index,
                ...(t.id ? { id: t.id, type: "function" } : {}),
                function: { ...(t.name ? { name: t.name } : {}), ...(t.arguments !== undefined ? { arguments: t.arguments } : {}) },
              };
            });
          }
          chunk(delta, null, item.logprobs ? { logprobs: item.logprobs } : {});
          return true;
        }
        if (item.type === "finish") {
          finishReason = item.finishReason;
          nativeFinish = item.nativeFinishReason;
          continue;
        }
        finishReason ??= "stop";
        chunk({}, finishReason, { native_finish_reason: nativeFinish ?? finishReason });
        writeTail(await finish("success"));
        return true;
      }
    } catch (err) {
      if (closed) return true;
      if (abort.signal.aborted) {
        await finish("client_disconnect", "client_disconnect");
        try {
          ctl?.error(err);
        } catch {
          // The client side is already closed.
        }
        return true;
      }
      const up =
        err instanceof UpstreamError
          ? err
          : err instanceof TimeoutError
            ? new UpstreamError(endpoint.id, 504, err.code, err.message)
            : new UpstreamError(endpoint.id, 502, "upstream_stream_error", (err as Error).message);
      if (await tryRecover(up)) return false;
      await failStream(up);
      return true;
    }
  };

  // The total deadline must hold even when the client stops reading and pull() is never called again.
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      ctl = controller;
      deadlineTimer = setTimeout(
        () => {
          stopUpstream(d);
          void failStream(new UpstreamError(endpoint.id, 504, "deadline_exceeded", "request deadline exceeded"));
        },
        Math.max(0, a.deadlineAt - Date.now()),
      );
      // Keeps proxies and load balancers from closing a stream that is waiting on the provider.
      // Skipped while the client is not reading, so heartbeats never pile up in memory.
      heartbeatTimer = setInterval(
        () => {
          if (closed || !ctl || Date.now() - lastWriteAt < a.heartbeatMs || ctl.desiredSize! <= 0) return;
          try {
            ctl.enqueue(sseComment("keep-alive"));
            lastWriteAt = Date.now();
          } catch {
            // The stream is already closed.
          }
        },
        Math.max(10, Math.floor(a.heartbeatMs / 2)),
      );
    },
    async pull() {
      while (!(await step()));
    },
    async cancel() {
      ctl = undefined;
      if (closed) return;
      await hardCancel();
    },
  });
}
