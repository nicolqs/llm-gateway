import { randomBytes } from "node:crypto";
import postgres from "postgres";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  balance_micro BIGINT NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
  reserved_micro BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro >= 0),
  spent_micro BIGINT NOT NULL DEFAULT 0,
  spend_limit_micro BIGINT,
  created_at BIGINT NOT NULL,
  CHECK (reserved_micro <= balance_micro)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  rpm_limit INTEGER,
  tpm_limit INTEGER,
  zdr_only INTEGER NOT NULL DEFAULT 0,
  deny_data_collection INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pricing_versions (
  endpoint_id TEXT NOT NULL,
  version TEXT NOT NULL,
  input_per_m BIGINT NOT NULL,
  output_per_m BIGINT NOT NULL,
  cached_input_per_m BIGINT NOT NULL,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (endpoint_id, version)
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  api_key_id TEXT NOT NULL,
  model TEXT NOT NULL,
  stream INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'failed', 'expired')),
  outcome TEXT,
  error_code TEXT,
  endpoint_id TEXT,
  est_input_tokens BIGINT NOT NULL,
  est_output_tokens BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  closed_at BIGINT
);

CREATE TABLE IF NOT EXISTS reservations (
  request_id TEXT PRIMARY KEY REFERENCES requests(id),
  account_id TEXT NOT NULL,
  amount_micro BIGINT NOT NULL CHECK (amount_micro >= 0),
  status TEXT NOT NULL CHECK (status IN ('held', 'settled', 'released')),
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS reservations_held ON reservations(expires_at) WHERE status = 'held';

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests(id),
  endpoint_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  pricing_version TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER,
  error_code TEXT,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  started_at BIGINT NOT NULL,
  duration_ms BIGINT NOT NULL,
  ttft_ms BIGINT,
  input_tokens BIGINT,
  output_tokens BIGINT,
  cached_input_tokens BIGINT,
  usage_estimated INTEGER NOT NULL DEFAULT 0,
  provider_cost_micro BIGINT,
  invoice_cost_micro BIGINT,
  reconciled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS attempts_request ON attempts(request_id);

CREATE TABLE IF NOT EXISTS usage_events (
  request_id TEXT PRIMARY KEY REFERENCES requests(id),
  account_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  pricing_version TEXT NOT NULL,
  input_tokens BIGINT NOT NULL,
  output_tokens BIGINT NOT NULL,
  cached_input_tokens BIGINT NOT NULL,
  cache_write_tokens BIGINT NOT NULL,
  reasoning_tokens BIGINT NOT NULL,
  estimated INTEGER NOT NULL,
  provider_cost_micro BIGINT NOT NULL,
  customer_charge_micro BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_events_created ON usage_events(created_at);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('credit', 'charge', 'adjustment')),
  ref TEXT NOT NULL,
  amount_micro BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (account_id, kind, ref)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status INTEGER,
  response_body TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_created ON idempotency_keys(created_at);

CREATE TABLE IF NOT EXISTS invoice_periods (
  provider TEXT NOT NULL,
  period_end BIGINT NOT NULL,
  imported_at BIGINT NOT NULL,
  reconciled_at BIGINT,
  PRIMARY KEY (provider, period_end)
);

ALTER TABLE pricing_versions ADD COLUMN IF NOT EXISTS cache_write_per_m BIGINT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS rpm_limit INTEGER;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS tpm_limit INTEGER;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS client_request_id TEXT;
CREATE INDEX IF NOT EXISTS requests_client_id ON requests(account_id, client_request_id) WHERE client_request_id IS NOT NULL;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS guardrails TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'high' CHECK (priority IN ('high', 'low'));

CREATE TABLE IF NOT EXISTS provider_invoice_lines (
  provider TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  input_tokens BIGINT NOT NULL,
  cached_input_tokens BIGINT NOT NULL,
  output_tokens BIGINT NOT NULL,
  cost_micro BIGINT NOT NULL,
  imported_at BIGINT NOT NULL,
  PRIMARY KEY (provider, attempt_id)
);

CREATE TABLE IF NOT EXISTS billing_discrepancies (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  expected_micro BIGINT,
  actual_micro BIGINT,
  detail TEXT,
  created_at BIGINT NOT NULL,
  UNIQUE (kind, ref)
);

CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at);
CREATE INDEX IF NOT EXISTS attempts_started ON attempts(started_at);

