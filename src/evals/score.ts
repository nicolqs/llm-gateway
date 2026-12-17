/** One offline eval case. The answer passes when every check holds. */
export interface EvalCase {
  id: string;
  messages: { role: "system" | "user"; content: string }[];
  response_format?: { type: "json_object" };
  checks: EvalCheck[];
}

export type EvalCheck =
  | { type: "exact"; value: string }
  | { type: "contains"; value: string }
  | { type: "regex"; value: string }
  | { type: "json_keys"; value: string[] };

export function passes(check: EvalCheck, answer: string): boolean {
  const a = answer.trim();
  switch (check.type) {
    case "exact":
      return a === check.value;
    case "contains":
      return a.toLowerCase().includes(check.value.toLowerCase());
    case "regex":
      return new RegExp(check.value).test(a);
    case "json_keys": {
      try {
        const o = JSON.parse(a) as unknown;
        return typeof o === "object" && o !== null && !Array.isArray(o) && check.value.every((k) => k in o);
      } catch {
        return false;
      }
    }
  }
}

export interface EvalOutcome {
  endpoint: string;
  caseId: string;
  pass: boolean;
}

/** Pass rate per endpoint. An endpoint with fewer than minCases graded answers gets no score, so noise does not move routing. */
export function scoreEndpoints(outcomes: EvalOutcome[], minCases = 5): Record<string, number> {
  const by = new Map<string, { pass: number; n: number }>();
  for (const o of outcomes) {
    const s = by.get(o.endpoint) ?? { pass: 0, n: 0 };
    s.n++;
    if (o.pass) s.pass++;
    by.set(o.endpoint, s);
  }
  const out: Record<string, number> = {};
  for (const [ep, s] of by) if (s.n >= minCases) out[ep] = Math.round((s.pass / s.n) * 1000) / 1000;
  return out;
}
