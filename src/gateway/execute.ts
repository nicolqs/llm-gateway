import { randomUUID } from "node:crypto";
import type { ChatRequest } from "../api/schema.ts";
import { GatewayError, UpstreamError } from "../errors.ts";
import { callUpstream } from "../providers/call.ts";
import type { Completion, Endpoint, StreamItem } from "../providers/types.ts";
import type { EndpointGate } from "../reliability/gate.ts";
import { backoffMs, sleep, TimeoutError, withTimeout } from "../reliability/retry.ts";

export interface AttemptRecord {
  attemptId: string;
  endpointId: string;
  provider: string;
  startedAt: number;
  durationMs: number;
  /** rejected: the provider refused the request itself (400, 413, 422). timeout: no answer in time. */
  status: "success" | "failed" | "partial" | "cancelled" | "rejected" | "timeout";
  httpStatus?: number;
  errorCode?: string;
  errorMessage?: string;
  retryAfterMs?: number;
  ttftMs?: number;
  /** The provider may have done billable work we did not see the result of. */
  ambiguous?: boolean;
  /** Breaker permit this attempt holds. */
  permit?: "normal" | "probe";
}

export type Dispatch =
  | { kind: "json"; endpoint: Endpoint; attempt: AttemptRecord; completion: Completion }
  | {
      kind: "stream";
      endpoint: Endpoint;
      attempt: AttemptRecord;
      /** Items read before the commit point, first token included. */
      buffered: StreamItem[];
      rest: AsyncGenerator<StreamItem>;
      /** Cancels the upstream request of this attempt. */
      abort: AbortController;
      /** performance.now() when the attempt started. */
      hrStart: number;
    };

export interface ExecuteContext {
  requestId: string;
  signal: AbortSignal;
  attempts: AttemptRecord[];
  deadlineAt: number;
  gate: EndpointGate;
  skipped: { endpoint: string; reason: string }[];
  /** Overrides the configured attempt limit, e.g. one extra attempt per fallback model. */
  maxAttempts?: number;
  env?: Record<string, string | undefined>;
  /** Sends upstream requests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Text already sent to the client: the request asks the provider to continue it. */
  continuation?: string;
}

function isToken(item: StreamItem): boolean {
  return item.type === "delta" && Boolean(item.content || item.reasoning || item.toolCalls?.length);
}

const AMBIGUOUS_CODES = new Set([
  "upstream_timeout",
  "first_token_timeout",
  "upstream_unreachable",
  "upstream_stream_truncated",
  "upstream_stream_error",
  "upstream_invalid_response",
  "deadline_exceeded",
]);

/**
 * Runs attempts until one produces output. Failover and retries happen only here,
 * before any byte reaches the client. A stream is returned once its first token
 * (or its clean end) has been read.
 */
