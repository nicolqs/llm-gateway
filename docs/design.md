# Design: LLM gateway

## Summary

- One OpenAI-compatible API (`/v1/chat/completions`, JSON and SSE) over OpenAI and Anthropic.
- It runs in one Cloudflare Durable Object behind a Worker that only forwards. Limits, breakers and routing stats live in that object's memory.
- Each request goes to the endpoint with the lowest cost per good answer. Traffic is split by weight, not winner-take-all.
- Retry and failover happen only before the first token. After that, a failure ends the stream with an error, unless the request asked for `stream_recovery`.
- Money lives in Postgres: an atomic hold before dispatch, one idempotent settle after. A settle that fails waits in a Cloudflare Queue.
- Built for low traffic on free plans. See [scaling.md](scaling.md).

## Goals and non-goals

| Goals | Non-goals |
|---|---|
| OpenAI wire compatibility, streaming, tool calls | Embeddings, images, batch API |
| Adaptive routing across endpoints of one model, with offline eval scores as a quality input | Online answer grading per request |
| No overdraft, exactly-once charge | Payments, invoicing to customers |
| Survive provider and Postgres failures | Multi-region active-active |

## Architecture

Diagrams: [container view](img/architecture-light.png?raw=true), [request sequence](img/request-sequence-light.png?raw=true). Interactive versions, to open in a browser after cloning: `docs/architecture.html`, `docs/request-sequence.html`.

```
client → Worker (forwards) → Durable Object "main" (region hint enam)
       → Hono (request id, body limit, API key, 30 s cache)
       → local guardrails (per key: PII, prompt size)
       → eligibility (model, capabilities, price, region, ZDR and data policy)
       → admission (idempotency, shedding, account cap, RPM/TPM, moderation, credit hold in Postgres)
       → router (weighted draw, cache affinity)
       → dispatch (breaker, AIMD concurrency, retry budget, deadlines)
       → adapter (openai/v1, anthropic 2026-10-21 and 2023-06-01) → provider
       ← SSE writer (commit at first token, heartbeat) → settle in Postgres → log line
settle failed → Queue llm-gateway-settle → same object → settle again
hourly cron   → same object → expire holds, purge idempotency keys, audit the ledger, reconcile invoices
/admin/*      → same object → admin API
```

| Module | Owns |
|---|---|
| `src/worker.ts` | The Worker (fetch, queue, cron) and the `Gateway` object that wires everything |
| `src/app.ts` | Hono routes, request ids, error format |
| `src/api` | Chat handler, strict zod schema, admission, stream, settle, models, generations, credits |
| `src/gateway` | Candidate filter, attempt loop, tokenizer and estimates |
| `src/routing` | EWMA stats, cost model, shares |
| `src/reliability` | Breaker, concurrency limit, retry budget |
| `src/limits` | Token buckets per key and per account, `RateLimit-*` headers |
| `src/billing` | Ledger, prices, idempotency, invoice reconciliation |
| `src/guardrails` | Per-key input policy: PII, prompt size, moderation |
| `src/jobs.ts` | The hourly jobs (Effect) |
| `src/admin` | Admin API, server and client from one definition (Effect) |
| `src/evals` | Eval checks and per-endpoint pass rates for the router |
| `src/obs` | JSON logger |
| `src/providers` | Adapters, endpoint registry. The endpoints are in `config/endpoints.ts` |
| `llm-mock-provider/` | Mock providers as a second Worker: both wire formats, seeded faults. Reached through the service binding `MOCK` |

## Key decisions

| Decision | Alternative | Why | Cost |
|---|---|---|---|
| One Durable Object runs the gateway | App code in the Worker, shared state in a store | Streaming token by token does not fit the 10 ms CPU limit of a free Worker. One object also makes every limit exact | One object is the throughput limit. A restart clears its memory |
| Money in Postgres, atomic conditional `UPDATE` | Counters in the object | Survives a restart, no overdraft under concurrency | One sync round trip per request before dispatch |
| Commit point at the first token | Restart on failure | A restart sends duplicate text to the client | Some streams end with an error |
| `UNIQUE(account, kind, ref)` on the ledger | Dedup in code | A replayed settle is a no-op by construction | Ambiguous timeouts need invoice import |
| Weights on a 1 s tick, bounded step, dead band | Per-request argmin | No herding or oscillation when endpoints share capacity | Shares recover in steps, not at once |

All 40 decisions: [decisions.md](decisions.md).

## Routing

```
cost = (price + latency + failure + quality) ÷ success_prob
```

