# Runbooks

## Summary

- One runbook per failure: provider outage, all providers 429, the object restarted, database down or asleep, settlements waiting or lost, ledger audit violation, hourly jobs failing, free plan limit reached, leaked token or key, bad deploy.
- The gateway is one Durable Object (class `Gateway`, name `main`) behind the Worker `llm-gateway`. Data is in Neon Postgres, reached through Hyperdrive.
- There are two sources to check: the Postgres tables and Workers Logs.
- Nothing pages anyone. The three alerts run in the local Grafana and fire only while it is up ([slo.md](slo.md)).

## Shared commands

Wrangler needs Node 22.19 or later. Set these three variables to the deployed values first. Without them the scripts use the local stack.

```bash
export DATABASE_URL=...     # Neon connection string
export GATEWAY_URL=https://llm-gateway.<your-subdomain>.workers.dev
export ADMIN_TOKEN=...      # the Worker secret ADMIN_TOKEN

q() { docker compose exec -T postgres psql "$DATABASE_URL" -c "$1"; }   # needs: docker compose up -d postgres

curl -s "$GATEWAY_URL/healthz"                        # the Worker and the object answer
curl -s "$GATEWAY_URL/readyz"                         # 503 when the database fails or takes over 1 s
pnpm exec wrangler tail llm-gateway --format json     # live logs
pnpm exec wrangler deployments list                   # what is deployed, and since when
pnpm ledger-audit                                     # ledger checks, exits 1 on a violation
pnpm smoke                                            # end-to-end check. Creates an account and a key
```

Past logs: Cloudflare dashboard, Worker `llm-gateway`, Observability. Filter on the field `msg`. Logs are kept for at most 7 days.

Grafana on the deployed database: set the `GRAFANA_PG_*` variables listed in `docker-compose.yml`, run `docker compose up -d grafana`, open http://localhost:3300.

All times in the tables are epoch milliseconds.

## 1. Provider outage

| Item | Detail |
|---|---|
| Symptom | One endpoint returns 5xx or times out. Most requests still succeed through other endpoints |
| Seen in | Log `breaker transition`. Dashboard `gw-provider-health` |
| Expected behavior | The breaker opens after 5 failures in a row, or at 50% failures over at least 10 requests in 30 s. Traffic moves to the other endpoints of the model |

Checks:

```bash
q "SELECT endpoint_id, status, http_status, error_code, count(*) FROM attempts WHERE started_at > extract(epoch from now())*1000 - 600000 GROUP BY 1,2,3,4 ORDER BY 5 DESC;"
pnpm exec wrangler tail llm-gateway --format json --search "breaker transition"
```

Actions:

| Case | Action |
|---|---|
| One endpoint down, others healthy | None. The breaker sends one probe after its cooldown and closes after 2 successes |
| All endpoints of a model down | Clients get 502 `all_providers_failed` or 503 `no_available_endpoint`. Tell them to list a second model in `models` |
| Breaker opens and closes repeatedly | The cooldown doubles each time, up to 5 minutes. If it goes on, remove the endpoint from `config/endpoints.ts` and run `pnpm run deploy` |
| A real provider must be cut off now | `pnpm exec wrangler secret delete OPENAI_API_KEY` (or `ANTHROPIC_API_KEY`). Endpoints without their key are skipped |

Follow-up: attempts with `ambiguous = 1` may be on the provider's invoice. They are compared once the invoice is in `provider_invoice_lines`.

## 2. All providers 429

| Item | Detail |
|---|---|
| Symptom | Clients get 429 `upstream_rate_limited` or 503 `no_available_endpoint`, with `Retry-After` |
| Expected behavior | A 429 pauses the endpoint for `Retry-After` (at most 60 s) and cuts its concurrency limit by 30%. It never opens the breaker |

Checks:

```bash
q "SELECT endpoint_id, count(*) FROM attempts WHERE http_status = 429 AND started_at > extract(epoch from now())*1000 - 600000 GROUP BY 1;"
q "SELECT account_id, api_key_id, count(*) FROM requests WHERE created_at > extract(epoch from now())*1000 - 600000 GROUP BY 1,2 ORDER BY 3 DESC LIMIT 10;"
```

Actions:

1. One account causes it: lower its limits. The object reads the new values within 30 s.
   `q "UPDATE accounts SET rpm_limit = 60 WHERE id = '<account id>';"`
2. Background keys cause it: set them to low priority. They are refused first, with 429 `shed_low_priority`, when load reaches 80%.
   `q "UPDATE api_keys SET priority = 'low' WHERE id = '<key id>';"`
