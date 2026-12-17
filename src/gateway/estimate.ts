import type { ChatRequest } from "../api/schema.ts";

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_IMAGE = 1500;
const TOKENS_PER_MESSAGE = 4;

/** ASCII at 4 characters per token, every other character as one token (CJK and similar scripts). */
export function estimateTokens(text: string): number {
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) nonAscii++;
  return Math.ceil((text.length - nonAscii) / CHARS_PER_TOKEN) + nonAscii;
}

export function estimateTextTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateInputTokens(req: ChatRequest): number {
  let tokens = 0;
  for (const m of req.messages) {
    tokens += TOKENS_PER_MESSAGE;
    if (typeof m.content === "string") tokens += estimateTokens(m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) tokens += part.type === "text" ? estimateTokens(part.text) : TOKENS_PER_IMAGE;
    }
    if (m.role === "assistant" && m.tool_calls) tokens += estimateTokens(JSON.stringify(m.tool_calls));
  }
  if (req.tools) tokens += estimateTokens(JSON.stringify(req.tools));
  return tokens;
}
