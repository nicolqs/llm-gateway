import type { ChatRequest } from "../api/schema.ts";
import type { Endpoint } from "../providers/types.ts";
import { estimateInputTokens, estimateTokens } from "./estimate.ts";

export const TOKENIZERS = ["o200k_base", "cl100k_base"] as const;
export type TokenizerName = (typeof TOKENIZERS)[number];

interface Encoder {
  encode(text: string, allowedSpecial?: string[] | "all", disallowedSpecial?: string[] | "all"): number[];
}

const loaded = new Map<TokenizerName, Encoder>();

/** Loads the tokenizers the endpoints name. Run once at startup: loading one takes about 200 ms. */
export async function loadTokenizers(endpoints: Endpoint[]): Promise<void> {
  const { Tiktoken } = await import("js-tiktoken/lite");
  for (const name of new Set(endpoints.map((e) => e.tokenizer).filter((t): t is TokenizerName => Boolean(t)))) {
    if (loaded.has(name)) continue;
    const ranks =
      name === "o200k_base"
        ? (await import("js-tiktoken/ranks/o200k_base")).default
        : (await import("js-tiktoken/ranks/cl100k_base")).default;
    loaded.set(name, new Tiktoken(ranks));
  }
}

/**
 * Token count used only when a provider reports no usage. The endpoint's own tokenizer when it has one,
 * else the character estimate. Either way the result is billed as estimated.
 */
export function countTokens(ep: Endpoint, text: string): number {
  const enc = ep.tokenizer ? loaded.get(ep.tokenizer) : undefined;
  if (!enc) return estimateTokens(text);
  // Special-token text such as <|endoftext|> is user content here, so count it as plain text.
  return enc.encode(text, [], []).length;
}

const TOKENS_PER_IMAGE = 1500;
const TOKENS_PER_MESSAGE = 4;

/** Input token count for billing when the provider reports none. */
export function countInputTokens(ep: Endpoint, req: ChatRequest): number {
  if (!ep.tokenizer || !loaded.has(ep.tokenizer)) return estimateInputTokens(req);
  let tokens = 0;
  for (const m of req.messages) {
    tokens += TOKENS_PER_MESSAGE;
    if (typeof m.content === "string") tokens += countTokens(ep, m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) tokens += part.type === "text" ? countTokens(ep, part.text) : TOKENS_PER_IMAGE;
    }
    if (m.role === "assistant" && m.tool_calls) tokens += countTokens(ep, JSON.stringify(m.tool_calls));
  }
  if (req.tools) tokens += countTokens(ep, JSON.stringify(req.tools));
  return tokens;
}