3. Real demand: ask the provider for more quota, or add an endpoint in `config/endpoints.ts` and run `pnpm run deploy`.

## 3. The object restarted

A deploy, a crash, a Cloudflare runtime update or a quiet period removes the object from memory. The next request starts it again.

| State | After a restart |
|---|---|
| Streams that were running | Cut. The client sees a broken stream |
| Their credit holds | Stay held. They expire 15 minutes after the request and the hourly job releases them, so at most 75 minutes after the request. The request becomes `expired` and is not charged |
| Rate limits and account concurrency | Reset: everyone has the full allowance again |
| Breakers, endpoint concurrency limits, routing stats | Start fresh and learn again from traffic |
| API key cache | Empty. The first use of each key reads the database |
| Failed settlements | Safe in the queue. Their request ids are in the object's storage, so a retry with the same `Idempotency-Key` still gets 409 |

No log line marks a restart. Signs are a deploy at that time, or requests that stay `pending` for more than 2 minutes (the total deadline of a request):

```bash
pnpm exec wrangler deployments list
q "SELECT id, account_id, model, to_timestamp(created_at/1000) AS started FROM requests WHERE status = 'pending' AND created_at < extract(epoch from now())*1000 - 120000 ORDER BY created_at;"
```

Actions:

1. Usually none. Clients retry, and holds are released by the next hourly jobs.
2. A customer is blocked by held credit: release the expired holds now. This is the same function the job calls.
   `q "SELECT expire_stale((extract(epoch from now())*1000)::bigint);"`
3. It restarts again and again: look for `unhandled error` and `warm up failed` in the logs, and at memory use in the dashboard (the object has 128 MB). If it began with a deploy, go to runbook 10.

## 4. Database down or asleep

| Item | Detail |
|---|---|
| Asleep | Neon Free stops the compute after 5 minutes without queries. The first request wakes it and is slower. `/readyz` can return 503 once. No action |
| Down | New requests get 503 `ledger_unavailable`. A key that is not in the cache gets 503 `auth_unavailable`, because the key lookup fails. Streams already running finish, and their settlements go to the queue |
| Out of compute hours | Neon Free has 100 CU-hours per month. Once used, the compute stays off until the next billing period or an upgrade. Connections fail with SQLSTATE `53000` |

Checks:

```bash
curl -s -w ' %{http_code}\n' "$GATEWAY_URL/readyz"    # run twice: the second call should find it awake
q "SELECT 1;"                                         # direct to Neon, without Hyperdrive
pnpm exec wrangler hyperdrive list                    # host and user the gateway connects with
q "SELECT state, wait_event_type, count(*) FROM pg_stat_activity GROUP BY 1,2;"
q "SELECT pg_size_pretty(pg_database_size(current_database()));"   # Neon Free stops at 1 GB per project
```

Actions:

1. `q` fails too: check the project in the Neon console (status, compute hours, storage). Upgrade the plan if a limit is reached.
2. `q` works but `/readyz` fails twice: the problem is between Cloudflare and Neon. Check the Hyperdrive page in the dashboard. If the Neon password changed, update the Hyperdrive configuration with `pnpm exec wrangler hyperdrive update`.
3. Slow, with lock waits: `pnpm migrate` sets `statement_timeout` to 30 s and `lock_timeout` to 5 s on the database. Run it again if they are missing (`q "SHOW lock_timeout;"`).
4. Back up within about 8 hours: the queue retries every settlement by itself. Longer than that: runbook 5.

Follow-up: `pnpm ledger-audit`, then runbook 5 to confirm that nothing was lost.

## 5. Settlements waiting, failing or lost

A settlement that cannot be written goes to the queue `llm-gateway-settle`. It is tried within seconds, then every 5 minutes, up to 100 retries (about 8 h 20 min). The free plan keeps a message for 24 hours. There is no dead letter queue: after the last retry the message is gone, and the log is the only copy.

| Log `msg` | Level | Meaning |
|---|---|---|
| `settlement queued for retry` | warn | The write failed and the item is in the queue |
| `settlement retry failed` | error | One retry failed. `attempts` is the count. Has the full `item` |
| `settlement lost, needs manual repair` | error | The queue refused it too. Has the full `item` |

Checks:

```bash
pnpm exec wrangler queues info llm-gateway-settle
pnpm exec wrangler tail llm-gateway --format json --search "settlement"
q "SELECT status, outcome, count(*) FROM requests WHERE created_at > extract(epoch from now())*1000 - 86400000 GROUP BY 1,2;"
q "SELECT ref, expected_micro, actual_micro, detail FROM billing_discrepancies WHERE kind = 'write_off' ORDER BY id DESC LIMIT 20;"
```

