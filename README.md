# llm-gateway

[![ci](https://github.com/nicolqs/llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/nicolqs/llm-gateway/actions/workflows/ci.yml)

A deep dive into the engineering behind LLM gateways: routing, failover, streaming and exact billing, designed and built end to end.

**[Interactive diagrams](https://nicolqs.github.io/llm-gateway/)** · [Design](docs/design.md) · [API](docs/api.md) · [Benchmarks](docs/benchmarks.md)

Services like OpenRouter put one API in front of many model providers. It looks like a proxy. Then the questions start. Which provider gets the request? What if it dies halfway through an answer? Who pays for half an answer? How do you stop two parallel requests from spending the same dollar?

This repo is my answer in code: one OpenAI-compatible API over several providers, with routing, failover, streaming, rate limits and exact billing. It runs on one laptop with mock providers, so you need no API keys and spend nothing. It can also run on the free plans of Cloudflare and Neon.

I built it to sharpen my skills in distributed systems and AI infrastructure. It is an engineering study, not a hosted product.

## Try it

You need pnpm 12, Docker and jq. pnpm downloads the right Node version.

```bash
pnpm install
pnpm dev        # Postgres, schema, gateway and three mock providers, on http://localhost:8787
```

No LLM key is involved. The answers come from fake providers and are just `w0 w1 w2`: the interesting part is everything around them. To add a real model, put a key in `.env`: `OPENAI_API_KEY=...` turns on `openai/gpt-6-luna`, `ANTHROPIC_API_KEY=...` turns on `anthropic/claude-opus-5-5`. Those cost money.

In a second terminal:

```bash
KEY=$(pnpm --silent seed | jq -r .apiKey)     # an account with credit, and a key

curl -N localhost:8787/v1/chat/completions \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"model":"mock/chat","stream":true,"max_tokens":5,"stream_options":{"include_usage":true},
       "messages":[{"role":"user","content":"hi"}]}'
```

Tokens stream back, and the last chunk says what they cost (shortened here):

```
data: {"id":"gen-req_757e...","provider":"mock-a","choices":[{"delta":{"content":"w0 "}}]}
data: {"id":"gen-req_757e...","provider":"mock-a","choices":[{"delta":{"content":"w1 "}}]}
...
data: {"id":"gen-req_757e...","choices":[],"usage":{"prompt_tokens":8,"completion_tokens":5,"cost_micro_usd":12}}
data: [DONE]
```

Take the `id` and ask what happened: which provider answered, every attempt, how long it took, what was charged.

```bash
curl -s localhost:8787/v1/generations/<id> -H "authorization: Bearer $KEY" | jq
```

## How a request travels

<a href="docs/img/architecture-light.png?raw=true">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/architecture-dark.png">
    <img alt="Architecture: a Worker forwards every request to one Durable Object, which admits, routes, dispatches and settles it. Postgres holds the money, a queue holds charges that could not be written." src="docs/img/architecture-light.png">
  </picture>
</a>

1. **Admit.** Check the key and the rate limits, then put the worst-case cost of the request on hold. No credit, no request.
2. **Route.** Drop the endpoints that cannot serve it (context size, tools, region, data policy). Rank the rest.
3. **Dispatch.** Try one. If it fails before the first token, try another. The client never knows.
4. **Stream.** Translate the provider's format to OpenAI's and pass each token on.
5. **Settle.** Charge what was really used and release the rest of the hold.

The same steps with a provider that fails:

<a href="docs/img/request-sequence-light.png?raw=true">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/request-sequence-dark.png">
    <img alt="Sequence of one streamed request: the first provider fails before its first token, the second one answers, and the client sees one normal stream." src="docs/img/request-sequence-light.png">
  </picture>
</a>

Click a diagram to open it full size, or explore the [interactive versions](https://nicolqs.github.io/llm-gateway/).

## The interesting problems

### 1. The cheapest provider is not the one with the lowest price

A cheap provider that fails half the time is expensive: you pay in retries and waiting. So the router compares the expected cost of one _good_ answer:

```
cost = (price + latency + failure + quality) ÷ success probability
```

Traffic is then split by weight, not sent to the winner. If everyone goes to the best endpoint, it gets overloaded, becomes the worst, and everyone moves at once. Weights change by small steps, and every endpoint keeps at least 2% of the traffic, because that is the only way to notice that it got better.

Code: [`src/routing/cost.ts`](src/routing/cost.ts), [`src/routing/router.ts`](src/routing/router.ts)

### 2. The first token is a point of no return

Before the first token, a failure is easy to hide: try someone else. After it, the client already has half a sentence. Starting again would send the text twice.

So the gateway sends nothing, not even the response status, until a provider produces its first token. After that, a failure ends the stream with a clear error. With `stream_recovery: true`, another endpoint is asked to continue the text instead.

Code: [`src/gateway/execute.ts`](src/gateway/execute.ts), [`src/api/stream.ts`](src/api/stream.ts)

### 3. You only know the price at the end

The cost depends on tokens that do not exist yet. Charging after the answer lets ten parallel requests spend the same last dollar. So it works like a hotel deposit:

| Moment                      | What happens to the money                                              |
| --------------------------- | ---------------------------------------------------------------------- |
| Before the provider call    | The worst case is put on hold, in one SQL `UPDATE`                     |
| Answer complete             | Real usage is charged, the rest of the hold is released                |
| Every provider failed       | The hold is released, nothing is charged                               |
| Client leaves mid-stream    | The provider call is cancelled, delivered tokens are charged           |
| Postgres is down at the end | The client keeps its answer, the charge goes to a queue and is retried |

A charge can be retried any number of times and lands once. An hourly audit checks that every balance equals the sum of its ledger.

Code: [`src/billing/ledger.ts`](src/billing/ledger.ts), [`src/db/index.ts`](src/db/index.ts)

### 4. "Busy" and "broken" are different failures

| The provider says | It means              | The gateway                                                                  |
| ----------------- | --------------------- | ---------------------------------------------------------------------------- |
| 429               | I am busy             | Waits as long as asked (a minute at most) and sends fewer requests at once   |
| 5xx, timeout      | I am broken           | After 5 in a row, stops calling it, then tests it with one request at a time |
| 400               | Your request is wrong | Returns the error. Another provider would say the same                       |

Retries have a budget too. Without one, a bad day for a provider becomes a worse day, because each request can turn into three.

Code: [`src/reliability/`](src/reliability)

### 5. Streaming is hard on serverless

A free Cloudflare Worker gets 10 ms of CPU per request. Parsing and rewriting a stream of 100 tokens took a median of 36 ms.

So the Worker only forwards, and the whole gateway lives in one Durable Object: a single instance with its own memory and a larger CPU limit. This also makes the rest simpler. Rate limits, breakers and routing stats are plain variables, exact, with no Redis. The price: one object is the ceiling on throughput, and a restart clears its memory. Money is never in that memory.

Code: [`src/worker.ts`](src/worker.ts)

## What the experiments say

All on one laptop with mock providers. Full tables and how to rerun them: [docs/benchmarks.md](docs/benchmarks.md).

| Question                       | Answer                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Does failover work under load? | One of three endpoints went down for 10 s: 1,150 requests in that time, 0 failed                                      |
| How fast does it notice?       | The breaker opened after 0.3 s, and closed 6.8 s after the endpoint came back                                         |
| How fast is the first token?   | 15 ms median with 50 users streaming, 68 ms with 100                                                                  |
| Is adaptive routing worth it?  | In a simulated outage with a traffic spike, p95 first token was 2.4 s, against 3.8 s for cheapest first               |
| Is it always better?           | No. Picking at random had the same success rate. With healthy providers, price only was 11% cheaper and 0.6 ms slower |

The last row is my favorite. The clever router earns its place when things break. On a calm day, a simple rule does as well or better.

## How it is tested

360 tests, with 100% coverage of `src/` enforced in CI. Every push also runs an end-to-end smoke test in the local Workers runtime.

| Layer            | What it proves                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Billing          | 100 parallel requests on a nearly empty balance never overdraw it. A retry is never charged twice                                                                                                |
| Failures         | Outages, latency spikes, 429 storms, stalled and broken streams, clients that leave, a database that is down                                                                                     |
| Provider formats | The OpenAI and Anthropic adapters are checked against the stream formats in the official API docs                                                                                                |
| Live model       | `openai/gpt-6-luna` through the gateway: JSON, streaming, reasoning, JSON schema, a disconnect and a token limit ([results](docs/benchmarks.md#real-model-check)). Anthropic has no live run yet |
| Load             | 50 users streaming through a provider outage: 4,064 requests, 0 failed                                                                                                                           |

## Break it yourself

```bash
pnpm failover       # takes a provider down under load and brings it back
pnpm replay         # five routing policies through the same simulated outage
pnpm switchback     # two policies taking turns on the same live system
pnpm ledger-audit   # does every cent add up?
```

Dashboards: `docker compose up -d grafana`, then http://localhost:3300. They are plain SQL on the gateway's own tables.

## Find your way around

| Start here                                              | To see                                                |
| ------------------------------------------------------- | ----------------------------------------------------- |
| [`src/api/chat.ts`](src/api/chat.ts)                    | A whole request, top to bottom                        |
| [`src/providers/`](src/providers)                       | OpenAI and Anthropic formats turned into one          |
| [`config/endpoints.ts`](config/endpoints.ts)            | Models, prices and capabilities                       |
| [`llm-mock-provider/`](llm-mock-provider)               | Fake providers that can be slow, rate limited or down |
| [`test/chaos/`](test/chaos)                             | What happens when things break at the worst moment    |
| [`src/admin/`](src/admin), [`src/jobs.ts`](src/jobs.ts) | Admin API and hourly jobs, written with Effect        |

**Stack:** TypeScript, Hono, Effect, Cloudflare Workers, Durable Objects and Queues, Postgres on Neon, Biome, Vitest, k6.

| Doc                                                              | Read it for                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------- |
| [design.md](docs/design.md)                                      | How every part works, with the exact rules                        |
| [decisions.md](docs/decisions.md)                                | 40 trade-offs, each with the option not taken                     |
| [api.md](docs/api.md)                                            | Routes, limits, headers, admin API                                |
| [deploy.md](docs/deploy.md)                                      | Running it on Cloudflare and Neon                                 |
| [benchmarks.md](docs/benchmarks.md)                              | Every measurement                                                 |
| [scaling.md](docs/scaling.md)                                    | What breaks first with more traffic                               |
| [build-vs-buy.md](docs/build-vs-buy.md)                          | Compared with LiteLLM, Envoy AI Gateway, Kong and a hosted router |
| [fmea.md](docs/fmea.md), [threat-model.md](docs/threat-model.md) | What can go wrong, and who could make it                          |
| [runbooks.md](docs/runbooks.md), [slo.md](docs/slo.md)           | Operating it                                                      |

<details>
<summary>All commands</summary>

| Command                    | Does                                                               |
| -------------------------- | ------------------------------------------------------------------ |
| `pnpm dev`                 | Starts Postgres, updates the schema, runs the gateway              |
| `pnpm check`               | Types, lint and tests. Needs Postgres                              |
| `pnpm coverage`            | Tests with coverage of `src/`. Fails below 100%                    |
| `pnpm smoke`               | End-to-end check of a running gateway                              |
| `pnpm seed [name]`         | Creates an account and an API key                                  |
| `pnpm revoke-key <key id>` | Disables a key                                                     |
| `pnpm evals`               | Grades each endpoint's answers for the router. Needs `GATEWAY_KEY` |
| `pnpm load`                | k6 streaming load. Needs `API_KEY`                                 |
| `pnpm dashboards`          | Regenerates the Grafana dashboards                                 |
| `pnpm run deploy`          | Deploys to Cloudflare. See [deploy.md](docs/deploy.md)             |

</details>

## What it does not do

- **One object serves everything.** That sets the ceiling on throughput. [scaling.md](docs/scaling.md) has the way out.
- **Chat only.** No embeddings, images or batch.

## How this was built

With coding agents, in [Claude Code](https://claude.com/claude-code). I set the scope, the design and the trade-offs, and approved each step that mattered. The agents wrote most of the code and docs. The work ran as a loop:

```mermaid
flowchart LR
  A[Plan] --> B[Ground]
  B --> C[Build]
  C --> D[Verify]
  D -- fails --> C
  D --> E[Review]
  E -- findings --> C
  E --> F[Try for real]
  F -- surprises --> C
  F --> G[Ship]
```

1. **Plan.** The agent proposes a design and asks questions. Large changes start only after I approve the plan. The trade-offs are in [decisions.md](docs/decisions.md), each with the option not taken.
2. **Ground.** Before relying on a platform limit, a price or an API, agents read the current official docs instead of trusting the model's memory.
3. **Build in parallel.** Independent parts go to separate agents. Stream recovery and the background jobs were each built in their own git worktree, then merged.
4. **Verify by machine.** Types, lint, tests and the coverage gate decide if a change is done, not the agent's word for it.
5. **Review with fresh eyes.** Reviewer agents start without the author's context and look for what breaks. Reviews found a deadlock, a tokenizer crash and an idempotency bug that the tests had missed.
6. **Try it for real.** Experiments take providers down under load. The live OpenAI run showed that streams cut by the client were charged too little, which is now fixed and has a test.
7. **Ship with a human in the loop.** Agents do not push, deploy or spend money on their own. Each of those needs my yes.

## License

[MIT](LICENSE)
