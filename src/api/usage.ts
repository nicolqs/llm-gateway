import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import type { Db } from "../db/index.ts";
import { GatewayError } from "../errors.ts";
import type { Registry } from "../providers/registry.ts";

const usd = (micro: number | null) => (micro === null ? null : micro / 1e6);

interface RequestRow {
  id: string;
  model: string;
  stream: number;
  status: string;
  outcome: string | null;
  error_code: string | null;
  endpoint_id: string | null;
  created_at: number;
  closed_at: number | null;
}

interface UsageRow {
  endpoint_id: string;
  pricing_version: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  estimated: number;
  customer_charge_micro: number;
}

interface AttemptRow {
  id: string;
  endpoint_id: string;
  provider: string;
  status: string;
  http_status: number | null;
  error_code: string | null;
  started_at: number;
  duration_ms: number;
  ttft_ms: number | null;
}

/** GET /v1/generations/:id. Only the account that made the request can read it. */
export function generationHandler(db: Db, registry: Registry) {
  return async (c: Context<AppEnv>) => {
    const raw = c.req.param("id")!;
    const requestId = raw.startsWith("gen-") ? raw.slice(4) : raw;
    const row = await db.get<RequestRow>(
      "SELECT id, model, stream, status, outcome, error_code, endpoint_id, created_at, closed_at FROM requests WHERE id = ? AND account_id = ?",
      [requestId, c.get("key").accountId],
    );
    if (!row) throw new GatewayError(404, "generation_not_found", "No generation with this id for this account.");
    const [u, attempts] = await Promise.all([
      db.get<UsageRow>(
        "SELECT endpoint_id, pricing_version, input_tokens, output_tokens, cached_input_tokens, cache_write_tokens, reasoning_tokens, estimated, customer_charge_micro FROM usage_events WHERE request_id = ?",
        [requestId],
      ),
      db.all<AttemptRow>(
        "SELECT id, endpoint_id, provider, status, http_status, error_code, started_at, duration_ms, ttft_ms FROM attempts WHERE request_id = ? ORDER BY started_at, id",
        [requestId],
      ),
    ]);
    const endpointId = u?.endpoint_id ?? row.endpoint_id;
    const endpoint = endpointId ? registry.all().find((e) => e.id === endpointId) : undefined;
    return c.json({
      id: `gen-${row.id}`,
      request_id: row.id,
      // pending: running, or its settlement has not been written yet.
      status: row.status,
      outcome: row.outcome,
      error_code: row.error_code,
      requested_model: row.model,
      model: endpoint?.model ?? null,
      provider: endpoint?.provider ?? attempts.at(-1)?.provider ?? null,
      endpoint: endpointId,
      stream: row.stream === 1,
      created_at: new Date(row.created_at).toISOString(),
      finished_at: row.closed_at === null ? null : new Date(row.closed_at).toISOString(),
      latency_ms: row.closed_at === null ? null : row.closed_at - row.created_at,
      usage: u
        ? {
            prompt_tokens: u.input_tokens,
            completion_tokens: u.output_tokens,
            total_tokens: u.input_tokens + u.output_tokens,
            cached_tokens: u.cached_input_tokens,
            cache_write_tokens: u.cache_write_tokens,
            reasoning_tokens: u.reasoning_tokens,
            estimated: u.estimated === 1,
          }
        : null,
      cost_micro_usd: u?.customer_charge_micro ?? (row.status === "pending" ? null : 0),
      pricing_version: u?.pricing_version ?? null,
      attempts: attempts.map((a) => ({
        id: a.id,
        provider: a.provider,
        endpoint: a.endpoint_id,
        status: a.status,
        http_status: a.http_status,
        error_code: a.error_code,
        duration_ms: a.duration_ms,
        ttft_ms: a.ttft_ms,
      })),
    });
  };
}

/** GET /v1/credits for the key's account. */
export function creditsHandler(db: Db) {
  return async (c: Context<AppEnv>) => {
    const a = (await db.get<{
      balance_micro: number;
      reserved_micro: number;
      spent_micro: number;
      spend_limit_micro: number | null;
    }>("SELECT balance_micro, reserved_micro, spent_micro, spend_limit_micro FROM accounts WHERE id = ?", [c.get("key").accountId]))!;
    const available = a.balance_micro - a.reserved_micro;
    return c.json({
      balance_micro_usd: a.balance_micro,
      reserved_micro_usd: a.reserved_micro,
      available_micro_usd: available,
      spent_micro_usd: a.spent_micro,
      spend_limit_micro_usd: a.spend_limit_micro,
      balance_usd: usd(a.balance_micro),
      available_usd: usd(available),
      spent_usd: usd(a.spent_micro),
      spend_limit_usd: usd(a.spend_limit_micro),
    });
  };
}