- **Eligibility first:** model, context length, capabilities, `only`, `ignore`, `regions`, `max_price`, ZDR and data policy. A key's data policy cannot be loosened by the request. Open breakers and full endpoints are skipped at dispatch.
- **Shares:** weight ∝ (best cost ÷ cost)³. Floor 2%, ceiling 90%, step ≤ 0.1 per tick, dead band 0.01, EWMA α 0.1. Half-open endpoints get the floor. After a restart, endpoints of a model start with equal shares.
- **Tick:** a request triggers it, at most once per second. No traffic, no tick.
- **Pick:** weighted random draw. Retries draw again from the endpoints left.
- **Affinity:** a conversation stays on its endpoint for 5 min while the cache discount keeps it within 15% of the best cost.
- **Model fallback:** `models[]` tried in order. Different models never replace each other unless the request lists both, so OpenAI and Anthropic back each other up only then. With `session_id`, a fallback sticks for 30 min.
- `provider.order` or `provider.sort` bypass the adaptive router.
- **Quality term:** `price × penalty × (1 − tool_call_validity × eval_score)`. `eval_score` is the endpoint's pass rate from `pnpm evals` (`experiments/evals/cases.jsonl`), read from `config/eval-scores.json` at deploy. No score means 1. An endpoint needs at least 5 graded answers to get a score. The file has no scores now.

## Reliability

| Mechanism | Rule |
|---|---|
| Breaker | Opens on 5 consecutive failures, or with at least 10 requests in 30 s on ≥ 50% failures, or ≥ 20% and 4× the peers. Cooldown 5 s, ×2 per reopen, cap 5 min. Half-open: 1 probe at a time, 2 successes close it. A streaming probe succeeds at its first token |
| 429 | Never trips the breaker. Pauses the endpoint for `Retry-After` (max 60 s) and shrinks its concurrency |
| Attempts | Up to 3 per request, plus 1 per extra fallback model. Retry budget per model: 0.2 per request, max 20 |
| Concurrency | AIMD per endpoint: start 32, +1 per `limit` successes, ×0.7 on overload, at most once per second. After a restart, load above 32 per endpoint gets 429 until the limit grows |
| Load shedding | Low priority keys get 429 `shed_low_priority` + `Retry-After: 1` when the account or the eligible endpoints are at 80% of their concurrency limit |
| Rate limits | RPM and TPM per key and per account. A request takes from all buckets or none. A refusal says which scope (`limit_scope`: `key` or `account`) |
| Deadlines | Total 120 s (client can lower it), first token 15 s, stall 15 s, JSON attempt 60 s. The OpenAI and Anthropic endpoints set their own: 90 s, 60 s, 120 s. A timed out request is not sent to the same endpoint again |
| Client deadline or disconnect | Recorded as `cancelled`. It does not hurt the endpoint's stats |

| Failure | Client sees |
|---|---|
| Provider down, slow, or 429 storm | Success from another endpoint |
| All endpoints open or paused | 503 `no_available_endpoint` + `Retry-After` |
| All endpoints at their concurrency limit | 429 `gateway_at_capacity` + `Retry-After` |
| All attempts got 429 | 429 `upstream_rate_limited` + `Retry-After` |
| All attempts fail | 502 `all_providers_failed` with per-attempt detail |
| Deadline passes before any output | 504 `deadline_exceeded` |
| Upstream 400, 413, 422 | Not retried |
| Stream drops after first token | Partial output, then `data: {"error": {...}}`, usage if the client asked for it, `[DONE]` |
| Same, with `stream_recovery: true` | One stream, same id: another endpoint of the same model continues from the text already sent. At most 1 recovery, text only, inside the deadline. Both attempts are billed, usage is marked `recovered`. The second model may repeat or rephrase a few words |
| Client disconnects | Upstream is cancelled at once. Tokens produced are billed. Before the first token, the prompt is billed. A JSON request whose disconnect the runtime does not report runs to the end and is billed in full |

## Billing

1. **Hold:** `UPDATE accounts SET reserved = reserved + :est WHERE balance - reserved >= :est`. Zero rows changed means 402.
2. **Settle:** the Postgres function `settle_request` writes the usage row and ledger row, updates the balance and releases the hold, in one call.
3. **Fail:** `fail_request` releases the hold. The client pays $0.

| Outcome | Charge |
|---|---|
| Success | Provider-reported usage |
| Failover, then success | Serving attempt only |
| Stream broken mid-way | Delivered tokens, flagged `estimated` when the provider sent no usage |
| Ambiguous timeout | $0 to the client. Invoice import sets the provider cost |

