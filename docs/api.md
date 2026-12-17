# API

| Route                       | Does                                                                           |
| --------------------------- | ------------------------------------------------------------------------------ |
| `POST /v1/chat/completions` | OpenAI chat format, JSON or SSE                                                |
| `GET /v1/models`            | Models, endpoints, prices, capabilities, data policy                           |
| `GET /v1/generations/{id}`  | Status, served provider, tokens, charge and attempts of one request            |
| `GET /v1/credits`           | Balance, held, available, spent, limit                                         |
| `GET /healthz`              | Liveness                                                                       |
| `GET /readyz`               | Readiness: 503 `not_ready` when Postgres does not answer `SELECT 1` within 1 s |

Request extensions: `models[]` (fallback models), `session_id`, `provider` (`order`, `only`, `ignore`, `sort`, `max_price`, `regions`, `zdr`, `data_collection`), `provider_options.<provider>`, `stream_recovery` (continue a stream on another endpoint after a mid-stream failure). Unknown fields return 400.

Headers: `Idempotency-Key`, `X-Request-Timeout-Ms`, and `X-Request-Id` (a label: stored and echoed as `X-Client-Request-Id`; the gateway's own id is in the response `X-Request-Id`).

OpenAI fields also accepted: `n` (1 only; more returns 400), `logprobs`, `top_logprobs` (returned on OpenAI-format endpoints; Anthropic endpoints are skipped, or 400 if none is left), `logit_bias` (same), `reasoning_effort` (Anthropic: `output_config.effort`, with `none` and `minimal` sent as `low`), `store`, `metadata`, `service_tier` (`auto` or `default`; passed to OpenAI-format endpoints, dropped for Anthropic). Options that change the provider's price are refused, also in `provider_options`: `service_tier`, `speed`, `inference_geo`, `web_search_options`, and a 1 hour cache. A mid-stream error is an OpenAI-style `data: {"error": ...}` frame, then `[DONE]`. The usage chunk is sent only with `stream_options.include_usage`.

| Limit                                      | Where it is set                                                 | Client sees                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| RPM / TPM per key                          | `api_keys.rpm_limit`, `tpm_limit` (`pnpm seed` sets 600 and 1M) | 429 `rate_limit_exceeded`, `limit_scope: key`                                                    |
| RPM / TPM per account, across all its keys | `accounts.rpm_limit`, `tpm_limit`                               | 429 `rate_limit_exceeded`, `limit_scope: account`                                                |
| Running requests per account               | 200, default in `src/api/chat.ts`                               | 429 `account_concurrency_exceeded`                                                               |
| Request bodies in memory                   | 12 MB per account, 24 MB in total, default in `src/app.ts`      | 429 `too_many_large_requests`                                                                    |
| Key priority                               | `api_keys.priority`: `high` (default) or `low`                  | Low priority: 429 `shed_low_priority` when the account or the endpoints reach 80% of their limit |

Admitted responses carry `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` for the tightest request limit.

## Admin API

Bearer token `ADMIN_TOKEN`. Defined in `src/admin/api.ts`; `src/admin/client.ts` is a typed client generated from the same definition.

| Route                                      | Does                                                |
| ------------------------------------------ | --------------------------------------------------- |
| `POST /admin/accounts`                     | Creates an account, with optional credit and limits |
| `POST /admin/accounts/{accountId}/keys`    | Creates an API key. The key is shown once           |
| `POST /admin/accounts/{accountId}/credits` | Adds credit. The same `ref` is applied once         |
| `DELETE /admin/keys/{keyId}`               | Disables a key at once                              |
