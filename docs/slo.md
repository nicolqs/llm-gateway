# SLOs and error budget

## Summary

- Six SLOs: availability (two views), time added by the gateway, stream completion, settlement correctness, settlement lag.
- Five are measured with SQL on the Postgres tables. Time added by the gateway is measured in Workers Logs.
- The window is 30 days for SQL. Workers Logs keeps at most 7 days, so log measures use the last 7 days.
- The targets are assumptions. No production traffic has been measured, and they are not a promise to any customer.
- Nothing pages anyone. Three alert rules run in the local Grafana and fire only while it is up.

## SLOs

| # | SLO | Good | Counted | Target | Source |
|---|---|---|---|---|---|
| 1 | Availability, gateway-caused | Not failed by the gateway | Admitted requests, without client disconnects | 99.9% | `requests` |
| 2 | Availability, all causes | `outcome` = `success` | Same | 99.5% | `requests` |
| 3 | Time added by the gateway | `gatewayOverheadMs` at most 250 | Streams that sent a first token | 95% | Log `request` |
| 4 | Stream completion | `outcome` = `success` | Streams that sent output, without client disconnects | 99.5% | `requests` |
| 5 | Settlement correctness | Audit finds no violation | Every audit run | 100% | `pnpm ledger-audit`, log `job failed` |
| 6 | Settlement lag | Closed within 15 minutes and not `expired` | Requests older than 75 minutes | 99.9% | `requests` |

An admitted request is one that got its credit hold. Only those have a row in `requests`. Requests refused before that are in the logs only (see "Refused before admission").

Why these targets:

| SLO | Reason |
|---|---|
| 1 | Leaves room for deploys, which cut running streams |
| 2 | When every endpoint of a model fails, the gateway cannot help |
| 3 | Covers the credit hold, which is a database round trip. A sleeping Neon compute adds more: those requests spend the 5% |
| 4 | Providers drop streams. Requests with `stream_recovery: true` continue once on another endpoint |
| 5 | Money. There is no budget |
| 6 | A hold lives 15 minutes. A settlement later than that came from the queue, or never came |

## Who caused a failure

