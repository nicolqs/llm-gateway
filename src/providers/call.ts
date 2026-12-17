import type { ChatRequest } from "../api/schema.ts";
import { UpstreamError } from "../errors.ts";
import { parseSse } from "../streaming/sse.ts";
import { getAdapter } from "./registry.ts";
import type { Completion, Endpoint, StreamItem } from "./types.ts";

export type UpstreamResult = { kind: "json"; completion: Completion } | { kind: "stream"; items: AsyncGenerator<StreamItem> };

const REQUEST_LEVEL_STATUS = new Set([400, 413, 422]);

export async function callUpstream(
  ep: Endpoint,
  req: ChatRequest,
  opts: { signal: AbortSignal; attemptId: string; env?: Record<string, string | undefined>; continuation?: string; fetch?: typeof fetch },
): Promise<UpstreamResult> {
  const adapter = getAdapter(ep.adapter);
  const env = opts.env ?? process.env;
  let built: ReturnType<typeof adapter.buildRequest>;
  try {
    built = adapter.buildRequest(req, ep, ep.apiKeyEnv ? env[ep.apiKeyEnv] : undefined, opts.continuation);
  } catch (err) {
    throw new UpstreamError(ep.id, 400, "invalid_request", `request cannot be sent to ${ep.provider}: ${(err as Error).message}`, {
      retryable: false,
    });
  }

  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(built.url, {
      method: "POST",
      headers: { ...built.headers, "x-gateway-attempt-id": opts.attemptId },
      body: JSON.stringify(built.body),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal.aborted) throw err;
    throw new UpstreamError(ep.id, 0, "upstream_unreachable", `could not reach ${ep.provider}: ${(err as Error).message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const { code, message } = adapter.parseError(res.status, text);
    const ra = Number(res.headers.get("retry-after"));
    throw new UpstreamError(ep.id, res.status, code, message, {
      retryable: !REQUEST_LEVEL_STATUS.has(res.status),
      retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
    });
  }

  if (!req.stream) {
    let json: unknown;
    try {
      json = await res.json();
      return { kind: "json", completion: adapter.parseResponse(json) };
    } catch (err) {
      if (opts.signal.aborted) throw err;
      throw new UpstreamError(ep.id, 502, "upstream_invalid_response", (err as Error).message);
    }
  }

  if (!res.body) throw new UpstreamError(ep.id, 502, "upstream_invalid_response", "streaming response has no body");
  return { kind: "stream", items: decode(ep, res.body, adapter.createStreamDecoder()) };
}

async function* decode(
  ep: Endpoint,
  body: ReadableStream<Uint8Array>,
  decoder: { push(e: { event?: string; data: string }): StreamItem[] },
): AsyncGenerator<StreamItem> {
  let finished = false;
  let sawFinish = false;
  try {
    for await (const ev of parseSse(body)) {
      for (const item of decoder.push(ev)) {
        if (item.type === "done") finished = true;
        if (item.type === "finish") sawFinish = true;
        yield item;
      }
      if (finished) return;
    }
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError(ep.id, 502, "upstream_stream_error", (err as Error).message);
  }
  // A stream that reported its finish reason is complete, even without a terminator event.
  if (sawFinish) {
    yield { type: "done" };
    return;
  }
  throw new UpstreamError(ep.id, 502, "upstream_stream_truncated", "upstream closed the stream before completion");
}
