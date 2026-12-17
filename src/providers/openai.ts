import type { ChatRequest } from "../api/schema.ts";
import type { Completion, Endpoint, FinishReason, ProviderAdapter, StreamItem, Usage } from "./types.ts";

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

function mapUsage(u: OpenAIUsage): Usage {
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    cachedInputTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: u.prompt_tokens_details?.cache_write_tokens ?? 0,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

function mapFinish(reason: string): FinishReason {
  if (reason === "stop" || reason === "length" || reason === "tool_calls" || reason === "content_filter") return reason;
  if (reason === "function_call") return "tool_calls";
  return "stop";
}

export const CONTINUE_INSTRUCTION = "Continue exactly where your previous message stopped. Do not repeat any text.";

export const openaiV1: ProviderAdapter = {
  id: "openai/v1",

  unsupported() {
    return [];
  },

  buildRequest(req: ChatRequest, ep: Endpoint, apiKey, continuation) {
    const { provider: _p, provider_options, models: _m, session_id: _s, stream_recovery: _r, max_tokens, ...rest } = req;
    const body: Record<string, unknown> = {
      ...(provider_options?.[ep.provider] ?? {}),
      ...rest,
      model: ep.upstreamModel,
    };
    if (max_tokens !== undefined) body.max_completion_tokens ??= max_tokens;
    if (continuation !== undefined) {
      body.messages = [...req.messages, { role: "assistant", content: continuation }, { role: "user", content: CONTINUE_INSTRUCTION }];
    }
    if (req.stream) body.stream_options = { include_usage: true };
    return {
      url: `${ep.baseUrl}/chat/completions`,
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body,
    };
  },

  parseResponse(json): Completion {
    const r = json as {
      id?: string;
      choices?: {
        message?: { content?: string | null; tool_calls?: Completion["toolCalls"] };
        finish_reason?: string;
        logprobs?: unknown;
      }[];
      usage?: OpenAIUsage;
    };
    const choice = r.choices?.[0];
    if (!choice?.message) throw new Error("upstream response has no choices[0].message");
    const native = choice.finish_reason ?? "stop";
    return {
      content: choice.message.content ?? null,
      toolCalls: choice.message.tool_calls ?? [],
      ...(choice.logprobs ? { logprobs: choice.logprobs } : {}),
      finishReason: mapFinish(native),
      nativeFinishReason: native,
      usage: mapUsage(r.usage ?? {}),
      upstreamId: r.id,
    };
  },

  createStreamDecoder() {
    return {
      push({ data }): StreamItem[] {
        if (data === "[DONE]") return [{ type: "done" }];
        const chunk = JSON.parse(data) as {
          error?: { message?: string; code?: string };
          choices?: {
            delta?: {
              content?: string | null;
              tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
            finish_reason?: string | null;
            logprobs?: unknown;
          }[];
          usage?: OpenAIUsage | null;
        };
        if (chunk.error) throw new Error(chunk.error.message ?? "upstream stream error");
        const items: StreamItem[] = [];
        const choice = chunk.choices?.[0];
        if (choice?.delta) {
          const content = choice.delta.content || undefined;
          const toolCalls = choice.delta.tool_calls?.map((t) => ({
            index: t.index,
            id: t.id,
            name: t.function?.name,
            arguments: t.function?.arguments,
          }));
          const logprobs = choice.logprobs ?? undefined;
          if (content !== undefined || toolCalls?.length || logprobs) items.push({ type: "delta", content, toolCalls, logprobs });
        }
        if (choice?.finish_reason) {
          items.push({ type: "finish", finishReason: mapFinish(choice.finish_reason), nativeFinishReason: choice.finish_reason });
        }
        if (chunk.usage) items.push({ type: "usage", usage: mapUsage(chunk.usage) });
        return items;
      },
    };
  },

  parseError(status, body) {
    try {
      const e = (JSON.parse(body) as { error?: { message?: string; code?: string; type?: string } }).error;
      return { code: e?.code ?? e?.type ?? `http_${status}`, message: e?.message ?? body.slice(0, 500) };
    } catch {
      return { code: `http_${status}`, message: body.slice(0, 500) };
    }
  },
};
