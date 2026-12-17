import { execFileSync } from "node:child_process";

const base = process.env.GATEWAY_URL ?? "http://localhost:8787";
const model = process.env.SMOKE_MODEL ?? "mock/chat";

function apiKey(): string {
  if (process.env.API_KEY) return process.env.API_KEY;
  const out = execFileSync("node", ["scripts/seed.ts", "smoke"], { encoding: "utf8" });
  return JSON.parse(out).apiKey;
}

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  const t = performance.now();
  try {
    await fn();
    console.log(`ok    ${name} (${Math.round(performance.now() - t)} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${(e as Error).message}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const key = apiKey();
const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
const body = (extra: object = {}) =>
  JSON.stringify({ model, max_tokens: 32, messages: [{ role: "user", content: "smoke test" }], ...extra });
let genId = "";

await check("GET /healthz", async () => {
  const r = await fetch(`${base}/healthz`);
  assert(r.status === 200, `status ${r.status}`);
});

await check("GET /v1/models lists the model", async () => {
  const r = await fetch(`${base}/v1/models`, { headers });
  const j = (await r.json()) as { data: { id: string }[] };
  assert(r.status === 200, `status ${r.status}`);
  assert(
    j.data.some((m) => m.id === model),
    `${model} not listed`,
  );
});

await check("POST /v1/chat/completions (JSON)", async () => {
  const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: body() });
  const j = (await r.json()) as { id: string; choices: { message: { content: string } }[]; usage: { completion_tokens: number } };
  assert(r.status === 200, `status ${r.status} ${JSON.stringify(j)}`);
  assert((j.choices[0]?.message.content.length ?? 0) > 0, "empty content");
  assert(j.usage.completion_tokens > 0, "no usage");
  genId = j.id;
});

await check("POST /v1/chat/completions (SSE)", async () => {
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: body({ stream: true, stream_options: { include_usage: true } }),
  });
  assert(r.status === 200, `status ${r.status}`);
  assert(r.headers.get("content-type")?.includes("text/event-stream"), "not an event stream");
  const text = await r.text();
  const chunks = text.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]");
  assert(chunks.length > 1, `only ${chunks.length} chunks`);
  assert(text.includes("data: [DONE]"), "no [DONE]");
  assert(
    chunks.some((c) => c.includes('"usage"')),
    "no usage chunk",
  );
});

await check("GET /v1/generations/{id} is settled", async () => {
  const r = await fetch(`${base}/v1/generations/${genId}`, { headers });
  const j = (await r.json()) as { status: string; cost_micro_usd: number };
  assert(r.status === 200, `status ${r.status}`);
  assert(j.status === "settled", `status ${j.status}`);
  assert(j.cost_micro_usd > 0, "no cost");
});

await check("GET /v1/credits shows spend", async () => {
  const r = await fetch(`${base}/v1/credits`, { headers });
  const j = (await r.json()) as { spent_micro_usd: number };
  assert(r.status === 200, `status ${r.status}`);
  assert(j.spent_micro_usd > 0, `spent ${j.spent_micro_usd}`);
});

await check("unknown field returns 400", async () => {
  const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: body({ not_a_field: 1 }) });
  assert(r.status === 400, `status ${r.status}`);
});

await check("missing API key returns 401", async () => {
  const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: body() });
  assert(r.status === 401, `status ${r.status}`);
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
