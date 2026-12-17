# Scaling

## Summary

- The gateway runs in one Durable Object behind a forwarding Worker. That is built for low traffic on free plans.
- The first limits it meets are the daily quotas of the free plans, then the single object, then the credit hold in Postgres.
- Everything under "Not built" is a plan for higher load. None of it exists in the code.

## What is built

| State | Lives in | Survives a restart of the object |
|---|---|---|
| Rate limits, account concurrency, endpoint caps, retry budget | Memory of the one Durable Object | No. Buckets start full |
| Breaker state, routing stats, sticky routing, API key cache | Memory of the one Durable Object | No. Learned again from traffic |
| Accounts, keys, holds, requests, attempts, ledger, idempotency keys | Neon Postgres, through Hyperdrive | Yes |
| Settlements that failed and wait for a retry | Cloudflare Queue `llm-gateway-settle`, their request ids also in the object's storage | Yes |

Because there is one object, every limit is exact and no state has to be shared.

## Limits today

Platform limits are from the Cloudflare docs, read 2026-12-16.

| Limit | Value | What happens there |
|---|---|---|
| Worker requests, free plan | 100,000 per day | Requests are refused until 00:00 UTC |
| Durable Object requests, free plan | 100,000 per day | Same |
| Hyperdrive queries, free plan | 100,000 per day | Admission fails. Each chat request runs several queries, so this quota is met first |
| Queue operations, free plan | 10,000 per day | Only failed settlements use the queue |
| One Durable Object | About 1,000 requests/s (soft limit), 128 MB of memory | Requests wait or fail. Long streams and large bodies use up the memory first |
| Neon free compute | Sleeps after 5 minutes without queries | The first request after a pause is slower |

The throughput on Cloudflare has not been measured.

## Load model

These are planning assumptions, not measurements: 20% of users active per day, 20 requests each, a peak of 3x the average, and streams of 10 s.

| Users | Requests/day | Avg req/s | Peak req/s | Concurrent streams |
|---|---|---|---|---|
| 100K | 400K | 5 | 15 | 150 |
| 100M | 400M | 4.6K | 14K | 140K |

## Not built: what to change, in order

| Step | When | Change | Cost of the change |
|---|---|---|---|
| 1 | Near the free daily quotas | Move to Workers Paid (minimum $5 per month) and a paid Neon plan | None in code |
| 2 | One object runs short of memory or CPU | One object per account, chosen by the API key. Account limits stay exact | Breaker and routing stats are then learned per object, so they need a shared summary. Endpoint caps need one object per endpoint |
| 3 | The credit hold limits throughput | Give each account's object a slice of credit, and write usage to Postgres through a queue | An account's credit is split between its slice and its balance, so a low balance needs more care. The ledger is a few seconds behind |
| 4 | `requests` and `attempts` grow large | Partition both by month, and move analytics to a column store | Queries need a date range |
| 5 | One region is too far or too risky | Objects and a database per region, with credit slices per region | Cross-region reconciliation |

Providers have their own rate limits. At the 100M row of the load model, several accounts per provider are needed, whatever the gateway does.

## How to prove a step

- Load-test against the mock provider with `pnpm load`, on a local gateway.
- After each test, run `pnpm ledger-audit`. It must report no violations.
- Change the schema in two releases: first add, then remove once no code reads the old form.
