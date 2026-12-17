# Threat model

## Summary

- Assets: client API keys, the admin token, provider keys and the database password, prompts and answers, the ledger, stored idempotent responses, and the service itself.
- For each one: the threat, what protects it in the code today, and what is missing.
- Strongest today: keys stored as hashes, a strict request schema, money rules enforced by the database, no prompt fields in the logs.
- Main gaps: one admin token with full rights and no log of its use, no limit on requests without a valid key, and a database role that can change any row.

Trust boundary: the Worker, the Durable Object, the queue, Hyperdrive and Neon are trusted. Clients, providers and the moderation service are not. The Worker's URL is public, and so is the path `/admin`.

## Assets

| Asset | Where it is | Worst case |
|---|---|---|
| Client API keys (`sk-gw-...`) | With the client. The database has only the SHA-256 hash (`api_keys.key_hash`) | Someone spends the account's credit |
| Admin token | Worker secret `ADMIN_TOKEN`, and with the operator | Free credit and keys for anyone, all keys revoked |
| Provider keys | Worker secrets `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Spending on the gateway's provider account |
| Database password | Hyperdrive configuration, and the operator's `.env` (ignored by git) | Full read and write of all tables |
| Prompts and answers | In memory during the request. Answers of non-streaming requests with an `Idempotency-Key` are stored in `idempotency_keys.response_body` | Data leak |
| Ledger | `accounts`, `ledger_entries`, `reservations`, `usage_events` | Free use, double charge, wrong balance |

## Threats

| # | Asset | Type (STRIDE) | Threat | Protection today | Missing |
|---|---|---|---|---|---|
| 1 | Client keys | Spoofing | A stolen key is used | 192 random bits (`src/auth.ts`). Scopes, rate limits and an account spend limit. `pnpm revoke-key` works at once | No expiry date, no list of allowed IPs |
| 2 | Client keys | Information disclosure | A database dump shows the keys | Only the SHA-256 hash is stored. A fast hash is enough for 192 random bits | Nothing known |
| 3 | Admin token | Spoofing | The token leaks or is guessed | Digests are compared in constant time. Without a token, `/admin` returns 404 (`src/admin/server.ts`) | No limit on guesses, so the token must be long and random. One token for everyone, with full rights and no expiry |
| 4 | Admin token | Elevation of privilege | The holder creates an account with credit and a key, then spends on real providers | Rotate with `wrangler secret put ADMIN_TOKEN` ([runbook 9](runbooks.md)). Credits are in the ledger with their `ref` | No maximum credit, no second approval |
| 5 | Admin token | Repudiation | Nobody can tell who made an admin call | `created_at` on accounts, keys and credits | The gateway does not log admin calls. A revoked key keeps no time or author |
| 6 | Admin token | Spoofing | The development token `dev-admin-token` is used in production | It is set only by `pnpm dev`. The deployed token is a separate secret | Nothing refuses a weak token |
| 7 | Provider key | Information disclosure | The key shows up in a log or an error | Sent only in the provider's auth header. Request records hold no headers. `authorization` and `apiKey` are redacted in logs (`src/obs/logger.ts`) | Redaction covers the top level and one level down, not deeper and not inside lists |
| 8 | Provider key | Elevation of privilege | A client picks another upstream model or a larger `max_tokens` through `provider_options` | The schema refuses the fields that the gateway sets (`RESERVED_PROVIDER_OPTIONS` in `src/api/schema.ts`) | Nothing known |
| 9 | Prompts | Information disclosure | Prompt text in the logs | Request records hold ids, usage, attempts and routing. `messages`, `content` and `prompt` are redacted | A provider's error message is logged in `attempts[].errorMessage`. It can quote part of the request |
| 10 | Prompts | Information disclosure | A prompt goes to an endpoint that keeps data | `zdr_only` and `deny_data_collection` on the key cannot be loosened by a request. An endpoint without these flags counts as keeping data | The flags in `config/endpoints.ts` are our own statement, not checked against contracts |
| 11 | Prompts | Information disclosure | Personal data is sent to a provider or to moderation | Per key: PII `redact` or `block` runs before both | Off by default, and the admin API cannot set it: it needs SQL. Answers are not checked. Moderation sends the prompt to `MODERATION_URL` |
| 12 | Stored responses | Information disclosure | One account reads the response of another | The primary key is (`account_id`, `key`), and the account comes from the API key. Zero data retention requests store no body | Plain text for 24 to 25 hours (deleted by the hourly job) |
| 13 | Stored responses | Tampering | Same key with another body, to get a wrong answer | The body hash is compared. A mismatch is 422 `idempotency_key_reused` | Nothing known |
| 14 | Ledger | Tampering | Parallel requests spend more than the balance | One conditional `UPDATE` takes the hold. `CHECK` constraints on `accounts` | Nothing known |
| 15 | Ledger | Tampering | A repeated settlement charges twice | The request row is locked and settled once. `UNIQUE (account_id, kind, ref)` on `ledger_entries` | Nothing known |
| 16 | Ledger | Tampering | A client cuts the stream to pay less | Delivered tokens are charged, with `estimated` = 1 | The estimate can be too low for unusual text |
| 17 | Ledger | Tampering | Someone with the database password edits balances | The hourly audit compares balances with the ledger | The gateway connects as `neondb_owner`, which can change any row. A consistent edit of both sides passes the audit |
| 18 | Ledger | Repudiation | A customer disputes a charge | Each attempt is stored with its price version, usage and status. `GET /v1/generations/{id}` shows it to the same account only | No signed log |
| 19 | Ledger | Tampering | A false message in the settle queue | Only the Worker and people with access to the Cloudflare account can send | The consumer trusts the content, including the usage |
| 20 | Service | Denial of service | One account floods the gateway | Rate limits per key and account, 200 running requests per account, 10 MB body limit, 12 MB of bodies in memory per account, low priority refused first | Limits are in memory and start full after a restart |
| 21 | Service | Denial of service | Requests without a valid key use up the daily limits of the free plans | An unknown key is remembered for 5 s, so repeats do not read the database | No limit per IP. Random keys each cost a Worker request, an object request and a query. 100,000 of them stop the service for the day |
| 22 | Service | Tampering | A provider's answer is changed on the way | HTTPS to real providers. The mock provider has no public URL and is reached through a service binding | Nothing refuses an `http://` address in `config/endpoints.ts` |
| 23 | Service | Information disclosure | The local Grafana shows customer data | Listens on 127.0.0.1 only | No login. When it points at Neon, anyone on that machine can read the spending |

## Gaps, in order

| # | Gap | Fix | Effort |
|---|---|---|---|
| 1 | Requests without a valid key can use up the daily limits (21) | A rate rule in front of the Worker, and a paid plan | Low |
| 2 | Admin calls leave no trace (5) | Log each call with its route and target id. Store when a key was revoked | Low |
| 3 | The database role can change everything (17) | A separate role for the gateway, with insert only on `ledger_entries` | Low |
| 4 | One admin token with full rights (3, 4) | Put `/admin` behind Cloudflare Access, with one identity per person | Medium |
| 5 | Provider error messages in the logs (9) | Log the error code only | Low |
| 6 | Stored responses in plain text (12) | Encrypt `response_body`, or keep it for less time | Medium |
| 7 | Answers are not checked for personal data (11) | Check non-streaming answers first | Medium |