| Class | Codes | Counts against |
|---|---|---|
| Gateway | `internal_error`, `gateway_at_capacity`, and any request with `outcome` = `expired` (the object stopped before it settled, or the settlement is still in the queue) | SLO 1 and 2 |
| Provider | `all_providers_failed`, `no_available_endpoint`, `upstream_rate_limited`, `deadline_exceeded`, and codes of a stream that broke (`upstream_stream_stalled` and others) | SLO 2 |
| Request refused by the provider | `upstream_rejected_request` (the provider's 400, 413 or 422) | SLO 2 |
| Client left | `client_closed_request`, `client_disconnect` | Nothing |

Two codes count against SLO 2 even when the client caused them: `deadline_exceeded` with a short `X-Request-Timeout-Ms`, and `upstream_rejected_request`.

## Measure

Run with `psql` on the gateway's database.

SLO 1, 2 and 4, last 30 days:

```sql
WITH r AS (
  SELECT stream, outcome, COALESCE(error_code, '') AS code
  FROM requests
  WHERE created_at > extract(epoch from now()) * 1000 - 30 * 86400000::bigint
    AND outcome IS NOT NULL
    AND outcome <> 'client_disconnect'
    AND COALESCE(error_code, '') <> 'client_closed_request'
)
SELECT
  count(*) AS requests,
  round(100 * avg((NOT (outcome = 'expired' OR code IN ('internal_error', 'gateway_at_capacity')))::int), 3) AS slo1_gateway_pct,
  round(100 * avg((outcome = 'success')::int), 3) AS slo2_all_pct,
  round(100 * avg((outcome = 'success')::int) FILTER (WHERE stream = 1 AND outcome IN ('success', 'partial')), 3) AS slo4_streams_pct
FROM r;
```

SLO 6, last 30 days:

```sql
SELECT
  count(*) AS requests,
  round(100 * avg((status NOT IN ('pending', 'expired') AND closed_at - created_at <= 900000)::int), 3) AS slo6_pct
FROM requests
WHERE created_at BETWEEN extract(epoch from now()) * 1000 - 30 * 86400000::bigint
                     AND extract(epoch from now()) * 1000 - 4500000;
```

SLO 5: `pnpm ledger-audit` exits 0. The hourly job runs the same checks on the last 24 hours and logs `job failed` with `job` = `ledger_audit` when it finds a violation.

SLO 3, in Workers Logs (dashboard, Worker `llm-gateway`, Observability): filter `msg` = `request` and `stream` = `true`, then read the 95th percentile of `gatewayOverheadMs`. It is the time to first token minus the time spent waiting on providers. It starts inside the object, so it leaves out the hop from the client and the start of the object.

## Refused before admission

These have no row in `requests`. Count them in Workers Logs: filter `msg` = `http_error` and group by `code`.

| Code | Meaning |
|---|---|
| `ledger_unavailable` | The database could not take the hold. Gateway-caused |
| `moderation_unavailable` | The moderation service failed for a key set to `fail_closed`. Gateway-caused |
| `rate_limit_exceeded`, `account_concurrency_exceeded`, `request_exceeds_tpm_limit` | The client's own limits |
| `shed_low_priority` | A low priority key when load is at 80% or more. If it lasts, capacity is short |
| `insufficient_credits`, `spend_limit_exceeded` | The account's money |
| `invalid_api_key`, `missing_api_key`, `insufficient_scope`, and the 400, 404, 409, 413 and 422 codes | Client mistakes |

- An error the gateway did not expect is logged as `unhandled error` and returned as 500 `internal_error`. A key lookup while the database is down ends there.
- Requests that never reach the object (a daily limit, a Cloudflare fault) are in neither place. They show in the Worker's metrics in the dashboard.

SLO 1 therefore reads too high during a database outage or after a daily limit. Read it together with these counts.

## Error budget

| Target | Allowed in 30 days, as time | Allowed per 10,000 requests |
|---|---|---|
| 99.9% | 43.2 minutes | 10 |
| 99.5% | 3.6 hours | 50 |

At low traffic a few requests decide the result. With fewer than 1,000 requests in the window, one failure already breaks 99.9%: look at the failures one by one instead of the percentage.

## Alerts

Defined in `ops/grafana/provisioning/alerting/gateway.yml`. Grafana runs in the local Docker stack. It reads the database set by the `GRAFANA_PG_*` variables, by default the local one.

| Alert | Condition | Runbook |
|---|---|---|
| More than 5% of requests failed in the last 15 minutes | At least 20 admitted requests, for 5 minutes | [1, 2, 4 and 10](runbooks.md) |
| Credit is held past its expiry by more than 75 minutes | Any such hold | [7](runbooks.md) |
| A billing discrepancy was recorded in the last hour | Any | [5 and 6](runbooks.md) |

Log lines that need a person, with no alert on them: `settlement lost, needs manual repair`, `settlement retry failed`, `job failed`.

Dashboards: `gw-slo`, `gw-provider-health`, `gw-spend`. They are generated by `pnpm dashboards`.

While Grafana runs against Neon, its alert queries run every minute and keep the compute awake. The free 100 CU-hours last about 400 hours at the smallest size, less than a month.

## Policy

| State | What changes |
|---|---|
| Budget left | Normal |
| SLO 1 budget spent | Only fixes ship until the 30-day number is back above target |
| SLO 2 spent, SLO 1 fine | Work on providers: add endpoints, review the breaker settings. Deploys go on |
| SLO 6 spent | Look for restarts and for failed settlements ([runbooks 3 and 5](runbooks.md)) |
| Any audit violation | Billing deploys stop until the audit is clean ([runbook 6](runbooks.md)) |
