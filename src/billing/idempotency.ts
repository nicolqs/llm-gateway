import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { GatewayError } from "../errors.ts";

export type IdempotencyStart = { kind: "new" } | { kind: "replay"; status: number; body: string; requestId: string };

const TTL_MS = 24 * 60 * 60_000;
/** An in-progress key with no request row after this long belongs to a request that never got admitted. */
const STALE_MS = 60_000;

/** JSON with object keys sorted at every level. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Makes a retried request with the same Idempotency-Key run, and be charged, at most once. */
export class Idempotency {
  private db: Db;
  private now: () => number;
  private hasPending: (requestId: string) => boolean;

  /** hasPending tells whether a settle of a request still waits to be retried (Ledger.hasPending). */
  constructor(db: Db, now: () => number = Date.now, hasPending: (requestId: string) => boolean = () => false) {
    this.db = db;
    this.now = now;
    this.hasPending = hasPending;
  }

  /** Deletes keys older than the TTL, so stored response bodies do not outlive it. */
  async purgeExpired(): Promise<number> {
    return this.db.run("DELETE FROM idempotency_keys WHERE created_at < ?", [this.now() - TTL_MS]);
  }

  /** Hash of the parsed body in canonical form, so key order and whitespace do not matter. */
  static hash(body: unknown): string {
    return createHash("sha256").update(canonicalJson(body)).digest("hex");
  }

  async begin(accountId: string, key: string, requestHash: string, requestId: string): Promise<IdempotencyStart> {
    const now = this.now();
    await this.db.run("DELETE FROM idempotency_keys WHERE account_id = ? AND key = ? AND created_at < ?", [accountId, key, now - TTL_MS]);
    const ins = await this.db.run(
      "INSERT INTO idempotency_keys (account_id, key, request_hash, request_id, status, created_at) VALUES (?, ?, ?, ?, 'in_progress', ?) ON CONFLICT DO NOTHING",
      [accountId, key, requestHash, requestId, now],
    );
    if (ins === 1) return { kind: "new" };

    const row = await this.db.get<{
      request_hash: string;
      request_id: string;
      status: string;
      response_status: number | null;
      response_body: string | null;
      created_at: number;
    }>(
      "SELECT request_hash, request_id, status, response_status, response_body, created_at FROM idempotency_keys WHERE account_id = ? AND key = ?",
      [accountId, key],
    );
    if (!row) return this.begin(accountId, key, requestHash, requestId);
    if (row.request_hash !== requestHash) {
      throw new GatewayError(422, "idempotency_key_reused", "This Idempotency-Key was used with a different request body.");
    }
    if (row.status === "in_progress") {
      // The first request may have ended without updating the key (process stopped, write failed). Its request row tells.
      const first = await this.db.get<{ status: string }>("SELECT status FROM requests WHERE id = ?", [row.request_id]);
      const stale = now - row.created_at > STALE_MS;
      if (first?.status === "settled") {
        await this.complete(accountId, key, row.request_id, 200, null);
        throw new GatewayError(
          409,
          "idempotent_request_completed",
          "A request with this Idempotency-Key already completed and was charged. Its response is not stored.",
          {
            metadata: { request_id: row.request_id },
          },
        );
      }
      // An expired request may still be charged by a deferred settle: the key stays taken until that settle lands.
      const expiredFree = first?.status === "expired" && !this.hasPending(row.request_id);
      /* v8 ignore else -- v8 counts this else as negative after the await above; it runs in the 409 tests */
      if (first?.status === "failed" || expiredFree || (!first && stale)) {
        const taken = await this.db.run(
          "UPDATE idempotency_keys SET request_hash = ?, request_id = ?, created_at = ? WHERE account_id = ? AND key = ? AND request_id = ? AND status = 'in_progress'",
          [requestHash, requestId, now, accountId, key, row.request_id],
        );
        if (taken === 1) return { kind: "new" };
        return this.begin(accountId, key, requestHash, requestId);
      }
      throw new GatewayError(409, "request_in_progress", "A request with this Idempotency-Key is still running.", {
        retryAfterSec: 1,
        metadata: { request_id: row.request_id },
      });
    }
    if (row.response_body === null) {
      throw new GatewayError(
        409,
        "idempotent_stream_completed",
        "A request with this Idempotency-Key already completed. Its response was not stored (a stream or a zero data retention request) and cannot be replayed.",
        {
          metadata: { request_id: row.request_id },
        },
      );
    }
    return { kind: "replay", status: row.response_status ?? 200, body: row.response_body, requestId: row.request_id };
  }

  /** Stores the outcome. body is null for streams, which are not replayable. */
  async complete(accountId: string, key: string, requestId: string, status: number, body: string | null): Promise<void> {
    await this.db.run(
      "UPDATE idempotency_keys SET status = 'completed', response_status = ?, response_body = ? WHERE account_id = ? AND key = ? AND request_id = ?",
      [status, body, accountId, key, requestId],
    );
  }

  /** Forgets a key whose request did nothing billable, so the client may retry with it. */
  /** Matches the request id too, so a request never removes a key that a later retry has taken over. */
  async abandon(accountId: string, key: string, requestId: string): Promise<void> {
    await this.db.run("DELETE FROM idempotency_keys WHERE account_id = ? AND key = ? AND request_id = ? AND status = 'in_progress'", [
      accountId,
      key,
      requestId,
    ]);
  }
}