CREATE OR REPLACE FUNCTION insert_attempts(p_request_id TEXT, p_attempts JSONB) RETURNS VOID LANGUAGE sql AS $fn$
  INSERT INTO attempts (id, request_id, endpoint_id, provider, pricing_version, status, http_status, error_code, ambiguous, started_at,
    duration_ms, ttft_ms, input_tokens, output_tokens, cached_input_tokens, usage_estimated, provider_cost_micro)
  SELECT id, p_request_id, endpoint_id, provider, pricing_version, status, http_status, error_code, ambiguous, started_at,
    duration_ms, ttft_ms, input_tokens, output_tokens, cached_input_tokens, usage_estimated, provider_cost_micro
  FROM jsonb_to_recordset(p_attempts) AS a(id TEXT, endpoint_id TEXT, provider TEXT, pricing_version TEXT, status TEXT, http_status INTEGER,
    error_code TEXT, ambiguous INTEGER, started_at BIGINT, duration_ms BIGINT, ttft_ms BIGINT, input_tokens BIGINT, output_tokens BIGINT,
    cached_input_tokens BIGINT, usage_estimated INTEGER, provider_cost_micro BIGINT)
  ON CONFLICT DO NOTHING
$fn$;

-- Settles one request in one call. Lock order: request row, reservation, account row, then the ledger FK (same as credit).
CREATE OR REPLACE FUNCTION settle_request(
  p_request_id TEXT, p_outcome TEXT, p_error_code TEXT, p_endpoint_id TEXT, p_pricing_version TEXT, p_now BIGINT,
  p_cost BIGINT, p_wanted BIGINT, p_input BIGINT, p_output BIGINT, p_cached BIGINT, p_cache_write BIGINT, p_reasoning BIGINT,
  p_estimated INTEGER, p_attempts JSONB, OUT o_status TEXT, OUT o_charge BIGINT
) LANGUAGE plpgsql AS $fn$
DECLARE
  req requests%ROWTYPE;
  held BIGINT;
BEGIN
  SELECT * INTO req FROM requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN o_status := 'unknown_request'; RETURN; END IF;
  IF req.status = 'settled' THEN o_status := 'duplicate'; RETURN; END IF;

  PERFORM insert_attempts(p_request_id, p_attempts);
  UPDATE requests SET status = 'settled', outcome = p_outcome, error_code = p_error_code, endpoint_id = p_endpoint_id, closed_at = p_now
  WHERE id = p_request_id;
  UPDATE reservations SET status = 'settled' WHERE request_id = p_request_id AND status = 'held' RETURNING amount_micro INTO held;
  held := COALESCE(held, 0);

  UPDATE accounts
  SET reserved_micro = reserved_micro - held,
      balance_micro = balance_micro - LEAST(p_wanted, balance_micro - reserved_micro + held),
      spent_micro = spent_micro + LEAST(p_wanted, balance_micro - reserved_micro + held)
  WHERE id = req.account_id
  RETURNING new.spent_micro - old.spent_micro INTO o_charge;

  INSERT INTO ledger_entries (account_id, kind, ref, amount_micro, created_at) VALUES (req.account_id, 'charge', p_request_id, -o_charge, p_now);
  INSERT INTO usage_events (request_id, account_id, endpoint_id, pricing_version, input_tokens, output_tokens, cached_input_tokens,
    cache_write_tokens, reasoning_tokens, estimated, provider_cost_micro, customer_charge_micro, created_at)
  VALUES (p_request_id, req.account_id, p_endpoint_id, p_pricing_version, p_input, p_output, p_cached,
    p_cache_write, p_reasoning, p_estimated, p_cost, o_charge, p_now);
  IF o_charge < p_wanted THEN
    INSERT INTO billing_discrepancies (kind, ref, expected_micro, actual_micro, detail, created_at)
    VALUES ('write_off', p_request_id, p_wanted, o_charge,
      CASE WHEN req.status = 'pending' THEN 'actual cost above reservation and available balance' ELSE 'settled after ' || req.status END, p_now)
    ON CONFLICT DO NOTHING;
  END IF;
  o_status := 'settled';
