import { Hono } from "hono";
import { mulberry32 } from "./rng.ts";

export interface Profile {
  ttftMs: number;
  tokensPerSec: number;
  outputTokens: number;
  errorRate: number;
  rateLimitRate: number;
  retryAfterSec: number;
  down: boolean;
  /** Fail this many upcoming requests with a 500, then behave normally. */
  failFirst: number;
  stallAfterTokens: number | null;
  disconnectAfterTokens: number | null;
  errorAfterTokens: number | null;
  maxConcurrency: number | null;
  badToolCallRate: number;
  cachedFraction: number;
  omitUsage: boolean;
  /** OpenAI format: end the stream after the finish chunk, without the [DONE] line. */
  omitDone: boolean;
  /** Send response headers together with the first token instead of at once. */
  headersWithFirstToken: boolean;
  /** Output words are `${wordPrefix}0 `, `${wordPrefix}1 `, ... */
  wordPrefix: string;
}

export interface InvoiceLine {
  attemptId: string | null;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  completed: boolean;
}

const DEFAULT: Profile = {
  ttftMs: 5,
  tokensPerSec: 2000,
  outputTokens: 12,
  errorRate: 0,
  rateLimitRate: 0,
  retryAfterSec: 1,
  down: false,
  failFirst: 0,
  stallAfterTokens: null,
  disconnectAfterTokens: null,
  errorAfterTokens: null,
  maxConcurrency: null,
  badToolCallRate: 0,
  cachedFraction: 0,
  omitUsage: false,
  omitDone: false,
  headersWithFirstToken: false,
  wordPrefix: "w",
};

interface MockBody {
  model: string;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  logprobs?: boolean;
  temperature?: number;
  top_p?: number;
  messages?: unknown;
  tools?: unknown[];
  max_tokens?: number;
  max_completion_tokens?: number;
  tool_choice?: unknown;
}

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

