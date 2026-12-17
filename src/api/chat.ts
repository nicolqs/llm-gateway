import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import type { AuthedKey } from "../auth.ts";
import type { Idempotency } from "../billing/idempotency.ts";
import type { Ledger } from "../billing/ledger.ts";
import { GatewayError } from "../errors.ts";
import { eligibleByModel, type ModelCandidates, requestedOutputTokens } from "../gateway/candidates.ts";
import { type AttemptRecord, type Dispatch, dispatch } from "../gateway/execute.ts";
import type { RequestRecord, RequestSink } from "../gateway/record.ts";
import { countInputTokens } from "../gateway/tokenizer.ts";
import { applyLocalGuardrails, type Moderator, moderate } from "../guardrails/index.ts";
import type { Limits, RateLimiter } from "../limits/ratelimit.ts";
import type { Report } from "../obs/logger.ts";
import type { Registry } from "../providers/registry.ts";
import { type Endpoint, emptyUsage, type Pricing, type Usage } from "../providers/types.ts";
import type { EndpointGate } from "../reliability/gate.ts";
import {
  type Admission,
  type AdmissionDeps,
  admitRate,
  beginIdempotency,
  checkIdempotencyKey,
  completeIdempotency,
  newAdmission,
  releaseHolds,
  reserveCredit,
  shedLowPriority,
  takeSlot,
} from "./admission.ts";
import { affinityKey, orderModels, rankCandidates, StickyModels } from "./route.ts";
import { type ChatRequest, ChatRequestSchema, requestedModels } from "./schema.ts";
import { billedAttempts, chargeOf, costOf, failBeforeOutput, fillMissingUsage, type Outcome, settle, toOpenAIUsage } from "./settle.ts";
import { type Served, sseResponse, streamBody } from "./stream.ts";