END
$fn$;

CREATE OR REPLACE FUNCTION fail_request(p_request_id TEXT, p_error_code TEXT, p_now BIGINT, p_attempts JSONB) RETURNS TEXT LANGUAGE plpgsql AS $fn$
DECLARE
  req requests%ROWTYPE;
  held BIGINT;
BEGIN
  SELECT * INTO req FROM requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown_request'; END IF;
  IF req.status <> 'pending' THEN RETURN 'duplicate'; END IF;
  PERFORM insert_attempts(p_request_id, p_attempts);
  UPDATE requests SET status = 'failed', outcome = 'failed', error_code = p_error_code, closed_at = p_now WHERE id = p_request_id;
  UPDATE reservations SET status = 'released' WHERE request_id = p_request_id AND status = 'held' RETURNING amount_micro INTO held;
  IF held IS NOT NULL THEN
    UPDATE accounts SET reserved_micro = reserved_micro - held WHERE id = req.account_id;
  END IF;
  RETURN 'failed';
END
$fn$;

-- Locks every stale request row first, then the accounts, so it cannot deadlock with settle or fail.
CREATE OR REPLACE FUNCTION expire_stale(p_now BIGINT) RETURNS INTEGER LANGUAGE plpgsql AS $fn$
DECLARE
  ids TEXT[];
BEGIN
  SELECT array_agg(request_id) INTO ids FROM (
    SELECT r.request_id FROM reservations r JOIN requests q ON q.id = r.request_id
    WHERE r.status = 'held' AND r.expires_at <= p_now FOR UPDATE OF q
  ) stale;
  IF ids IS NULL THEN RETURN 0; END IF;
  UPDATE requests SET status = 'expired', outcome = 'expired', closed_at = p_now WHERE id = ANY (ids) AND status = 'pending';
  WITH released AS (
    UPDATE reservations SET status = 'released' WHERE request_id = ANY (ids) AND status = 'held' RETURNING account_id, amount_micro
  )
  UPDATE accounts a SET reserved_micro = a.reserved_micro - t.amount
  FROM (SELECT account_id, SUM(amount_micro) AS amount FROM released GROUP BY account_id) t
  WHERE a.id = t.account_id;
  RETURN cardinality(ids);
