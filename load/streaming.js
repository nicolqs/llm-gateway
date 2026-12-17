import { check, sleep } from "k6";
import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";

const BASE = __ENV.GATEWAY_URL || "http://host.docker.internal:8787";
const URL = `${BASE}/v1/chat/completions`;
const PEAK = Number(__ENV.PEAK_VUS || 1000);
const HOLD = __ENV.HOLD || "30s";

const ttft = new Trend("ttft_ms", true);
const total = new Trend("stream_total_ms", true);
const complete = new Rate("stream_complete");
const statuses = new Counter("status");

const CONSTANT = __ENV.MODE === "constant";
// SCENARIO picks a named test with pass/fail gates. Without it, MODE keeps the original ramp or constant run.
const SCENARIO = __ENV.SCENARIO || (CONSTANT ? "constant" : "ramp");
const serverErrors = new Counter("server_errors");
const limited429 = new Rate("limited_429");
const retryAfter = new Rate("retry_after_on_429");

const ramp = {
  executor: "ramping-vus",
  startVUs: 0,
  stages: [
    { duration: "10s", target: Math.round(PEAK / 10) },
    { duration: "15s", target: Math.round(PEAK / 10) },
    { duration: "10s", target: Math.round(PEAK / 2) },
    { duration: "15s", target: Math.round(PEAK / 2) },
    { duration: "10s", target: PEAK },
    { duration: HOLD, target: PEAK },
    { duration: "5s", target: 0 },
  ],
  gracefulRampDown: "10s",
};

const SUITE = {
  ramp: { scenarios: { ramp }, thresholds: {} },
  constant: { scenarios: { steady: { executor: "constant-vus", vus: PEAK, duration: HOLD, gracefulStop: "10s" } }, thresholds: {} },
  smoke: {
    scenarios: { smoke: { executor: "constant-vus", vus: 10, duration: "30s" } },
    thresholds: { stream_complete: ["rate==1"], server_errors: ["count==0"] },
  },
  steady: {
    scenarios: {
      steady: { executor: "constant-vus", vus: Number(__ENV.PEAK_VUS || 500), duration: __ENV.HOLD || "2m", gracefulStop: "10s" },
    },
    thresholds: { ttft_ms: ["p(95)<300"], stream_complete: ["rate>0.999"] },
  },
  spike: {
    scenarios: {
      spike: {
        executor: "ramping-vus",
        startVUs: 50,
        stages: [
          { duration: "10s", target: 50 },
          { duration: "10s", target: 1000 },
          { duration: "30s", target: 1000 },
          { duration: "10s", target: 50 },
        ],
        gracefulRampDown: "10s",
      },
    },
    thresholds: { server_errors: ["count==0"] },
  },
  soak: {
    scenarios: {
      soak: { executor: "constant-vus", vus: Number(__ENV.PEAK_VUS || 300), duration: __ENV.HOLD || "15m", gracefulStop: "10s" },
    },
    thresholds: { ttft_ms: ["p(99)<500"], stream_complete: ["rate>0.999"] },
  },
  ratelimit: {
    scenarios: {
      limited: { executor: "constant-arrival-rate", rate: 5, timeUnit: "1s", duration: "30s", preAllocatedVUs: 20, exec: "limited" },
      normal: { executor: "constant-vus", vus: 20, duration: "30s" },
    },
    // 60 RPM at 5 req/s for 30 s: the bucket allows about 60 + 30 = 90 of 150, so about 40% get 429.
    thresholds: { limited_429: ["rate>0.3"], retry_after_on_429: ["rate==1"], "stream_complete{scenario:normal}": ["rate>0.999"] },
  },
};

const chosen = SUITE[SCENARIO];
if (!chosen) throw new Error(`unknown SCENARIO ${SCENARIO}`);

export const options = {
  discardResponseBodies: false,
  scenarios: chosen.scenarios,
  thresholds: chosen.thresholds,
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
};

// A different first message per request, so cache affinity does not pin all traffic to one endpoint.
const body = () =>
  JSON.stringify({
    model: "mock/chat",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: `Write one paragraph about load testing. (${__VU}-${__ITER})` }],
  });
// API_KEYS (comma-separated) spreads the users across keys; otherwise every user sends with API_KEY.
const KEYS = (__ENV.API_KEYS || __ENV.API_KEY || "").split(",").filter(Boolean);
const params = () => ({
  headers: { "content-type": "application/json", authorization: `Bearer ${KEYS[(__VU - 1) % KEYS.length]}` },
  timeout: "60s",
});

export default function () {
  // Spread the first request of each user, so users do not send in synchronized waves.
  if (__ITER === 0) sleep(Math.random() * 1.5);
  const res = http.post(URL, body(), params());
  statuses.add(1, { code: String(res.status) });
  if (res.status >= 500) serverErrors.add(1);
  const ok = check(res, {
    "status 200": (r) => r.status === 200,
    "ends with [DONE]": (r) => typeof r.body === "string" && r.body.trimEnd().endsWith("data: [DONE]"),
    "no error chunk": (r) => typeof r.body === "string" && !r.body.includes('"error"'),
  });
  complete.add(ok);
  if (res.status === 200) {
    // The gateway sends response headers with the first token, so time to first byte is time to first token.
    ttft.add(res.timings.waiting);
    total.add(res.timings.duration);
  }
}

// A key with a low RPM, sent faster than its limit: most requests must get 429 with Retry-After.
export function limited() {
  const res = http.post(URL, body(), {
    headers: { ...params().headers, authorization: `Bearer ${__ENV.API_KEY_LIMITED}` },
    timeout: "60s",
  });
  if (res.status >= 500) serverErrors.add(1);
  limited429.add(res.status === 429);
  if (res.status === 429) retryAfter.add(Boolean(res.headers["Retry-After"]));
}

export function handleSummary(data) {
  const m = data.metrics;
  const pick = (name) => (m[name] ? m[name].values : null);
  const out = {
    scenario: SCENARIO,
    thresholds: Object.fromEntries(
      Object.entries(m)
        .filter(([, v]) => v.thresholds)
        .map(([k, v]) => [k, Object.fromEntries(Object.entries(v.thresholds).map(([t, r]) => [t, r.ok]))]),
    ),
    server_errors: pick("server_errors"),
    limited_429: pick("limited_429"),
    retry_after_on_429: pick("retry_after_on_429"),
    peak_vus: PEAK,
    requests: pick("http_reqs"),
    ttft_ms: pick("ttft_ms"),
    stream_total_ms: pick("stream_total_ms"),
    stream_complete: pick("stream_complete"),
    http_req_failed: pick("http_req_failed"),
    checks: pick("checks"),
    vus_max: pick("vus_max"),
    data_received: pick("data_received"),
  };
  return { stdout: `\nK6_SUMMARY_BEGIN\n${JSON.stringify(out)}\nK6_SUMMARY_END\n` };
}