- Money is integer micro-USD. Each attempt stores its `pricing_version`.
- **Settle or fail cannot be written:** the client keeps its answer and the item goes to the queue. The consumer retries every 300 s, up to 100 times. There is no dead letter queue.
- Settle still charges after the hold expired. If the available balance is too small, the rest is recorded as a write-off in `billing_discrepancies`.
- **The queue refuses too:** the item is logged as `settlement lost, needs manual repair` with its data, and the hold expires uncharged.
- While a settle is queued, a retry cannot take the request's idempotency key. The list of queued settles is in the object's storage, so this also holds after a restart.

Tables: `accounts`, `api_keys`, `requests`, `attempts`, `reservations`, `usage_events`, `ledger_entries`, `pricing_versions`, `idempotency_keys`, `invoice_periods`, `provider_invoice_lines`, `billing_discrepancies`.

## Background jobs

The cron `0 * * * *` runs `src/jobs.ts` in the object. Jobs run in this order, each with a 60 s timeout. A failed job is logged and the others still run. Then the cron run fails with the names of the failed jobs.

| Job | What it does |
|---|---|
| `expire_holds` | Releases holds of requests that never closed. A hold lasts 15 min, so a stuck one lasts up to 75 min |
| `idempotency_purge` | Deletes idempotency keys older than 24 h |
| `ledger_audit` | Checks `balance = Σ ledger`, `reserved = Σ held`, and the last 24 h of usage events against charges. `pnpm ledger-audit` checks all usage events |
| `invoice_reconcile` | Compares imported invoice lines with attempts for providers that have an open invoice period |

## Observability

- **Logs:** one JSON line per event (`src/obs/logger.ts`), kept by Workers Logs. The `request` line has ids, attempts, routing, usage, charge and, for streams, `ttftMs` and `gatewayOverheadMs`. Other events: `http_error`, `guardrail`, `swallowed_error`, `breaker transition`, `settlement queued for retry`, `job failed`.
- **Dashboards:** local Grafana reads Postgres. Provider health, Spending, System SLOs.
- **Alerts (Grafana):** more than 5% failed requests in 15 min with at least 20 requests, a hold stuck 75 min past its expiry, a billing discrepancy in the last hour. They run only while Grafana runs.

## Security

| Area | State |
|---|---|
| API keys | Only the SHA-256 hash is stored, looked up by a unique index. A revocation through the admin API is immediate. A key disabled directly in Postgres works for up to 30 s more |
| Admin API | Bearer `ADMIN_TOKEN`, compared in constant time. 404 when no token is set, 401 when it is wrong |
| Provider keys | Worker secrets, sent only in the upstream request header, never logged |
| Logs | No prompt or completion text. The logger redacts `authorization`, `apiKey`, `messages`, `content` and `prompt` (top level and one level down) as a second guard |
| Input | Strict schema, unknown fields return 400. Body limit 10 MB. Bodies held in memory: 24 MB in total, 12 MB per account |
| Guardrails | Per key (`api_keys.guardrails`, off by default, set in Postgres: the admin API has no field for it). PII `redact` or `block` (email, card with Luhn check, SSN, phone), `maxInputTokens`, moderation `fail_open` or `fail_closed` through an OpenAI-style service (`MODERATION_URL`, 2 s timeout). PII and size run before admission. Moderation runs after the rate limit, before the hold. Outputs are not checked |
| Request ids | The gateway always mints `req_<uuid>`. A client `X-Request-Id` is stored in `requests.client_request_id` and echoed as `X-Client-Request-Id`, so tenants cannot collide |
| Stored completions | Idempotency keys keep the JSON response body for 24 h, then the hourly job deletes them. Streams and ZDR requests store no body |
| Mock provider | No public URL, only the service binding |
| Not done | Per-key IP allowlists |

## Degraded modes

| Part | Postgres down | Object restarts |
|---|---|---|
| API keys | Keys used in the last 30 s still work. Others get 503 `auth_unavailable` | Read again from Postgres |
| New chat requests | 503 `ledger_unavailable`, nothing is sent upstream | Work |
| Open streams | Continue. The settle goes to the queue | Cut. The hold expires uncharged |
| RPM, TPM, account cap | Unchanged | Start full |
| Breaker, concurrency, routing stats, affinity | Unchanged | Start fresh, learned again from traffic |
| Hourly jobs | Fail and are logged | Run at the next hour |
| `/readyz` | 503 `not_ready` | Ready |

## Limits and next steps

| Limit | Next step |
|---|---|
| One object serves all traffic | One object per account. See [scaling.md](scaling.md) |
| Sync Postgres hold on the hot path | A slice of credit per object. See [scaling.md](scaling.md) |
| Only mock providers were called | Run the evals and the switchback on real endpoints |
| Throughput is not measured on Cloudflare | Load-test with `pnpm load` |
| `stream.ts` is one function with closures over shared state | Split it into a class with explicit states |