interface ProviderState {
  profile: Profile;
  rng: () => number;
  active: number;
  peakActive: number;
  requests: number;
  cancelled: number;
  invoice: InvoiceLine[];
  lastBody: unknown;
  lastHeaders: Record<string, string>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const enc = new TextEncoder();

interface Plan {
  words: string[];
  toolCall: { id: string; name: string; arguments: string } | null;
  inputTokens: number;
  cachedInputTokens: number;
}

export function createMockProvider(seed = 1, defaults: Partial<Profile> = {}) {
  const states = new Map<string, ProviderState>();
  const state = (name: string): ProviderState => {
    let s = states.get(name);
    if (!s) {
      s = {
        profile: { ...DEFAULT, ...defaults },
        rng: mulberry32(seed ^ hash(name)),
        active: 0,
        peakActive: 0,
        requests: 0,
        cancelled: 0,
        invoice: [],
        lastBody: null,
        lastHeaders: {},
      };
      states.set(name, s);
    }
    return s;
  };

  const plan = (s: ProviderState, body: MockBody, toolName: (t: unknown) => string): Plan => {
    const inputTokens = Math.ceil(JSON.stringify(body.messages ?? []).length / 4);
    const max = body.max_completion_tokens ?? body.max_tokens ?? Infinity;
    const n = Math.min(s.profile.outputTokens, max);
    const wantsTool = Boolean(body.tools?.length) && JSON.stringify(body.messages).includes("[tool]") && body.tool_choice !== "none";
    return {
      words: wantsTool ? [] : Array.from({ length: n }, (_, i) => `${s.profile.wordPrefix}${i} `),
      toolCall: wantsTool
        ? {
            id: `call_${s.requests}`,
            name: toolName(body.tools![0]),
            arguments: s.rng() < s.profile.badToolCallRate ? '{"q": ' : '{"q":"x"}',
          }
        : null,
      inputTokens,
      cachedInputTokens: Math.floor(inputTokens * s.profile.cachedFraction),
    };
  };

  /** Returns an error response when the profile says this request fails before any output. */
  const gate = (s: ProviderState, wire: "openai" | "anthropic"): Response | null => {
    const p = s.profile;
    const err = (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
      new Response(
        JSON.stringify(wire === "openai" ? { error: { message, type, code: type } } : { type: "error", error: { type, message } }),
        { status, headers: { "content-type": "application/json", ...headers } },
      );
    if (p.failFirst > 0) {
      p.failFirst--;
      return err(500, wire === "openai" ? "server_error" : "api_error", "simulated transient error");
    }
    if (p.down) return err(503, wire === "openai" ? "server_error" : "api_error", "simulated outage");
    if (p.maxConcurrency !== null && s.active >= p.maxConcurrency) {
      return err(429, "rate_limit_error", "simulated capacity limit", { "retry-after": String(p.retryAfterSec) });
    }
    const r = s.rng();
    if (r < p.rateLimitRate) return err(429, "rate_limit_error", "simulated rate limit", { "retry-after": String(p.retryAfterSec) });
    if (r < p.rateLimitRate + p.errorRate) return err(500, wire === "openai" ? "server_error" : "api_error", "simulated server error");
    return null;
  };

  const run = (
    s: ProviderState,
    c: { req: { header(name: string): string | undefined } },
    model: string,
    pl: Plan,
    stream: boolean,
    render: {
      json(outputTokens: number): unknown;
      open(): string[];
      token(word: string, i: number): string[];
      tool(tc: NonNullable<Plan["toolCall"]>): string[];
      close(outputTokens: number): string[];
      error(): string[];
    },
  ): Response | Promise<Response> => {
    const p = s.profile;
    const line: InvoiceLine = {
      attemptId: c.req.header("x-gateway-attempt-id") ?? null,
      model,
      inputTokens: pl.inputTokens,
      cachedInputTokens: pl.cachedInputTokens,
      outputTokens: 0,
      completed: false,
    };
    s.invoice.push(line);
    s.active++;
    s.peakActive = Math.max(s.peakActive, s.active);
    const total = pl.words.length + (pl.toolCall ? 1 : 0);

    if (!stream) {
      return (async () => {
        await sleep(p.ttftMs + (total / p.tokensPerSec) * 1000);
        s.active--;
        line.outputTokens = total;
        line.completed = true;
        return new Response(JSON.stringify(render.json(total)), { headers: { "content-type": "application/json" } });
      })();
    }

    let cancelled = false;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        s.active--;
      }
    };
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (frames: string[]) => {
          for (const f of frames) controller.enqueue(enc.encode(f));
        };
        try {
          if (!p.headersWithFirstToken) await sleep(p.ttftMs);
          if (cancelled) return;
          write(render.open());
          const gap = 1000 / p.tokensPerSec;
          for (let i = 0; i < total; i++) {
            if (cancelled) return;
            if (p.stallAfterTokens !== null && i >= p.stallAfterTokens) {
              while (!cancelled) await sleep(20);
              return;
            }
            if (p.disconnectAfterTokens !== null && i >= p.disconnectAfterTokens) {
              await sleep(10);
              release();
              controller.error(new Error("simulated disconnect"));
              return;
            }
            if (p.errorAfterTokens !== null && i >= p.errorAfterTokens) {
              await sleep(10);
              write(render.error());
              release();
              controller.close();
              return;
            }
            write(pl.toolCall ? render.tool(pl.toolCall) : render.token(pl.words[i]!, i));
            line.outputTokens = i + 1;
            if (gap >= 1) await sleep(gap);
          }
          if (cancelled) return;
          if (p.disconnectAfterTokens !== null && total >= p.disconnectAfterTokens) {
            await sleep(10);
            release();
            controller.error(new Error("simulated disconnect"));
            return;
          }
          write(render.close(total));
          line.completed = true;
          release();
          controller.close();
        } catch {
          release();
        }
      },
      cancel() {
        cancelled = true;
        s.cancelled++;
        release();
      },
    });
    const response = new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    return p.headersWithFirstToken ? sleep(p.ttftMs).then(() => response) : response;
  };

  const app = new Hono();

  app.put("/_control/:provider", async (c) => {
    const s = state(c.req.param("provider"));
    Object.assign(s.profile, await c.req.json());
    return c.json(s.profile);
  });
  app.post("/_reset", (c) => {
    states.clear();
    return c.json({ ok: true });
  });
  app.get("/_stats/:provider", (c) => {
    const s = state(c.req.param("provider"));
    return c.json({
      requests: s.requests,
      active: s.active,
      cancelled: s.cancelled,
      invoice: s.invoice,
      lastBody: s.lastBody,
      lastHeaders: s.lastHeaders,
    });
  });

  app.post("/:provider/v1/chat/completions", async (c) => {
    const s = state(c.req.param("provider"));
    const body = await c.req.json<MockBody>();
    s.requests++;
    s.lastBody = body;
    s.lastHeaders = Object.fromEntries(c.req.raw.headers);
    const blocked = gate(s, "openai");
    if (blocked) return blocked;
    const pl = plan(s, body, (t) => (t as { function: { name: string } }).function.name);
    const id = `chatcmpl-mock-${s.requests}`;
    const usage = (out: number) => ({
      prompt_tokens: pl.inputTokens,
      completion_tokens: out,
      total_tokens: pl.inputTokens + out,
      prompt_tokens_details: { cached_tokens: pl.cachedInputTokens },
    });
    const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const lp = (text: string) =>
      body.logprobs ? { logprobs: { content: [{ token: text, logprob: -0.1, bytes: null, top_logprobs: [] }] } } : {};
    const ch = (delta: unknown, finish: string | null = null, extra: object = {}) =>
      frame({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish, ...extra }] });
    const finish = pl.toolCall ? "tool_calls" : pl.words.length < s.profile.outputTokens ? "length" : "stop";
    return run(s, c, body.model, pl, Boolean(body.stream), {
      json: (out) => ({
        id,
        object: "chat.completion",
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: pl.toolCall ? null : pl.words.join(""),
              ...(pl.toolCall
                ? {
                    tool_calls: [
                      { id: pl.toolCall.id, type: "function", function: { name: pl.toolCall.name, arguments: pl.toolCall.arguments } },
                    ],
                  }
                : {}),
            },
            finish_reason: finish,
            ...lp(pl.words.join("")),
          },
        ],
        ...(s.profile.omitUsage ? {} : { usage: usage(out) }),
      }),
      open: () => [ch({ role: "assistant", content: "" })],
      token: (w) => [ch({ content: w }, null, lp(w))],
      tool: (tc) => [
        ch({ tool_calls: [{ index: 0, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] }),
        ch({ tool_calls: [{ index: 0, function: { arguments: tc.arguments } }] }),
      ],
      close: (out) => [
        ch({}, finish),
        ...(body.stream_options?.include_usage && !s.profile.omitUsage
          ? [frame({ id, object: "chat.completion.chunk", model: body.model, choices: [], usage: usage(out) })]
          : []),
        ...(s.profile.omitDone ? [] : ["data: [DONE]\n\n"]),
      ],
      error: () => [frame({ error: { message: "simulated mid-stream error", code: "server_error" } })],
    });
  });

  app.post("/:provider/v1/messages", async (c) => {
    const s = state(c.req.param("provider"));
    const body = await c.req.json<MockBody>();
    s.requests++;
    s.lastBody = body;
    s.lastHeaders = Object.fromEntries(c.req.raw.headers);
    if (!c.req.header("anthropic-version")) {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "anthropic-version header is required" } }, 400);
    }
    if (c.req.header("anthropic-version") === "2026-10-21" && (body.temperature !== undefined || body.top_p !== undefined)) {
      return c.json(
        { type: "error", error: { type: "invalid_request_error", message: "temperature and top_p are not supported on this API version" } },
        400,
      );
    }
    const blocked = gate(s, "anthropic");
    if (blocked) return blocked;
    const pl = plan(s, body, (t) => (t as { name: string }).name);
    const id = `msg_mock_${s.requests}`;
    const stop = pl.toolCall ? "tool_use" : pl.words.length < s.profile.outputTokens ? "max_tokens" : "end_turn";
    const inUsage = {
      input_tokens: pl.inputTokens - pl.cachedInputTokens,
      cache_read_input_tokens: pl.cachedInputTokens,
      cache_creation_input_tokens: 0,
    };
    const frame = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    return run(s, c, body.model, pl, Boolean(body.stream), {
      json: (out) => ({
        id,
        type: "message",
        role: "assistant",
        model: body.model,
        content: pl.toolCall
          ? [
              {
                type: "tool_use",
                id: pl.toolCall.id,
                name: pl.toolCall.name,
                input: JSON.parse(pl.toolCall.arguments.endsWith("}") ? pl.toolCall.arguments : "{}"),
              },
            ]
          : [{ type: "text", text: pl.words.join("") }],
        stop_reason: stop,
        usage: { ...inUsage, output_tokens: out },
      }),
      open: () => [
        frame({
          type: "message_start",
          message: { id, type: "message", role: "assistant", model: body.model, content: [], usage: { ...inUsage, output_tokens: 0 } },
        } as never),
        ...(pl.toolCall ? [] : [frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never)]),
      ],
      token: (w) => [frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: w } } as never)],
      tool: (tc) => [
        frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} } } as never),
        frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: tc.arguments } } as never),
      ],
      close: (out) => [
        frame({ type: "content_block_stop", index: 0 } as never),
        frame({
          type: "message_delta",
          delta: { stop_reason: stop },
          usage: s.profile.omitUsage ? undefined : { output_tokens: out },
        } as never),
        frame({ type: "message_stop" }),
      ],
      error: () => [frame({ type: "error", error: { type: "overloaded_error", message: "simulated mid-stream error" } } as never)],
    });
  });

  return { app, state, reset: () => states.clear() };
}
