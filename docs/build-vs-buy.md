# Build vs buy

## Summary

- Compared: this gateway, LiteLLM proxy, Envoy AI Gateway (renamed Agent Router), Kong AI Gateway, and a hosted multi-provider router (SaaS, generic).
- Where building wins: an exact, transactional billing ledger with a sync credit hold, and routing on cost per good answer.
- Where buying is close or ahead: routing strategies, rate limits, circuit breaking. Mid-stream continuation is opt-in in both this gateway and LiteLLM.
- No product documents an exactly-once money ledger. LiteLLM documents batched spend writes.
- Recommendation at the end: buy when billing is internal showback, not customer money.

Product claims were checked on official docs on 2026-11-18. "Not found" means the docs did not say; it does not mean the feature is absent.

## Comparison

| Area | This gateway | LiteLLM proxy | Envoy AI Gateway / Agent Router | Kong AI Gateway | Hosted router (SaaS) |
|---|---|---|---|---|---|
| Routing | Cost per good answer (price, latency, failure, quality ÷ success prob), weighted draw, 1 s tick, damping, cache affinity ([design.md](design.md)) | `simple-shuffle`, `least-busy`, `latency-based-routing`, `cost-based-routing`, `usage-based-routing-v2` [1] | Priority failover ("The first backend is treated as primary") [5]. InferencePool for self-hosted models routes on KV cache use and queue [6] | round-robin, consistent-hashing, least-connections, lowest-latency, lowest-usage, semantic, priority (AI Proxy Advanced) [9] | Vendor-defined, not inspectable |
| Failover before first token | Yes, breaker + retry budget + AIMD | Yes [2] | Yes, on retry policy (5xx, connect failure) [5] | Yes, `failover_criteria` [9] | Vendor-defined |
| Failover after first token | Opt-in `stream_recovery: true`: another endpoint of the same model continues from the text already sent, text only, at most once. Default: error chunk, `[DONE]` | Opt-in `enable_mid_stream_fallback_continuation`: "sends the text so far as a prefill", text only [2] | Not found | Kong Gateway "doesn't retry because bytes have already been sent" (general proxy docs) [10]. Nothing AI-specific found | Not verified |
| Billing ledger exactness | Postgres: conditional hold before dispatch, one idempotent settle, `UNIQUE(account, kind, ref)`, hourly audit, failed settles retried from a queue | Spend written in batches: "every 60 seconds instead of on every request"; optional Redis buffer [3]. No exactly-once claim found | Token counts for limits; budgets in tokens, not money [7]. No spend DB found | Cost per request and budgets with alerts [11]. How spend is written: not found | Vendor bills you. You still need your own ledger to bill your customers |
| Rate limits | Per key and per account RPM/TPM token buckets in one Durable Object, `RateLimit-*` headers, account concurrency cap, low priority shedding | Per key, user, team; Redis across instances [4] | Token-based, global, Redis required [7] | Token and cost based, per consumer or group; local, cluster, Redis [12] | Vendor-defined |
| Circuit breaker | Absolute + peer-relative trip, half-open probe, 429 pauses only. State in the memory of one Durable Object | Cooldown shared through Redis [2] | Envoy Gateway `circuitBreaker` (connection limits) [8]. Not in AI Gateway docs | `max_fails` / `fail_timeout` (3.13+) [9] | Vendor-defined |
| License | MIT (this repo) | MIT, except `enterprise/`; SSO > 5 users, audit logs, tag budgets are paid [13] | Apache 2.0 [8] | Apache 2.0 core; AI Proxy Advanced and AI Rate Limiting Advanced are Enterprise only [12] | Proprietary |
| Ops footprint | Cloudflare Worker, Durable Object and Queue + Postgres (Neon). No servers | Python proxy + Postgres + Redis for > 1 instance [3] | Kubernetes + Envoy Gateway (+ Redis for limits) [8] | Kong data plane + Konnect or self-managed control plane [11] | None to run |
| Metrics | SQL on the gateway's own tables in Grafana, JSON logs in Workers Logs | Prometheus callback, OTel [14] | OTel GenAI metrics incl. TTFT, exported to Prometheus [15] | Gen AI OTLP metrics [11] | Vendor dashboard |
| Lock-in | Cloudflare for the runtime. Business logic is plain TypeScript and the ledger is plain Postgres | Low (OSS), config format | Low (OSS), Kubernetes CRDs | Medium: Enterprise plugins, Konnect | High: billing, keys and logs at the vendor |
| Data path | Your Cloudflare and Neon accounts | Your VPC | Your cluster | Your environment ("data planes run in your environment") [11] | Prompts pass through the vendor |

