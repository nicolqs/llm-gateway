# Benchmarks

Measured on 2026-12-16 on one Apple M4 Pro. Everything ran on that machine: the gateway in the local Workers runtime (`pnpm dev`), the mock providers, Postgres and k6. Nothing here was measured on Cloudflare. Only the [real model check](#real-model-check) called a real provider.

## Streaming load

Constant users for 20 s each, 60 tokens per stream at 100 tokens/s. The users share 10 API keys on 10 accounts.

| Users | Streams | Streams/s | Failed | TTFT p50 | TTFT p95 | TTFT p99 | Whole stream p50 |
| ----- | ------- | --------- | ------ | -------- | -------- | -------- | ---------------- |
| 20    | 549     | 27        | 0      | 14 ms    | 26 ms    | 75 ms    | 716 ms           |
| 50    | 1,377   | 66        | 0      | 15 ms    | 28 ms    | 49 ms    | 700 ms           |
| 100   | 1,972   | 95        | 0      | 68 ms    | 108 ms   | 140 ms   | 987 ms           |

- TTFT is the time to first token as the client sees it, including the mock provider's own delay.
- Streams get slower between 50 and 100 users: the local setup is close to its limit there.
- The ledger audit after the runs found no violations.

## Rate limit

One key limited to 60 requests per minute sends 5 per second for 30 s, next to 20 normal users.

| Check                                | Result |
| ------------------------------------ | ------ |
| Limited key: requests refused (429)  | 41%    |
| Refusals that carry `Retry-After`    | 100%   |
| Normal users: streams completed      | 100%   |

## Failover

50 streaming users on three endpoints. One endpoint goes down at 5 s and comes back at 15 s. The app runs in Node with the test harness.

| Check                                     | Result |
| ----------------------------------------- | ------ |
| Requests, total                           | 4,064  |
| Requests during the outage                | 1,150  |
| Failed requests                           | 0      |
| Breaker opened after the outage began     | 0.3 s  |
| Breaker closed after the endpoint is back | 6.8 s  |

## Routing policies, simulated

The real router and breaker against a provider model in virtual time: 300 s, 15 requests/s, doubled in the middle third, with a 30 s outage of the cheapest provider.

| Policy                         | Success | TTFT p50 | TTFT p95 | Cost per success |
| ------------------------------ | ------- | -------- | -------- | ---------------- |
| Adaptive (default)             | 87.4%   | 825 ms   | 2,363 ms | 1,559 micro-USD  |
| Adaptive, no damping           | 86.2%   | 690 ms   | 3,122 ms | 1,554 micro-USD  |
| Adaptive, no exploration floor | 87.7%   | 762 ms   | 2,461 ms | 1,560 micro-USD  |
| Cheapest first                 | 84.1%   | 892 ms   | 3,770 ms | 1,606 micro-USD  |
| Uniform random                 | 87.4%   | 550 ms   | 3,371 ms | 1,580 micro-USD  |

The default has the best p95. Uniform random has the same success rate and a better median.

## Routing policies, switchback

Two policies take turns in 16 blocks of 6 s on the same live system, with 60 users. 9,362 samples, after dropping the start of each block.

| Metric                    | Adaptive (default) | Price only | Difference (95% CI)      |
| ------------------------- | ------------------ | ---------- | ------------------------ |
| Cost per success          | 64.6 micro-USD     | 57.6       | -7.0 (-7.6 to -6.4)      |
| TTFT p50                  | 121.8 ms           | 122.4 ms   | +0.6 ms (+0.1 to +1.2)   |
| Requests that hit a 429   | 0.14%              | 0.11%      | -0.03 points, not significant |
| Success                   | 100%               | 100%       | 0                        |

With healthy providers, price only is 11% cheaper and 0.6 ms slower at the median. The default pays for speed that this test hardly shows.

## Reproduce

```bash
pnpm dev                                              # in one terminal
export API_KEY=$(pnpm --silent seed bench | jq -r .apiKey)
MODE=constant PEAK_VUS=20 HOLD=20s pnpm load
pnpm failover
pnpm replay
pnpm switchback
```

`pnpm seed` limits a key to 600 requests per minute. For more than 20 users, raise `rpm_limit` in `api_keys` or pass several keys in `API_KEYS`.

## Real model check

Six short requests to `openai/gpt-6-luna` through a local gateway, one run. Total charge: 67 micro-USD.

| Request | Result | TTFT | Output tokens | Charge |
|---|---|---|---|---|
| JSON answer | 200 | - | 9 | 6 micro-USD |
| Stream | 200 | 983 ms | 8 | 6 micro-USD |
| Stream, high reasoning effort | 200, right answer | 837 ms | 47, of which 37 reasoning | 26 micro-USD |
| JSON schema | 200, valid JSON | - | 15 | 12 micro-USD |
| Client leaves mid-stream | Hold released, partial charge | 589 ms | Estimated | 5 micro-USD |
| Stream, `max_tokens: 20` | Stops at 20, `length` | 983 ms | 20 | 12 micro-USD |

- The five finished requests are charged on the token counts OpenAI reported.
- OpenAI sends no usage for a cut stream, so the gateway counts the delivered text with `o200k_base`. The run above used the character estimate, which gave 6 tokens. For the same text `o200k_base` gives 16.
- Not covered: cached prompts, images, slow first tokens, Anthropic.
