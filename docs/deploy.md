# Deploy

1. Create a Postgres 18 or 19 database and run `DATABASE_URL=... pnpm migrate` against it.
2. Create a Hyperdrive config for it with query caching off, and put its id in `wrangler.jsonc`.
3. Create the queue: `pnpm wrangler queues create llm-gateway-settle`.
4. Run `pnpm run deploy`. It deploys the mock provider, then the gateway.
5. Set the secret `pnpm wrangler secret put ADMIN_TOKEN`. Without it the admin API answers 404.

| Optional setting                       | Does                                                           |
| -------------------------------------- | -------------------------------------------------------------- |
| `OPENAI_API_KEY`                       | Turns on the model `openai/gpt-6-luna`                         |
| `ANTHROPIC_API_KEY`                    | Turns on the model `anthropic/claude-opus-5-5`                 |
| `MODERATION_URL`, `MODERATION_API_KEY` | Moderation service for keys that have the moderation guardrail |
| `MARKUP_BPS`                           | Markup on the provider cost, in basis points. Default 0        |

The scripts read `DATABASE_URL`, `GATEWAY_URL` and `ADMIN_TOKEN` from `.env` (see [.env.example](../.env.example)). Endpoints and prices are in [config/endpoints.ts](../config/endpoints.ts).
