import type { ChatRequest, ToolCallT } from "../api/schema.ts";

export interface Pricing {
  version: string;
  inputPerM: number;
  outputPerM: number;
  cachedInputPerM: number;
  /** Price of input tokens written to the provider's prompt cache. Unset means the input price. */
  cacheWritePerM?: number;
}

export interface Capabilities {
  tools: boolean;
  vision: boolean;
  jsonMode: boolean;
  jsonSchema: boolean;
}

export interface Endpoint {
  id: string;
  provider: string;
  adapter: string;
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  upstreamModel: string;
  region: string;
  contextLength: number;
  maxOutputTokens: number;
  capabilities: Capabilities;
  pricing: Pricing;
  maxConcurrency?: number;
  /** Replaces the gateway's default timeouts, for models that think before they answer. */
  timeouts?: { firstTokenMs: number; attemptMs: number; stallMs: number };
  /** True when the endpoint keeps no prompts or outputs (zero data retention). Unset means it may. */
  zdr?: boolean;
  /** "deny" when the provider does not store or train on data. Unset is treated as "allow". */
  dataCollection?: "allow" | "deny";
  /** Tokenizer used to count tokens when the provider reports no usage. */
  tokenizer?: "o200k_base" | "cl100k_base";
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  estimated?: boolean;
  /** The stream was continued on a second endpoint after a mid-stream failure. */
  recovered?: boolean;
}

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export type StreamItem =
  | { type: "delta"; content?: string; reasoning?: string; toolCalls?: ToolCallDelta[]; logprobs?: unknown }
  | { type: "finish"; finishReason: FinishReason; nativeFinishReason: string }
  | { type: "usage"; usage: Partial<Usage> }
  | { type: "done" };

export interface Completion {
  content: string | null;
  reasoning?: string;
  toolCalls: ToolCallT[];
  logprobs?: unknown;
  finishReason: FinishReason;
  nativeFinishReason: string;
  usage: Usage;
  upstreamId?: string;
}

export interface BuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface StreamDecoder {
  push(event: { event?: string; data: string }): StreamItem[];
}

export interface ProviderAdapter {
  id: string;
  /** Features in the request this adapter cannot honor. Empty means fully supported. */
  unsupported(req: ChatRequest): string[];
  /** `continuation` is answer text already sent to the client, which the model must continue. */
  buildRequest(req: ChatRequest, ep: Endpoint, apiKey: string | undefined, continuation?: string): BuiltRequest;
  parseResponse(json: unknown): Completion;
  createStreamDecoder(): StreamDecoder;
  parseError(status: number, body: string): { code: string; message: string };
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}