## Cost to own

| Item | Build (this repo) | Buy OSS (LiteLLM, Envoy) | Buy commercial (Kong Enterprise, SaaS) |
|---|---|---|---|
| Infra at 100K users | Not estimated. Low traffic fits the free plans ([scaling.md](scaling.md)) | Compute, Postgres and Redis. Not estimated | Kong: license price not looked up. SaaS: fees vary; one hosted gateway documents "no markup and no platform fee on tokens" but bills add-on surcharges [16] |
| People | Assumption: 1 to 2 engineers ongoing for routing, billing, on-call | Assumption: 0.5 engineer for upgrades, patches, config | Assumption: 0.25 engineer plus vendor management |
| Risk owned | All of it | Upstream bugs; spend durability issues reported in the LiteLLM repo (issues #35531, #50317, from repo issues, not docs) | Vendor roadmap and outages |

## When to buy instead

| Situation | Choose |
|---|---|
| Spend tracking is internal showback; a lost minute of spend is fine | LiteLLM proxy |
| Already on Kubernetes with Envoy Gateway; need token limits and provider failover; no money ledger | Envoy AI Gateway / Agent Router |
| Already run Kong; want semantic routing and governance plugins; accept Enterprise license | Kong AI Gateway |
| Small team, low volume, no data residency limits, no need to bill customers | Hosted router |
| You resell model usage to customers, need no overdraft and exactly-once charges, and route on cost per good answer | Build (this repo), or buy for the proxy and keep the ledger in-house |

A middle path worth testing first: run an OSS proxy for routing and failover, and keep this repo's ledger (`src/billing/`) as the billing service, fed by its spend callback. Not tested here.

## Sources

| # | URL |
|---|---|
| 1 | https://docs.litellm.ai/docs/routing |
| 2 | https://docs.litellm.ai/docs/router/learn/reliability |
| 3 | https://docs.litellm.ai/docs/proxy/prod , https://docs.litellm.ai/docs/proxy/db_deadlocks |
| 4 | https://docs.litellm.ai/docs/proxy/users |
| 5 | https://theagentrouter.ai/docs/capabilities/traffic/provider-fallback (aigateway.envoyproxy.io redirects here) |
| 6 | https://theagentrouter.ai/docs/capabilities/inference/inferencepool-support |
| 7 | https://theagentrouter.ai/docs/capabilities/traffic/usage-based-ratelimiting |
| 8 | https://github.com/envoyproxy/ai-gateway (rename, license); https://github.com/envoyproxy/gateway/blob/main/site/content/en/v1.8/concepts/gateway_api_extensions/backend-traffic-policy.md (circuit breaker) |
| 9 | https://developer.konghq.com/plugins/ai-proxy-advanced/ |
| 10 | https://developer.konghq.com/gateway/traffic-control/proxying/ |
| 11 | https://developer.konghq.com/ai-gateway/ |
| 12 | https://developer.konghq.com/plugins/ai-rate-limiting-advanced/ , https://raw.githubusercontent.com/Kong/kong/master/LICENSE |
| 13 | https://github.com/BerriAI/litellm/blob/main/LICENSE , https://docs.litellm.ai/docs/enterprise |
| 14 | https://docs.litellm.ai/docs/proxy/prometheus |
| 15 | https://theagentrouter.ai/docs/capabilities/observability/metrics |
| 16 | https://vercel.com/docs/ai-gateway/pricing |

Not verified: Envoy mid-stream failover and cost-based routing; Kong AI-plugin mid-stream behavior, how Kong writes spend, whether budgets need Konnect, Kong license prices; any product's exactly-once spend guarantee.
