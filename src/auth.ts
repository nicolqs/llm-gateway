import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./app.ts";
import type { Db } from "./db/index.ts";
import { GatewayError } from "./errors.ts";
import type { GuardrailPolicy } from "./guardrails/index.ts";

export interface AuthedKey {
  id: string;
  accountId: string;
  scopes: string[];
  rpmLimit: number | null;
  tpmLimit: number | null;
  /** Only zero data retention endpoints may serve this key. */
  zdrOnly: boolean;
  /** Only endpoints that do not store or train on data may serve this key. */
  denyDataCollection: boolean;
  accountRpmLimit: number | null;
  accountTpmLimit: number | null;
  /** Low priority requests are shed first when the gateway is near capacity. */
  priority: "high" | "low";
  guardrails?: GuardrailPolicy;
}

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export async function createAccount(
  db: Db,
  name: string,
  balanceMicro = 0,
  spendLimitMicro: number | null = null,
  limits: { rpmLimit?: number; tpmLimit?: number } = {},
): Promise<string> {
  const id = `acct_${randomUUID()}`;
  await db.tx(async (t) => {
    await t.run(
      "INSERT INTO accounts (id, name, balance_micro, spend_limit_micro, rpm_limit, tpm_limit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, name, balanceMicro, spendLimitMicro, limits.rpmLimit ?? null, limits.tpmLimit ?? null, Date.now()],
    );
    if (balanceMicro > 0) {
      await t.run("INSERT INTO ledger_entries (account_id, kind, ref, amount_micro, created_at) VALUES (?, 'credit', 'initial', ?, ?)", [
        id,
        balanceMicro,
        Date.now(),
      ]);
    }
  });
  return id;
}

export async function createApiKey(
  db: Db,
  accountId: string,
  opts: {
    scopes?: string[];
    rpmLimit?: number;
    tpmLimit?: number;
    zdrOnly?: boolean;
    denyDataCollection?: boolean;
    priority?: "high" | "low";
    guardrails?: GuardrailPolicy;
  } = {},
): Promise<{ id: string; key: string }> {
  const id = `key_${randomUUID()}`;
  const key = `sk-gw-${randomBytes(24).toString("base64url")}`;
  await db.run(
    "INSERT INTO api_keys (id, account_id, key_hash, scopes, rpm_limit, tpm_limit, zdr_only, deny_data_collection, priority, guardrails, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      accountId,
      hashKey(key),
      JSON.stringify(opts.scopes ?? ["chat:write", "models:read", "usage:read"]),
      opts.rpmLimit ?? null,
      opts.tpmLimit ?? null,
      opts.zdrOnly ? 1 : 0,
      opts.denyDataCollection ? 1 : 0,
      opts.priority ?? "high",
      opts.guardrails ? JSON.stringify(opts.guardrails) : null,
      Date.now(),
    ],
  );
  return { id, key };
}

interface KeyRow {
  id: string;
  account_id: string;
  scopes: string;
  rpm_limit: number | null;
  tpm_limit: number | null;
  zdr_only: number;
  deny_data_collection: number;
  disabled: number;
  priority: "high" | "low";
  guardrails: string | null;
  account_rpm_limit: number | null;
  account_tpm_limit: number | null;
}

export interface KeyCacheOptions {
  /** How long a looked-up key is trusted without reading the database again. Bounds how late a revocation from another process is seen. */
  ttlMs?: number;
  /** How long an unknown key is remembered as unknown, so repeated bad keys do not each read the database. */
  negativeTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/** API keys in memory, keyed by hash. Looked up in Postgres on a miss or after the TTL. */
export class KeyCache {
  private entries = new Map<string, { key: AuthedKey | null; exp: number }>();
  private db: Db;
  private ttlMs: number;
  private negativeTtlMs: number;
  private maxEntries: number;
  private now: () => number;
  hits = 0;
  misses = 0;

  constructor(db: Db, opts: KeyCacheOptions = {}) {
    this.db = db;
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.negativeTtlMs = opts.negativeTtlMs ?? 5_000;
    this.maxEntries = opts.maxEntries ?? 100_000;
    this.now = opts.now ?? Date.now;
  }

  async get(hash: string): Promise<AuthedKey | null> {
    const now = this.now();
    const hit = this.entries.get(hash);
    if (hit && hit.exp > now) {
      this.hits++;
      this.entries.delete(hash);
      this.entries.set(hash, hit);
      return hit.key;
    }
    this.misses++;
    const row = await this.db.get<KeyRow>(
      `SELECT k.id, k.account_id, k.scopes, k.rpm_limit, k.tpm_limit, k.zdr_only, k.deny_data_collection, k.disabled, k.priority, k.guardrails,
        a.rpm_limit AS account_rpm_limit, a.tpm_limit AS account_tpm_limit
       FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.key_hash = ?`,
      [hash],
    );
    const key: AuthedKey | null =
      row && !row.disabled
        ? {
            id: row.id,
            accountId: row.account_id,
            scopes: JSON.parse(row.scopes) as string[],
            rpmLimit: row.rpm_limit,
            tpmLimit: row.tpm_limit,
            zdrOnly: row.zdr_only === 1,
            denyDataCollection: row.deny_data_collection === 1,
            accountRpmLimit: row.account_rpm_limit,
            accountTpmLimit: row.account_tpm_limit,
            priority: row.priority,
            ...(row.guardrails ? { guardrails: JSON.parse(row.guardrails) as GuardrailPolicy } : {}),
          }
        : null;
    this.entries.delete(hash);
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(hash, { key, exp: now + (key ? this.ttlMs : this.negativeTtlMs) });
    return key;
  }

  /** Drops every cached entry for a key id, so its next use reads the database. */
  evict(keyId: string): void {
    for (const [hash, e] of this.entries) if (e.key?.id === keyId) this.entries.delete(hash);
  }
}

/** Disables a key. Takes effect at once in this process, and within the cache TTL in others. */
export async function revokeApiKey(db: Db, keyId: string, cache?: KeyCache): Promise<boolean> {
  const changed = (await db.run("UPDATE api_keys SET disabled = 1 WHERE id = ? AND disabled = 0", [keyId])) > 0;
  cache?.evict(keyId);
  return changed;
}

export function authMiddleware(cache: KeyCache): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    if (!m) throw new GatewayError(401, "missing_api_key", "Provide an API key in the Authorization header: Bearer <key>.");
    const key = await cache.get(hashKey(m[1]!)).catch(() => {
      throw new GatewayError(503, "auth_unavailable", "The API key could not be checked. No request was sent.", {
        type: "api_error",
        retryAfterSec: 1,
      });
    });
    if (!key) throw new GatewayError(401, "invalid_api_key", "API key is invalid or disabled.");
    c.set("key", key);
    await next();
  };
}

/** Allows the request when the key has any of the scopes. */
export function requireAnyScope(...scopes: string[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!scopes.some((s) => c.get("key").scopes.includes(s))) {
      throw new GatewayError(403, "insufficient_scope", `API key needs one of these scopes: ${scopes.join(", ")}.`);
    }
    await next();
  };
}

export function requireScope(scope: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.get("key").scopes.includes(scope)) {
      throw new GatewayError(403, "insufficient_scope", `API key lacks the "${scope}" scope.`);
    }
    await next();
  };
}