export interface ChatDeps {
  registry: Registry;
  gate: EndpointGate;
  ledger: Ledger;
  idempotency: Idempotency;
  limiter: RateLimiter;
  sink: RequestSink;
  /** Most requests one account may have running at once, so one tenant cannot take all provider capacity. */
  maxConcurrentPerAccount?: number;
  /** Load (0 to 1) at which low priority keys get 429 shed_low_priority. */
  shedLowPriorityAt?: number;
  /** Output tokens counted against TPM when the request sets no max_tokens. */
  defaultTpmOutputTokens?: number;
  /** An SSE comment is sent when a stream has been idle this long, so proxies keep the connection open. */
  heartbeatMs?: number;
  /** How long a model fallback stays in place for a session. */
  stickyModelTtlMs?: number;
  report: Report;
  moderator?: Moderator;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

function parseRequest(body: unknown): ChatRequest {
  const parsed = ChatRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const path = issue.path.join(".");
  if (issue.code === "unrecognized_keys") {
    const keys = issue.keys.map((k) => (path ? `${path}.${k}` : k));
    throw new GatewayError(400, "unsupported_parameter", `Unsupported parameter(s): ${keys.join(", ")}.`, { param: keys[0] });
  }
  throw new GatewayError(400, "invalid_request", `${path || "body"}: ${issue.message}`, { param: path || undefined });
}

type JsonDispatch = Extract<Dispatch, { kind: "json" }>;
type StreamDispatch = Extract<Dispatch, { kind: "stream" }>;
type Close = (outcome: Outcome, usage: Usage, errorCode?: string, served?: Served) => ReturnType<typeof settle>;

interface Shared {
  deps: ChatDeps;
  ad: AdmissionDeps;
  sticky: StickyModels;
  heartbeatMs: number;
}

/** Everything one request carries from parsing to the response. */
interface Turn {
  c: Context<AppEnv>;
  s: Shared;
  startedAt: number;
  hr0: number;
  requestId: string;
  key: AuthedKey;
  body: unknown;
  req: ChatRequest;
  askedModels: string[];
  models: string[];
  stickyKey?: string;
  adm: Admission;
  attempts: AttemptRecord[];
  base: Omit<RequestRecord, "status" | "durationMs">;
  deadlineAt: number;
  skipped: { endpoint: string; reason: string }[];
  abort: AbortController;
  onClientAbort: () => void;
  pricingAt: Map<string, Pricing>;
  ranked: Endpoint[];
  rateHeaders: Record<string, string>;
}

export function chatHandler(deps: ChatDeps) {
  const s: Shared = {
    deps,
    ad: {
      ledger: deps.ledger,
      idempotency: deps.idempotency,
      limiter: deps.limiter,
      running: new Map<string, number>(),
      maxPerAccount: deps.maxConcurrentPerAccount ?? 200,
      defaultTpmOut: deps.defaultTpmOutputTokens ?? 512,
      shedAt: deps.shedLowPriorityAt ?? 0.8,
      swallowed: (site) => deps.report("swallowed_error", { site }),
    },
    sticky: new StickyModels(deps.stickyModelTtlMs ?? 30 * 60_000),
    heartbeatMs: deps.heartbeatMs ?? 15_000,
  };
  return async (c: Context<AppEnv>): Promise<Response> => {
    const t = await readTurn(c, s);
    const d = await admitAndDispatch(t);
    if (d instanceof Response) return d;
    t.base.model = d.endpoint.model;
    if (t.stickyKey && t.askedModels.length > 1) s.sticky.set(t.stickyKey, d.endpoint.model);
    const close = settler(t, d);
    return d.kind === "json" ? respondJson(t, d, close) : respondStream(t, d, close);
  };
}

async function readTurn(c: Context<AppEnv>, s: Shared): Promise<Turn> {
  const { deps } = s;
  const startedAt = Date.now();
  const hr0 = performance.now();
  const requestId = c.get("requestId");
  const key = c.get("key");
  let body: unknown;
  try {
    const text = await c.req.text();
    c.get("body").shrink(text.length);
    body = JSON.parse(text);
  } catch {
    throw new GatewayError(400, "invalid_json", "Request body is not valid JSON.");
  }
  const req = key.guardrails
    ? applyLocalGuardrails(parseRequest(body), key.guardrails, { report: (rule, action) => deps.report("guardrail", { rule, action }) })
    : parseRequest(body);
  const askedModels = requestedModels(req);
  // A model fallback sticks only to an explicit session, so unrelated requests are never moved off the first model.
  const stickyKey = req.session_id ? `${key.accountId}:${req.session_id}` : undefined;
  const idemKey = c.req.header("idempotency-key");
  checkIdempotencyKey(idemKey);
  const { gate } = deps;
  const askedHeader = c.req.header("x-request-timeout-ms");
  const asked = askedHeader === undefined ? undefined : Number(askedHeader);
  if (asked !== undefined && !(asked >= gate.cfg.minRequestTimeoutMs)) {
    throw new GatewayError(
      400,
      "invalid_request_timeout",
      `X-Request-Timeout-Ms must be a number of at least ${gate.cfg.minRequestTimeoutMs}.`,
    );
  }
  const limits: Limits = {
    rpm: key.rpmLimit,
    tpm: key.tpmLimit,
    accountId: key.accountId,
    accountRpm: key.accountRpmLimit,
    accountTpm: key.accountTpmLimit,
  };
  const attempts: AttemptRecord[] = [];
  const abort = new AbortController();
  return {
    c,
    s,
    startedAt,
    hr0,
    requestId,
    key,
    body,
    req,
    askedModels,
    models: orderModels(s.sticky, stickyKey, askedModels),
    stickyKey,
    adm: newAdmission(key.accountId, key.id, limits, idemKey, requestId, !(req.provider?.zdr || key.zdrOnly)),
    attempts,
    base: {
      requestId,
      accountId: key.accountId,
      apiKeyId: key.id,
      model: askedModels[0]!,
      stream: Boolean(req.stream),
      attempts,
      startedAt,
    },
    deadlineAt: startedAt + Math.min(asked ?? Infinity, gate.cfg.totalDeadlineMs),
    skipped: [],
    abort,
    onClientAbort: () => abort.abort(),
    pricingAt: new Map(),
    ranked: [],
    rateHeaders: {},
  };
}

/** Admission (idempotency, shedding, rate limits, credit hold), then the first attempts. Returns a replayed response when the key already has one. */
async function admitAndDispatch(t: Turn): Promise<Dispatch | Response> {
  const { c, s, req, key, adm, requestId } = t;
  const { deps, ad } = s;
  const { gate } = deps;
  const primary = t.askedModels[0]!;
  try {
    const groups: ModelCandidates[] = eligibleByModel(deps.registry, req, t.models, {
      zdrOnly: key.zdrOnly,
      denyDataCollection: key.denyDataCollection,
    });
    const eligible = groups.flatMap((g) => g.eligible);
    t.pricingAt = new Map(eligible.map((e) => [e.id, e.pricing]));
    const replay = await beginIdempotency(ad, adm, t.body, requestId);
    if (replay) return replay;
    shedLowPriority(ad, adm, key.priority, eligible, gate.limiter);
    takeSlot(ad, adm);
    const estInput = await admitRate(ad, adm, req, t.rateHeaders);
    if (key.guardrails?.moderation)
      await moderate(req, key.guardrails, {
        moderator: deps.moderator,
        report: (rule, action) => deps.report("guardrail", { rule, action }),
      });
    await reserveCredit(ad, adm, { requestId, clientRequestId: c.get("clientRequestId"), model: primary, req, estInput, eligible });

    const { candidates, routing } = rankCandidates(gate.router, groups, req, key.accountId);
    t.ranked = candidates;
    t.base.routing = t.models.length > 1 ? { ...routing!, models: groups.map((g) => g.model) } : routing;
    c.req.raw.signal.addEventListener("abort", t.onClientAbort);
    if (c.req.raw.signal.aborted) throw new GatewayError(499, "client_closed_request", "Client closed the request.");
    return await dispatchTo(t, candidates, gate.cfg.maxAttempts + groups.length - 1);
  } catch (err) {
    c.req.raw.signal.removeEventListener("abort", t.onClientAbort);
    const code = err instanceof GatewayError ? err.code : "internal_error";
    const cut = t.attempts.at(-1);
    const charged = cut?.errorCode === "client_disconnect" ? await settleCut(t, cut) : undefined;
    if (!charged) await failBeforeOutput(ad, adm, requestId, billedAttempts(t.attempts, t.pricingAt), code);
    deps.sink({
      ...t.base,
      ...charged,
      status: code === "client_closed_request" ? "client_disconnect" : "failed",
      errorCode: code,
      durationMs: Date.now() - t.startedAt,
    });
    throw err;
  }
}

/** The client left while a provider was working. The provider bills the prompt, so the client pays for it too. */
async function settleCut(t: Turn, cut: AttemptRecord): Promise<Partial<RequestRecord>> {
  const { ad } = t.s;
  const endpoint = t.ranked.find((e) => e.id === cut.endpointId)!;
  const usage: Usage = { ...emptyUsage(), inputTokens: countInputTokens(endpoint, t.req), estimated: true };
  const done: Partial<RequestRecord> = { endpointId: endpoint.id, provider: endpoint.provider, usage };
  try {
    const settled = await settle(
      ad,
      t.adm,
      {
        requestId: t.requestId,
        endpoint,
        pricing: t.pricingAt.get(endpoint.id)!,
        attempts: billedAttempts(t.attempts, t.pricingAt),
        servedAttemptId: cut.attemptId,
      },
      "client_disconnect",
      usage,
      "client_disconnect",
    );
    t.adm.tpmHeld = 0;
    await releaseHolds(ad, t.adm);
    return { ...done, chargeMicro: chargeOf(settled), providerCostMicro: costOf(settled) };
  } catch {
    // The hold expires by itself, and a stale idempotency key is detected on its next use.
    ad.swallowed?.("settle_cut");
    return done;
  }
}

const dispatchTo = (t: Turn, candidates: Endpoint[], maxAttempts: number, continuation?: string, req = t.req) =>
  dispatch(candidates, req, {
    requestId: t.requestId,
    signal: t.abort.signal,
    attempts: t.attempts,
    deadlineAt: t.deadlineAt,
    gate: t.s.deps.gate,
    skipped: t.skipped,
    maxAttempts,
    env: t.s.deps.env,
    fetch: t.s.deps.fetch,
    continuation,
  });

function settler(t: Turn, d: Dispatch): Close {
  return (outcome, usage, errorCode, served) => {
    const endpoint = served?.endpoint ?? d.endpoint;
    return settle(
      t.s.ad,
      t.adm,
      {
        requestId: t.requestId,
        endpoint,
        pricing: t.pricingAt.get(endpoint.id)!,
        attempts: billedAttempts(t.attempts, t.pricingAt),
        servedAttemptId: served?.attemptId,
        prior: served?.prior && {
          attemptId: served.prior.attemptId,
          pricing: t.pricingAt.get(served.prior.endpoint.id)!,
          usage: served.prior.usage,
        },
      },
      outcome,
      usage,
      errorCode,
    );
  };
}

const commonOf = (t: Turn, d: Dispatch) => ({
  id: `gen-${t.requestId}`,
  created: Math.floor(t.startedAt / 1000),
  model: d.endpoint.model,
  provider: d.endpoint.provider,
});

async function respondJson(t: Turn, d: JsonDispatch, close: Close): Promise<Response> {
  const { deps } = t.s;
  t.c.req.raw.signal.removeEventListener("abort", t.onClientAbort);
  const { completion } = d;
  try {
    fillMissingUsage(d.endpoint, t.req, completion);
    deps.gate.end(d.endpoint, d.attempt, { usage: completion.usage, toolArgs: completion.toolCalls.map((x) => x.function.arguments) });
    deps.gate.router.pin(affinityKey(t.key.accountId, d.endpoint.model, t.req), d.endpoint.id);
  } catch {
    // Bookkeeping must never skip the settle below: the provider already did the work.
    deps.report("swallowed_error", { site: "json_bookkeeping" });
  }
  const settled = await close("success", completion.usage);
  const payload = JSON.stringify({
    ...commonOf(t, d),
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: completion.content,
          ...(completion.reasoning ? { reasoning: completion.reasoning } : {}),
          ...(completion.toolCalls.length ? { tool_calls: completion.toolCalls } : {}),
        },
        logprobs: completion.logprobs ?? null,
        finish_reason: completion.finishReason,
        native_finish_reason: completion.nativeFinishReason,
      },
    ],
    usage: toOpenAIUsage(completion.usage, chargeOf(settled)),
  });
  await completeIdempotency(t.s.ad, t.adm, payload);
  deps.sink({
    ...t.base,
    endpointId: d.endpoint.id,
    provider: d.endpoint.provider,
    status: "success",
    finishReason: completion.finishReason,
    usage: completion.usage,
    chargeMicro: chargeOf(settled),
    providerCostMicro: costOf(settled),
    durationMs: performance.now() - t.hr0,
  });
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "application/json", "x-request-id": t.requestId, ...t.rateHeaders },
  });
}

