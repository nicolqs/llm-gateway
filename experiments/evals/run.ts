// Runs experiments/evals/cases.jsonl against each endpoint of a model through the gateway and writes
// {"scores": {"<endpoint id>": pass rate}} to config/eval-scores.json, which the gateway routes on after a deploy. Usage: GATEWAY_URL=... GATEWAY_KEY=... pnpm evals [model]
// A provider error is not graded, so it lowers no score. With EVAL_MIN_PASS set, exits 1 when an endpoint is unscored or below it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type EvalCase, type EvalOutcome, passes, scoreEndpoints } from "../../src/evals/score.ts";

const base = process.env.GATEWAY_URL ?? "http://localhost:8787";
const key = process.env.GATEWAY_KEY ?? "";
const model = process.argv[2] ?? "mock/chat";
const out = process.env.EVAL_OUT ?? "config/eval-scores.json";
const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };

const cases = readFileSync(new URL("cases.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as EvalCase);
const models = (await (await fetch(`${base}/v1/models`, { headers })).json()) as {
  data: { id: string; endpoints?: { id: string; provider: string }[] }[];
};
const endpoints = models.data.find((m) => m.id === model)?.endpoints ?? [];
if (!endpoints.length) throw new Error(`no endpoints listed for ${model}`);

const outcomes: EvalOutcome[] = [];
const errors: Record<string, number> = {};
for (const ep of endpoints) {
  for (const c of cases) {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: c.messages,
        response_format: c.response_format,
        provider: { only: [ep.provider] },
      }),
    });
    if (!res.ok) {
      errors[ep.id] = (errors[ep.id] ?? 0) + 1;
      continue;
    }
    const answer = ((await res.json()) as { choices: { message: { content: string | null } }[] }).choices[0]?.message.content ?? "";
    outcomes.push({ endpoint: ep.id, caseId: c.id, pass: c.checks.every((k) => passes(k, answer)) });
  }
}
const scores = scoreEndpoints(outcomes);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ model, cases: cases.length, at: new Date().toISOString(), scores, errors }, null, 2)}\n`);
console.log({ scores, errors });
const minPass = process.env.EVAL_MIN_PASS === undefined ? undefined : Number(process.env.EVAL_MIN_PASS);
if (minPass !== undefined) {
  const failing = endpoints.filter((ep) => !((scores[ep.id] ?? -1) >= minPass)).map((ep) => `${ep.id}=${scores[ep.id] ?? "unscored"}`);
  if (failing.length) {
    console.error(`eval gate failed (EVAL_MIN_PASS=${minPass}): ${failing.join(", ")}`);
    process.exit(1);
  }
}