Messages that wait: Cloudflare dashboard, Queues, `llm-gateway-settle`, Messages, List.

Actions:

1. Fix the database first (runbook 4). The queue then empties by itself.
2. The same item fails while others pass: read `err` in `settlement retry failed`. Fix the cause and deploy before the 100th retry.
3. Lost item (`settlement lost`, or `settlement retry failed` with `attempts` at 101): take `item` from the log line.
   - `op` is `fail`: nothing to do. The hold expires and nothing is owed.
   - `op` is `settle`: send `item` again as a JSON message (dashboard, Queues, `llm-gateway-settle`, Messages, Send). Settlement runs once per request, so sending it twice is safe.
4. Check it: `q "SELECT status, outcome FROM requests WHERE id = '<request id>';"` must show `settled`.

Do this within 7 days: after that the log line is gone and the charge cannot be rebuilt.

If the hold had already expired, the charge is still taken, up to the available balance. The missing part is recorded as a `write_off`.

## 6. Ledger audit violation

| Item | Detail |
|---|---|
| Symptom | Log `job failed` with `job` = `ledger_audit`, or `pnpm ledger-audit` exits 1 |
| What is checked | Balance = sum of ledger entries. Reserved = sum of held reservations. Spent = sum of charges. No negative available balance. Every usage event has its charge. No closed request holds credit |
| Scope | The hourly job checks usage events of the last 24 hours. `pnpm ledger-audit` checks all of them |

Checks:

```bash
pnpm ledger-audit
q "SELECT id, kind, ref, amount_micro, to_timestamp(created_at/1000) AS at FROM ledger_entries WHERE account_id = '<account id>' ORDER BY id DESC LIMIT 50;"
q "SELECT q.id, q.status, r.amount_micro FROM requests q JOIN reservations r ON r.request_id = q.id WHERE q.status <> 'pending' AND r.status = 'held';"
pnpm exec wrangler deployments list
```

Actions:

1. Stop deploys that touch billing.
2. Find the first bad entry and compare its time with the deployments and with manual SQL.
3. Decide which side is wrong, then repair in one transaction:

| Wrong side | Repair |
|---|---|
| `accounts` (the ledger is right) | Set the column to the sum the audit prints |
| `ledger_entries` (a row is missing) | Insert a row with `kind` = `adjustment` and `ref` = the incident id. Never edit or delete a ledger row |

4. Run `pnpm ledger-audit` until it exits 0.

Follow-up: add a test that reproduces it.

## 7. Hourly jobs failing

The cron trigger runs at minute 0 of each hour: `expire_holds`, `idempotency_purge`, `ledger_audit`, `invoice_reconcile`, in that order. Each has 60 s. One that fails does not stop the next. If any failed, the cron run ends with the error `jobs failed: <names>`.

| Item | Detail |
|---|---|
| Symptom | Log `job failed` with `job` and `cause`. Failed cron events in the dashboard. Credit stays on hold |
| Alert | "Credit is held past its expiry by more than 75 minutes" (local Grafana) |

Checks:

```bash
q "SELECT count(*), min(to_timestamp(expires_at/1000)) FROM reservations WHERE status = 'held' AND expires_at < extract(epoch from now())*1000 - 4500000;"   # should be 0
q "SELECT count(*) FROM idempotency_keys WHERE created_at < extract(epoch from now())*1000 - 90000000;"                                                      # should be 0
q "SELECT provider, to_timestamp(period_end/1000) FROM invoice_periods WHERE reconciled_at IS NULL;"
```

Run a job by hand:

| Job | By hand |
|---|---|
| `expire_holds` | `q "SELECT expire_stale((extract(epoch from now())*1000)::bigint);"` |
| `idempotency_purge` | `q "DELETE FROM idempotency_keys WHERE created_at < extract(epoch from now())*1000 - 86400000;"` |
| `ledger_audit` | `pnpm ledger-audit` |
| `invoice_reconcile` | Wait for the next hour |

Actions:

1. `ledger_audit` failed with "violations": runbook 6.
2. All jobs failed: the database was down (runbook 4) or a daily limit was reached (runbook 8). The next run catches up.
3. No cron run at all: check the triggers of the Worker in the dashboard. `pnpm run deploy` sets them again from `wrangler.jsonc`.

## 8. Free plan limit reached