export async function dispatch(candidates: Endpoint[], req: ChatRequest, ctx: ExecuteContext): Promise<Dispatch> {
  const { gate } = ctx;
  const cfg = gate.cfg;
  const failures: UpstreamError[] = [];
  const retryable = new Set(candidates.map((c) => c.id));
  let queue = [...candidates];
  let attemptNo = 0;
  let attemptsAtRefill = -1;
  let stop: string | undefined;
  const budgetKey = candidates[0]?.model ?? "";
  gate.retryBudget.onRequest(budgetKey);

  const maxAttempts = ctx.maxAttempts ?? cfg.maxAttempts;
  while (attemptNo < maxAttempts) {
    if (Date.now() >= ctx.deadlineAt) {
      stop = "deadline_exceeded";
      break;
    }
    if (queue.length === 0) {
      queue = candidates.filter((c) => retryable.has(c.id) && !gate.breaker.isBlocked(c.id));
      if (queue.length === 0 || attemptNo === attemptsAtRefill) break;
      attemptsAtRefill = attemptNo;
    }

    if (attemptNo > 0) {
      if (!gate.retryBudget.tryRetry(budgetKey)) {
        stop = "retry_budget_exhausted";
        break;
      }
      const wait = Math.min(backoffMs(attemptNo, cfg.backoffBaseMs, cfg.backoffCapMs, gate.rng), ctx.deadlineAt - Date.now());
      if (wait > 0) await sleep(wait);
      if (ctx.signal.aborted) throw new GatewayError(499, "client_closed_request", "Client closed the request.");
    }

    let ep: Endpoint | undefined;
    let permit: "normal" | "probe" = "normal";
    while (queue.length) {
      const next = queue.shift()!;
      const begun = gate.tryBegin(next);
      if (begun.ok) {
        ep = next;
        permit = begun.permit;
        break;
      }
      ctx.skipped.push({ endpoint: next.id, reason: begun.reason });
    }
    if (!ep) continue;

    attemptNo++;
    const attempt: AttemptRecord = {
      attemptId: `att_${randomUUID()}`,
      endpointId: ep.id,
      provider: ep.provider,
      startedAt: Date.now(),
      durationMs: 0,
      status: "failed",
      permit,
    };
    const hrStart = performance.now();
    ctx.attempts.push(attempt);
    const abort = new AbortController();
    const onClientAbort = () => abort.abort();
    ctx.signal.addEventListener("abort", onClientAbort);
    if (ctx.signal.aborted) abort.abort();
    const configured = req.stream
      ? (ep.timeouts?.firstTokenMs ?? cfg.firstTokenDeadlineMs)
      : (ep.timeouts?.attemptMs ?? cfg.attemptTimeoutMs);
    const untilDeadline = ctx.deadlineAt - attempt.startedAt;
    // When the request's own deadline is the tighter limit, running out of time is not the provider's fault.
    const cutByDeadline = untilDeadline < configured;
    const budget = Math.min(configured, untilDeadline);
    const timeoutCode = cutByDeadline ? "deadline_exceeded" : req.stream ? "first_token_timeout" : "upstream_timeout";

    try {
      const result = await withTimeout(
        (async (): Promise<Dispatch> => {
          const up = await callUpstream(ep, req, {
            signal: abort.signal,
            attemptId: attempt.attemptId,
            env: ctx.env,
            fetch: ctx.fetch,
            continuation: ctx.continuation,
          });
          if (up.kind === "json") return { kind: "json", endpoint: ep, attempt, completion: up.completion };
          const buffered: StreamItem[] = [];
          for (;;) {
            const { value, done } = await up.items.next();
            /* v8 ignore next -- decode() always yields a done item before it returns */
            if (done) break;
            buffered.push(value);
            if (isToken(value) || value.type === "done") break;
          }
          return { kind: "stream", endpoint: ep, attempt, buffered, rest: up.items, abort, hrStart };
        })(),
        budget,
        timeoutCode,
        () => abort.abort(),
      );
      attempt.httpStatus = 200;
      if (result.kind === "json") {
        attempt.status = "success";
        attempt.durationMs = performance.now() - hrStart;
        ctx.signal.removeEventListener("abort", onClientAbort);
      } else {
        attempt.ttftMs = performance.now() - hrStart;
        if (permit === "probe") {
          // The first token proves recovery. Waiting for the end of a long stream would refuse all other traffic.
          gate.breaker.record(ep.id, "success", { permit });
          attempt.permit = "normal";
        }
      }
      return result;
    } catch (err) {
      ctx.signal.removeEventListener("abort", onClientAbort);
      attempt.durationMs = performance.now() - hrStart;
      if (ctx.signal.aborted) {
        attempt.status = "cancelled";
        attempt.errorCode = "client_disconnect";
        attempt.ambiguous = true;
        gate.end(ep, attempt);
        throw new GatewayError(499, "client_closed_request", "Client closed the request.");
      }
      const up =
        err instanceof UpstreamError
          ? err
          : err instanceof TimeoutError
            ? new UpstreamError(ep.id, 504, err.code, err.message)
            : new UpstreamError(ep.id, 502, "upstream_error", (err as Error).message);
      attempt.httpStatus = up.status;
      attempt.errorCode = up.code;
      attempt.errorMessage = up.message;
      attempt.retryAfterMs = up.retryAfterMs;
      attempt.status = err instanceof TimeoutError ? (cutByDeadline ? "cancelled" : "timeout") : up.retryable ? "failed" : "rejected";
      if (AMBIGUOUS_CODES.has(up.code)) attempt.ambiguous = true;
      gate.end(ep, attempt);
      if (err instanceof TimeoutError && cutByDeadline) {
        stop = "deadline_exceeded";
        break;
      }
      if (!up.retryable) {
        throw new GatewayError(up.status, "upstream_rejected_request", `${ep.provider}: ${up.message}`, {
          metadata: { provider: ep.provider, upstream_code: up.code },
        });
      }
      // After a timeout the provider may still bill the work, so it is not sent to the same endpoint again.
      if (up.status === 401 || up.status === 403 || up.status === 404 || err instanceof TimeoutError) retryable.delete(ep.id);
      failures.push(up);
    }
  }

  const summary = ctx.attempts.map((a) => ({ provider: a.provider, status: a.httpStatus, code: a.errorCode }));
  const metadata = { attempts: summary, skipped: ctx.skipped, ...(stop ? { stopped: stop } : {}) };
  if (stop === "deadline_exceeded" || (failures.length > 0 && failures.every((f) => f.status === 504) && Date.now() >= ctx.deadlineAt)) {
    throw new GatewayError(504, "deadline_exceeded", "The request deadline passed before any provider produced output.", {
      type: "api_error",
      metadata,
    });
  }
  if (failures.length === 0) {
    const waits = candidates.map((c) => gate.breaker.retryInMs(c.id)).filter((w) => w > 0);
    const capacityOnly = ctx.skipped.length > 0 && ctx.skipped.every((s) => s.reason === "at_capacity");
    throw new GatewayError(
      capacityOnly ? 429 : 503,
      capacityOnly ? "gateway_at_capacity" : "no_available_endpoint",
      capacityOnly
        ? "All eligible providers are at their concurrency limit."
        : `No endpoint for "${req.model}" is accepting traffic right now.`,
      {
        type: capacityOnly ? "rate_limit_error" : "api_error",
        retryAfterSec: Math.max(1, Math.ceil((waits.length ? Math.min(...waits) : 1000) / 1000)),
        metadata,
      },
    );
  }
  if (failures.every((f) => f.status === 429)) {
    const waits = failures.map((f) => f.retryAfterMs ?? 1000);
    throw new GatewayError(429, "upstream_rate_limited", "All eligible providers are rate limited.", {
      retryAfterSec: Math.ceil(Math.min(...waits) / 1000),
      metadata,
    });
  }
  throw new GatewayError(502, "all_providers_failed", "All eligible providers failed before producing output.", {
    type: "api_error",
    metadata,
  });
}