function respondStream(t: Turn, d: StreamDispatch, close: Close): Response {
  const { c, s, req, requestId } = t;
  const { deps } = s;
  const failed = d.endpoint;
  const body = c.get("body");
  body.streaming = true;
  const stream = streamBody({
    swallowed: s.ad.swallowed,
    recover: req.stream_recovery
      ? async (sentText, sentTokens) => {
          const left = Math.max(1, requestedOutputTokens(req, failed) - sentTokens);
          const next = await dispatchTo(
            t,
            t.ranked.filter((e) => e.model === failed.model && e.id !== failed.id),
            1,
            sentText,
            { ...req, max_tokens: undefined, max_completion_tokens: left },
          );
          /* v8 ignore next -- a streaming request always gets a stream dispatch */
          if (next.kind !== "stream") throw new Error("continuation did not stream");
          return next;
        }
      : undefined,
    d,
    req,
    common: commonOf(t, d),
    base: t.base,
    hr0: t.hr0,
    abort: t.abort,
    sink: deps.sink,
    gate: deps.gate,
    pinKey: affinityKey(t.key.accountId, d.endpoint.model, req),
    deadlineAt: t.deadlineAt,
    heartbeatMs: s.heartbeatMs,
    close: (outcome, usage, errorCode, served) => close(outcome, usage, errorCode, served),
    cleanup: async () => {
      body.release();
      c.req.raw.signal.removeEventListener("abort", t.onClientAbort);
      await completeIdempotency(s.ad, t.adm, null);
    },
  });
  return sseResponse(stream, requestId, t.rateHeaders);
}
