import type { ChatRequest } from "../api/schema.ts";
import { GatewayError } from "../errors.ts";
import { estimateInputTokens } from "../gateway/estimate.ts";

/** Per-key input policy, stored as JSON on api_keys.guardrails. Unset fields are off. */
export interface GuardrailPolicy {
  /** redact: replace matches before the prompt leaves the gateway. block: refuse with 400. */
  pii?: "redact" | "block";
  maxInputTokens?: number;
  /** Runs the prompt through the moderation service. fail_open lets requests through when it is down; fail_closed refuses them. */
  moderation?: "fail_open" | "fail_closed";
}

export interface ModerationResult {
  flagged: boolean;
  categories: string[];
}

export interface Moderator {
  check(text: string): Promise<ModerationResult>;
}

/** Calls an OpenAI-style moderation endpoint: POST {input} returns {results: [{flagged, categories: {name: bool}}]}. */
export class HttpModerator implements Moderator {
  private url: string;
  private apiKey?: string;
  private timeoutMs: number;

  constructor(url: string, apiKey?: string, timeoutMs = 2000) {
    this.url = url;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async check(text: string): Promise<ModerationResult> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify({ input: text }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`moderation returned ${res.status}`);
    const r = ((await res.json()) as { results?: { flagged?: boolean; categories?: Record<string, boolean> }[] }).results?.[0];
    if (!r) throw new Error("moderation response has no results");
    return {
      flagged: Boolean(r.flagged),
      categories: Object.entries(r.categories ?? {})
        .filter(([, v]) => v)
        .map(([k]) => k),
    };
  }
}

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
};

const PII: { kind: string; re: RegExp; valid?: (m: string) => boolean }[] = [
  { kind: "email", re: /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  { kind: "card", re: /\b(?:\d[ -]?){13,19}\b/g, valid: (m) => luhn(m.replace(/\D/g, "")) },
  { kind: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { kind: "phone", re: /(?<![\w-])\+?\d{1,3}?[ .-]?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/g },
];

/** Replaces PII with [KIND] and returns the kinds found. */
export function redactPii(text: string): { text: string; found: string[] } {
  const found = new Set<string>();
  let out = text;
  for (const { kind, re, valid } of PII) {
    out = out.replace(re, (m) => {
      if (valid && !valid(m)) return m;
      found.add(kind);
      return `[${kind.toUpperCase()}]`;
    });
  }
  return { text: out, found: [...found] };
}

type Content = ChatRequest["messages"][number]["content"];

function mapText(content: Content, f: (s: string) => string): Content {
  if (typeof content === "string") return f(content);
  if (Array.isArray(content)) return content.map((p) => (p.type === "text" ? { ...p, text: f(p.text) } : p)) as Content;
  return content;
}

function promptText(req: ChatRequest): string {
  const parts: string[] = [];
  for (const m of req.messages)
    mapText(m.content, (s) => {
      parts.push(s);
      return s;
    });
  return parts.join("\n");
}

export interface GuardrailDeps {
  moderator?: Moderator;
  report?: (rule: string, action: string) => void;
}

/** Applies the key's input policy. Returns the request to send on, which may have PII redacted. */
export async function applyGuardrails(
  req: ChatRequest,
  policy: GuardrailPolicy | undefined,
  deps: GuardrailDeps = {},
): Promise<ChatRequest> {
  const out = applyLocalGuardrails(req, policy, deps);
  await moderate(out, policy, deps);
  return out;
}

/** The size limit and PII checks, which run in-process. */
export function applyLocalGuardrails(req: ChatRequest, policy: GuardrailPolicy | undefined, deps: GuardrailDeps = {}): ChatRequest {
  if (!policy) return req;
  const report = deps.report ?? (() => {});
  if (policy.maxInputTokens !== undefined && estimateInputTokens(req) > policy.maxInputTokens) {
    report("max_input_tokens", "block");
    throw new GatewayError(400, "input_too_large", `The prompt is longer than this key allows (${policy.maxInputTokens} tokens).`);
  }
  let out = req;
  if (policy.pii) {
    const found = new Set<string>();
    const messages = req.messages.map((m) => ({
      ...m,
      content: mapText(m.content, (s) => {
        const r = redactPii(s);
        for (const k of r.found) found.add(k);
        return r.text;
      }),
    })) as ChatRequest["messages"];
    if (found.size) {
      report("pii", policy.pii);
      if (policy.pii === "block") {
        throw new GatewayError(400, "pii_detected", `The prompt contains personal data this key does not allow: ${[...found].join(", ")}.`);
      }
      out = { ...req, messages };
    }
  }
  return out;
}

/** The moderation service check. It costs a network call, so callers run it after rate limiting. */
export async function moderate(req: ChatRequest, policy: GuardrailPolicy | undefined, deps: GuardrailDeps = {}): Promise<void> {
  if (!policy?.moderation) return;
  const report = deps.report ?? (() => {});
  let result: ModerationResult | undefined;
  try {
    if (!deps.moderator) throw new Error("no moderation service configured");
    result = await deps.moderator.check(promptText(req));
  } catch {
    report("moderation", policy.moderation === "fail_open" ? "unavailable_allowed" : "unavailable_blocked");
    if (policy.moderation === "fail_closed") {
      throw new GatewayError(503, "moderation_unavailable", "The moderation check is unavailable. Retry shortly.", { retryAfterSec: 1 });
    }
  }
  if (result?.flagged) {
    report("moderation", "block");
    throw new GatewayError(
      400,
      "content_flagged",
      `The prompt was flagged by moderation: ${result.categories.join(", ") || "unspecified"}.`,
    );
  }
}
