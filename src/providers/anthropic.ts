import { type ChatMessage, type ChatRequest, textOf } from "../api/schema.ts";
import type { Completion, Endpoint, FinishReason, ProviderAdapter, StreamItem, Usage } from "./types.ts";

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: string };

function mapUsage(u: AnthropicUsage): Partial<Usage> {
  const out: Partial<Usage> = {};
  if (u.input_tokens !== undefined) {
    const read = u.cache_read_input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    out.inputTokens = u.input_tokens + read + write;
    out.cachedInputTokens = read;
    out.cacheWriteTokens = write;
  }
  if (u.output_tokens !== undefined) out.outputTokens = u.output_tokens;
  return out;
}

function mapStop(reason: string): FinishReason {
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "refusal") return "content_filter";
  return "stop";
}

function imageBlock(url: string) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (m) return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } };
  return { type: "image", source: { type: "url", url } };
}

function toAnthropicMessages(messages: ChatMessage[]) {
  const system: string[] = [];
  const out: { role: "user" | "assistant"; content: unknown[] }[] = [];
  const push = (role: "user" | "assistant", blocks: unknown[]) => {
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") {
      system.push(textOf(m.content));
    } else if (m.role === "user") {
      if (typeof m.content === "string") push("user", [{ type: "text", text: m.content }]);
      else
        push(
          "user",
          m.content.map((p) => (p.type === "text" ? p : imageBlock(p.image_url.url))),
        );
    } else if (m.role === "assistant") {
      const blocks: unknown[] = [];
      const text = textOf(m.content);
      if (text) blocks.push({ type: "text", text });
      for (const tc of m.tool_calls ?? []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: JSON.parse(tc.function.arguments || "{}") });
      }
      if (blocks.length) push("assistant", blocks);
    } else {
      push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) }]);
    }
  }
  return { system: system.join("\n\n"), messages: out };
}

