# Failure modes and effects (FMEA)

## Summary

- One row per component and failure: effect on the client, how it is seen, what limits the damage, what risk is left.
- Highest risks: a free plan limit stops everything, a whole model is down at its providers, the database is down, and nobody is told when a log line needs a person.
- The gateway is one Durable Object. When it stops, everything in its memory is lost and running streams are cut. Money is in Postgres and is not affected.
- Severity (S) and likelihood (L) are judgments from 1 to 5, not measurements. Risk = S x L.

## Table

| Component | Failure | Effect on client | Seen in | What limits the damage | Risk left | S | L | Risk |
|---|---|---|---|---|---|---|---|---|
| Client | Disconnects | Stream ends. Charged for the tokens delivered, or for the prompt when none were | `requests.outcome` = `client_disconnect` | The upstream request is cancelled. Neutral for the breaker | The provider may bill more than we saw. Usage is an estimate | 2 | 4 | 8 |
| Client | Retries without `Idempotency-Key` | May pay twice: two separate requests | Not seen | `Idempotency-Key` is supported. `X-Request-Id` is only a label | Up to the client | 2 | 3 | 6 |
| Client | Sends too much | Its own requests get 429 | Log `http_error`: `rate_limit_exceeded`, `account_concurrency_exceeded` | Limits per key and per account, at most 200 running requests per account, low priority keys refused first at 80% load | Nothing limits requests without a valid key. They use up the daily limits | 4 | 2 | 8 |
| Worker | Free plan limit of 100,000 requests per day | Every request gets Cloudflare error 1027 until 00:00 UTC | Cloudflare dashboard | None in the code | Full outage for hours. Workers Paid removes the daily limit | 5 | 2 | 10 |
| Durable Object | Restarts (deploy, crash, runtime update, quiet period) | Running streams are cut. The next request starts the object again | Requests that stay `pending`, then `expired` | Holds expire after 15 minutes and the hourly job releases them. Ledger, keys and the queue are outside the object | Work in progress is not charged. Credit stays on hold for up to 75 minutes | 3 | 4 | 12 |
| Durable Object | Memory resets at a restart | None directly | Not seen: no log line marks a restart | Breakers and routing stats learn again from traffic | Rate limits start full again, so a client can pass its limit for one minute. An open breaker is forgotten, so a bad endpoint gets traffic until it trips again | 2 | 4 | 8 |
| Durable Object | Over 128 MB of memory, or too busy | Slow or failed requests, then a restart | Dashboard: memory, errors | Request body limit of 10 MB, 24 MB of bodies in memory at once | One object takes all traffic. Its throughput has not been measured | 4 | 2 | 8 |
| Durable Object | Free plan limit (100,000 requests or 13,000 GB-s per day) | Every request fails until 00:00 UTC | Dashboard | One object in memory all day uses about 11,000 GB-s, which fits | Full outage for hours. Hourly jobs and settlement retries stop too | 5 | 2 | 10 |
| Durable Object | Warm up fails (pricing rows, tokenizers) | None | Log `warm up failed` | Runs in the background. The object still serves | `pricing_versions` misses the new price until the next restart | 1 | 2 | 2 |
| Postgres (Neon) | Asleep after 5 minutes without queries | First request is slower | `gatewayOverheadMs` in the log `request` | Wakes by itself | `/readyz` can return 503 once | 1 | 5 | 5 |
| Postgres (Neon) | Down, or out of monthly compute hours | New requests get 503 `ledger_unavailable`, or `auth_unavailable` for a key not in the cache. Running streams finish | Log `http_error`. `/readyz` 503 | No hold, no request: nothing runs unpaid. Failed settlements go to the queue | Outage until it is back. If compute hours ran out: until the next billing period or an upgrade | 5 | 2 | 10 |
| Postgres (Neon) | Storage full (1 GB) | Same as down, because holds cannot be written | Database size in the Neon console | None: `requests`, `attempts` and `usage_events` are never deleted. A request takes about 2 KB (local database: 660,000 requests in 1.2 GB) | Full after about 500,000 requests. Needs a cleanup rule or a paid plan | 5 | 2 | 10 |
| Postgres (Neon) | Slow or waiting on locks | First token is later, because the hold comes before the provider call | `gatewayOverheadMs`, `pg_stat_activity` | Statements stop after 30 s, lock waits after 5 s. All writers lock rows in the same order | All requests of one account update the same row | 3 | 2 | 6 |
| Hyperdrive | Free plan limit of 100,000 queries per day | Same as database down | Dashboard | None in the code | Each chat request runs at least 2 queries, so this limit comes first | 5 | 2 | 10 |
| Settle queue | Database down for more than about 8 hours | None | Log `settlement retry failed` | Tried every 5 minutes, up to 100 retries. Settlement runs once per request, so retries are safe | After the last retry the item is only in the logs, for at most 7 days. There is no dead letter queue | 4 | 1 | 4 |
| Settle queue | Refuses the item (daily limit of 10,000 operations, or a fault) | None | Log `settlement lost, needs manual repair` | The full item is in the log and can be sent again ([runbook 5](runbooks.md)) | Not charged unless someone repairs it. No alert on this line | 4 | 1 | 4 |
| Settle queue | Item lands after the hold expired | None | `billing_discrepancies.kind` = `write_off` if credit was short | Charged late, up to the available balance | The missing part is a loss | 2 | 2 | 4 |
| Hourly jobs | One fails or hangs | Credit stays on hold, old idempotency rows stay | Log `job failed`. Failed cron event. Alert on holds 75 minutes past expiry | 60 s limit per job. The others still run. The next run catches up | The alert fires only while the local Grafana runs | 3 | 2 | 6 |
| Hourly jobs | Ledger audit finds a violation | Wrong balance for an account | Log `job failed` with `job` = `ledger_audit` | Constraints in the tables, one transaction per settlement | Found up to an hour later. No alert on this line | 5 | 1 | 5 |
| Hourly jobs | No invoices to compare | None | `invoice_periods` is empty | The compare job is ready | No script imports invoices. Provider cost stays unchecked | 2 | 4 | 8 |
| Provider | Down (5xx, timeout) | None while another endpoint of the model works | Log `breaker transition`. Dashboard `gw-provider-health` | Failover before the first token, breaker, at most 3 attempts, retry budget | If all endpoints of the model are down: 502 or 503 | 3 | 4 | 12 |
| Provider | Fails after the first token | Part of the answer, then an error chunk | `requests.outcome` = `partial` | Charged for delivered tokens only. With `stream_recovery: true`, one other endpoint continues the text | No recovery during a tool call. A continued answer may repeat a few words | 3 | 3 | 9 |
| Provider | 429 for everyone | 429 `upstream_rate_limited`, or served by another endpoint | `attempts.http_status` = 429 | The endpoint pauses for `Retry-After` and its concurrency limit drops by 30% | No answer if every endpoint is limited | 3 | 3 | 9 |
| Provider | Sends no usage | Charge is based on an estimate | `usage_events.estimated` = 1 | Counted with the tokenizer if the endpoint has one, else 4 characters per token | Small over or under charge | 2 | 2 | 4 |
| Moderation service | Down | Keys with `fail_closed` get 503 `moderation_unavailable`. Keys with `fail_open` pass unchecked | Log `guardrail`, rule `moderation` | 2 s timeout. The choice is per key | `fail_open` lets content through | 2 | 2 | 4 |
| Deploy | Bad version | Any of the above, for everyone at once | Errors right after a deploy | `wrangler rollback` ([runbook 10](runbooks.md)). Tests and `pnpm smoke` | No gradual rollout: there is one object | 4 | 2 | 8 |
| Logs and alerts | Nobody looks | None | Not seen | Logs kept for at most 7 days. Three Grafana alerts, local only | A lost settlement or an audit violation can go unnoticed | 4 | 3 | 12 |

## Top risks and actions

| Risk | Action |
|---|---|
| Whole model down at its providers (12) | Ask clients to list a second model in `models`. Add endpoints from other providers |
| Object restarts (12) | Deploy at quiet times. Clients retry with an `Idempotency-Key` |
| Nobody looks at the logs (12) | Send an alert from Workers Logs on `settlement lost`, `settlement retry failed` and `job failed` |
| Free plan limits: Worker, object, Hyperdrive (10) | Move to Workers Paid before real traffic |
| Neon: down, out of hours, or full (10) | Move to a paid Neon plan before real traffic. Add a rule to delete or export old `requests` and `attempts` |