END
$fn$;
`;

export const DEFAULT_DATABASE_URL = "postgres://gateway:gateway@localhost:5432/gateway";

type Row = Record<string, unknown>;
type Params = readonly unknown[];

/** A small query layer over postgres.js. SQL uses `?` or `?N` placeholders, sent as prepared statements. */
export interface Db {
  all<T = Row>(text: string, params?: Params): Promise<T[]>;
  get<T = Row>(text: string, params?: Params): Promise<T | undefined>;
  /** Runs a statement and returns the number of rows it changed. */
  run(text: string, params?: Params): Promise<number>;
  /** Runs fn in one transaction. `mode` is passed to BEGIN, for example "isolation level repeatable read". */
  tx<T>(fn: (db: Db) => Promise<T>, mode?: string): Promise<T>;
  close(): Promise<void>;
  readonly closed: boolean;
}

const translated = new Map<string, string>();
function toPg(text: string): string {
  let out = translated.get(text);
  if (out === undefined) {
    let n = 0;
    out = text.replace(/\?(\d+)?/g, (_, num: string | undefined) => `$${num ?? ++n}`);
    translated.set(text, out);
  }
  return out;
}
const values = (params: Params) => params.map((p) => (p === undefined ? null : p)) as postgres.ParameterOrJSON<never>[];

function wrap(sql: postgres.Sql | postgres.TransactionSql, owner: { closed: boolean; end?: () => Promise<void> }, inTx = false): Db {
  const query = (text: string, params: Params = []) => sql.unsafe(toPg(text), values(params), { prepare: true });
  const db: Db = {
    all: async <T>(text: string, params?: Params) => (await query(text, params)) as unknown as T[],
    get: async <T>(text: string, params?: Params) => ((await query(text, params)) as unknown as T[])[0],
    run: async (text, params) => (await query(text, params)).count,
    tx: async <T>(fn: (db: Db) => Promise<T>, mode = "") => {
      if (inTx) return fn(db);
      return (await (sql as postgres.Sql).begin(mode, (t) => fn(wrap(t, owner, true)))) as T;
    },
    close: async () => {
      if (owner.closed) return;
      owner.closed = true;
      await owner.end?.();
    },
    get closed() {
      return owner.closed;
    },
  };
  return db;
}

export interface OpenOptions {
  /** Use this schema (created if missing) instead of public. */
  schema?: string;
  /** Drop the schema when the pool closes. For tests. */
  dropSchemaOnClose?: boolean;
  max?: number;
  /** Postgres statement_timeout for every connection. 0 turns it off. Default 30 s. */
  statementTimeoutMs?: number;
  /** Postgres lock_timeout for every connection. 0 turns it off. Default 5 s. */
  lockTimeoutMs?: number;
}

const parseInt8 = { to: 20, from: [20, 1700], parse: (v: string) => Number(v), serialize: (v: number) => String(v) };
const driver = { types: { int8: parseInt8 }, onnotice: () => {} };

export async function openDb(url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL, opts: OpenOptions = {}): Promise<Db> {
  const base = { ...driver, max: opts.max ?? 10 };
  if (opts.schema) {
    if (!/^[a-z_][a-z0-9_]*$/.test(opts.schema)) throw new Error(`invalid schema name ${opts.schema}`);
    const boot = postgres(url, { ...base, max: 1 });
    await boot.unsafe(`CREATE SCHEMA IF NOT EXISTS ${opts.schema}`);
    await boot.end();
  }
  const sql = postgres(url, {
    ...base,
    connection: {
      statement_timeout: opts.statementTimeoutMs ?? 30_000,
      lock_timeout: opts.lockTimeoutMs ?? 5_000,
      idle_in_transaction_session_timeout: 60_000,
      ...(opts.schema ? { search_path: opts.schema } : {}),
    },
  });
  await sql.begin(async (t) => {
    await t.unsafe("SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0");
    await t.unsafe("SELECT pg_advisory_xact_lock(727274)");
    await t.unsafe(SCHEMA);
  });
  const owner = {
    closed: false,
    end: async () => {
      if (opts.schema && opts.dropSchemaOnClose) await sql.unsafe(`DROP SCHEMA IF EXISTS ${opts.schema} CASCADE`).catch(() => {});
      await sql.end({ timeout: 5 });
    },
  };
  return wrap(sql, owner);
}

/** Connects without creating the schema. For Workers, where Hyperdrive holds the real connection pool. */
export function connectDb(url: string, max = 2): Db {
  const sql = postgres(url, { ...driver, max });
  return wrap(sql, { closed: false, end: () => sql.end({ timeout: 5 }) });
}

/** A database in a fresh schema of its own, dropped on close. */
export function openTestDb(url?: string): Promise<Db> {
  return openDb(url, { schema: `t_${randomBytes(6).toString("hex")}`, dropSchemaOnClose: true, max: 4 });
}

/** True for a unique-constraint violation. */
export const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === "23505";