| Limit (free plan) | What breaks | Until |
|---|---|---|
| 100,000 Worker requests per day | Clients get Cloudflare error 1027 | 00:00 UTC |
| 100,000 object requests or 13,000 GB-s per day | The Worker cannot reach the object. Every request fails | 00:00 UTC |
| 100,000 Hyperdrive queries per day | As if the database were down: 503 `ledger_unavailable` | The daily reset |
| 10,000 queue operations per day | New failed settlements cannot be queued: `settlement lost` | The daily reset |
| Neon: 100 CU-hours per month, 1 GB | Runbook 4 | Next billing period, or an upgrade |

- Every chat request runs at least 2 queries (hold and settle), so the Hyperdrive limit comes before the request limits.
- Each retry of a settlement is a queue operation. About 100 settlements that use all their retries fill the daily queue limit.
- One object in memory all day uses about 11,000 GB-s, which fits.

Checks: usage pages for Workers, Durable Objects, Hyperdrive and Queues in the Cloudflare dashboard, and for the project in the Neon console.

Actions:

1. Find who sends the traffic: `q "SELECT account_id, api_key_id, count(*) FROM requests WHERE created_at > extract(epoch from now())*1000 - 86400000 GROUP BY 1,2 ORDER BY 3 DESC LIMIT 10;"`
2. One key is the cause: `pnpm revoke-key <key id>`. This goes through the object, so if the object is out of reach use `q "UPDATE api_keys SET disabled = 1 WHERE id = '<key id>';"`
3. Few rows but high usage: the traffic has no valid key. Look at `http_error` with `code` = `invalid_api_key` in the logs.
4. Real demand: move to Workers Paid (minimum $5 per month). This is a plan change, not a code change.

## 9. Leaked token or key

### Admin token

Who holds it can create accounts with credit, create keys, add credit and revoke keys. They cannot read prompts or existing keys.

1. Replace it now. This also restarts the object.
   `openssl rand -base64 32 | tee /dev/tty | pnpm exec wrangler secret put ADMIN_TOKEN`
2. To turn the admin API off instead, run `pnpm exec wrangler secret delete ADMIN_TOKEN`. Every `/admin` path then returns 404.
3. Find what was done since the leak (the example looks back 7 days):

```bash
q "SELECT id, name, balance_micro, to_timestamp(created_at/1000) AS at FROM accounts WHERE created_at > extract(epoch from now())*1000 - 604800000 ORDER BY created_at;"
q "SELECT id, account_id, disabled, to_timestamp(created_at/1000) AS at FROM api_keys WHERE created_at > extract(epoch from now())*1000 - 604800000 ORDER BY created_at;"
q "SELECT account_id, ref, amount_micro, to_timestamp(created_at/1000) AS at FROM ledger_entries WHERE kind = 'credit' AND created_at > extract(epoch from now())*1000 - 604800000 ORDER BY id;"
```

4. Revoke every key you do not know: `pnpm revoke-key <key id>` (with the new `ADMIN_TOKEN`).
5. Take back false credit: in one transaction, insert an `adjustment` row with the negative amount and lower `balance_micro` by the same amount. Then run `pnpm ledger-audit`.

Admin calls are not logged by the gateway, and a revoked key keeps no time or author.

### Client key

`pnpm revoke-key <key id>`. It takes effect at once. Find the id with `q "SELECT id, disabled FROM api_keys WHERE account_id = '<account id>';"`, then create a new key with `POST /admin/accounts/:accountId/keys`.

### Provider key

Revoke it at the provider first, then `pnpm exec wrangler secret put OPENAI_API_KEY` (or `ANTHROPIC_API_KEY`) with a new one.

### Database password

Reset it in Neon, then `pnpm exec wrangler hyperdrive update` with the new one. Requests fail between the two steps.

## 10. Bad deploy

| Item | Detail |
|---|---|
| Symptom | Errors, slow requests or audit violations right after `pnpm run deploy` |
| Rule | Roll back first, look for the cause after |

```bash
pnpm exec wrangler deployments list
pnpm exec wrangler rollback <version id>
pnpm smoke
pnpm ledger-audit
```

- A rollback restarts the object, like a deploy (runbook 3).
- It does not change the database. Keep schema changes additive, so that the version before still works.
- It cannot go back past a change to the Durable Object classes (`migrations` in `wrangler.jsonc`).
- The mock provider is a second Worker: `pnpm exec wrangler rollback <version id> --name llm-gateway-mock-provider`.

Follow-up: add the failing case to the tests or to `scripts/smoke.ts`.