function makeAdapter(version: string, allowSampling: boolean): ProviderAdapter {
  return {
    id: `anthropic/${version}`,

    unsupported(req: ChatRequest) {
      const bad: string[] = [];
      if (req.seed !== undefined) bad.push("seed");
      if (req.frequency_penalty !== undefined) bad.push("frequency_penalty");
      if (req.presence_penalty !== undefined) bad.push("presence_penalty");
      if (req.logprobs) bad.push("logprobs");
      if (req.logit_bias !== undefined) bad.push("logit_bias");
      if (req.response_format && req.response_format.type !== "text") bad.push(`response_format.${req.response_format.type}`);
      if (!allowSampling) {
        if (req.temperature !== undefined) bad.push("temperature");
        if (req.top_p !== undefined) bad.push("top_p");
      } else if (req.temperature !== undefined && req.temperature > 1) {
        bad.push("temperature>1");
      }
      return bad;
    },

    buildRequest(req: ChatRequest, ep: Endpoint, apiKey, continuation) {
      const { system, messages } = toAnthropicMessages(req.messages);
      // Prefill: the model continues this assistant turn. The API rejects trailing whitespace in it.
      const prefill = continuation?.trimEnd();
      if (prefill) messages.push({ role: "assistant", content: [{ type: "text", text: prefill }] });
      const body: Record<string, unknown> = {
        ...(req.provider_options?.[ep.provider] ?? {}),
        model: ep.upstreamModel,
        max_tokens: req.max_completion_tokens ?? req.max_tokens ?? ep.maxOutputTokens,
        messages,
      };
      if (system) body.system = system;
      if (req.stream) body.stream = true;
      if (req.temperature !== undefined) body.temperature = req.temperature;
      if (req.top_p !== undefined) body.top_p = req.top_p;
      if (req.stop !== undefined) body.stop_sequences = typeof req.stop === "string" ? [req.stop] : req.stop;
      if (req.user) body.metadata = { user_id: req.user };
      const effort = req.reasoning_effort;
      if (effort) body.output_config = { effort: effort === "none" || effort === "minimal" ? "low" : effort };
      if (req.tools?.length) {
        body.tools = req.tools.map((t) => ({
          name: t.function.name,
          ...(t.function.description ? { description: t.function.description } : {}),
          input_schema: t.function.parameters ?? { type: "object", properties: {} },
          ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
        }));
        const tc = req.tool_choice;
        let choice: Record<string, unknown> | undefined;
        if (tc === "none") choice = { type: "none" };
        else if (tc === "required") choice = { type: "any" };
        else if (typeof tc === "object") choice = { type: "tool", name: tc.function.name };
        else if (tc === "auto" || req.parallel_tool_calls === false) choice = { type: "auto" };
        if (choice && req.parallel_tool_calls === false && choice.type !== "none") choice.disable_parallel_tool_use = true;
        if (choice) body.tool_choice = choice;
      }
      return {
        url: `${ep.baseUrl}/messages`,
        headers: {
          "content-type": "application/json",
          "anthropic-version": version,
          ...(apiKey ? { "x-api-key": apiKey } : {}),
        },
        body,
      };
    },

    parseResponse(json): Completion {
      const r = json as { id?: string; content?: Block[]; stop_reason?: string; usage?: AnthropicUsage };
      if (!Array.isArray(r.content)) throw new Error("upstream response has no content array");
      let text = "";
      let reasoning = "";
      const toolCalls: Completion["toolCalls"] = [];
      for (const b of r.content) {
        if (b.type === "text") text += (b as { text: string }).text;
        else if (b.type === "thinking") reasoning += (b as { thinking: string }).thinking;
        else if (b.type === "tool_use") {
          const t = b as { id: string; name: string; input: unknown };
          toolCalls.push({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } });
        }
      }
      const native = r.stop_reason ?? "end_turn";
      return {
        content: text || (toolCalls.length ? null : ""),
        ...(reasoning ? { reasoning } : {}),
        toolCalls,
        finishReason: mapStop(native),
        nativeFinishReason: native,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          ...mapUsage(r.usage ?? {}),
        },
        upstreamId: r.id,
      };
    },

    createStreamDecoder() {
      const toolIndex = new Map<number, number>();
      return {
        push({ data }): StreamItem[] {
          const ev = JSON.parse(data) as {
            type: string;
            index?: number;
            message?: { usage?: AnthropicUsage };
            content_block?: { type: string; id?: string; name?: string };
            delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string };
            usage?: AnthropicUsage;
            error?: { type?: string; message?: string };
          };
          switch (ev.type) {
            case "message_start": {
              if (!ev.message?.usage) return [];
              const { outputTokens: _, ...input } = mapUsage(ev.message.usage);
              return [{ type: "usage", usage: input }];
            }
            case "content_block_start": {
              if (ev.content_block?.type !== "tool_use") return [];
              const idx = toolIndex.size;
              toolIndex.set(ev.index ?? 0, idx);
              return [{ type: "delta", toolCalls: [{ index: idx, id: ev.content_block.id, name: ev.content_block.name, arguments: "" }] }];
            }
            case "content_block_delta": {
              const d = ev.delta;
              if (d?.type === "text_delta" && d.text) return [{ type: "delta", content: d.text }];
              if (d?.type === "thinking_delta" && d.thinking) return [{ type: "delta", reasoning: d.thinking }];
              if (d?.type === "input_json_delta" && d.partial_json) {
                return [{ type: "delta", toolCalls: [{ index: toolIndex.get(ev.index ?? 0) ?? 0, arguments: d.partial_json }] }];
              }
              return [];
            }
            case "message_delta": {
              const items: StreamItem[] = [];
              if (ev.usage) items.push({ type: "usage", usage: mapUsage(ev.usage) });
              if (ev.delta?.stop_reason) {
                items.push({ type: "finish", finishReason: mapStop(ev.delta.stop_reason), nativeFinishReason: ev.delta.stop_reason });
              }
              return items;
            }
            case "message_stop":
              return [{ type: "done" }];
            case "error":
              throw new Error(`${ev.error?.type ?? "error"}: ${ev.error?.message ?? "upstream stream error"}`);
            default:
              return [];
          }
        },
      };
    },

    parseError(status, body) {
      try {
        const e = (JSON.parse(body) as { error?: { type?: string; message?: string } }).error;
        return { code: e?.type ?? `http_${status}`, message: e?.message ?? body.slice(0, 500) };
      } catch {
        return { code: `http_${status}`, message: body.slice(0, 500) };
      }
    },
  };
}

export const anthropic20261021 = makeAdapter("2026-10-21", false);
export const anthropic20230601 = makeAdapter("2023-06-01", true);
