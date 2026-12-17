import { type Db, isUniqueViolation } from "../db/index.ts";
import { GatewayError } from "../errors.ts";
import type { AttemptRecord } from "../gateway/execute.ts";
import type { Endpoint, Pricing, Usage } from "../providers/types.ts";
import { customerCharge, providerCost } from "./pricing.ts";

export interface BillingConfig {
  markupBps: number;
  /** Multiplier on the estimated input tokens when sizing a reservation. */
  inputSafety: number;
  reservationTtlMs: number;
}

export const DEFAULT_BILLING: BillingConfig = { markupBps: 0, inputSafety: 1.25, reservationTtlMs: 15 * 60_000 };

export interface ReserveInput {
  requestId: string;
  /** The caller's X-Request-Id, kept as a label. */
  clientRequestId?: string;
  accountId: string;
  apiKeyId: string;
  model: string;
  stream: boolean;
  estInputTokens: number;
  estOutputTokens: number;
  amountMicro: number;
}

export interface SettleInput {
  requestId: string;
  outcome: "success" | "partial" | "client_disconnect";
  endpoint: Endpoint;
  pricing: Pricing;
  usage: Usage;
  attempts: { record: AttemptRecord; pricingVersion: string }[];
  errorCode?: string;
  /** The attempt that produced `usage`. Defaults to the last attempt. */
  servedAttemptId?: string;
  /** The attempt that failed mid-stream before this one continued its answer. Billed too. */
  prior?: { attemptId: string; pricing: Pricing; usage: Usage };
}

export type SettleResult =
  | { status: "settled"; providerCostMicro: number; chargeMicro: number; writtenOffMicro: number }
  | { status: "duplicate" }
  | { status: "unknown_request" };

/** A settle or fail that could not be written yet. Plain data: it travels through a queue. */
export type DeferredItem =
  | { op: "settle"; requestId: string; args: SettleInput }
  | { op: "fail"; requestId: string; args: { attempts: SettleInput["attempts"]; errorCode: string } };

export function sumUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    ...(a.estimated || b.estimated ? { estimated: true } : {}),
    recovered: true,
  };
}

export interface AccountRow {
  balance_micro: number;
  reserved_micro: number;
  spent_micro: number;
  spend_limit_micro: number | null;
}

const duplicateRequestId = () =>
  new GatewayError(
    409,
    "duplicate_request_id",
    "A request with this X-Request-Id already exists. Send a new id for each request, or use Idempotency-Key for retries.",
  );

export class Ledger {
  readonly db: Db;
  readonly cfg: BillingConfig;
  private now: () => number;
  /** Test hook: called at the start of every transaction, may throw to simulate a database fault. */
  fault: (op: string) => void = () => {};

  constructor(db: Db, opts: { cfg?: Partial<BillingConfig>; now?: () => number } = {}) {
    this.db = db;
    this.cfg = { ...DEFAULT_BILLING, ...opts.cfg };
    this.now = opts.now ?? Date.now;
  }

  private async tx<T>(op: string, fn: (db: Db) => Promise<T>): Promise<T> {
    this.fault(op);
    return this.db.tx(fn);
  }

  async recordPricing(endpoints: Endpoint[]): Promise<void> {
    await this.tx("recordPricing", async (db) => {
      for (const e of endpoints)
        await db.run(
          "INSERT INTO pricing_versions (endpoint_id, version, input_per_m, output_per_m, cached_input_per_m, cache_write_per_m, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [
            e.id,
            e.pricing.version,
            e.pricing.inputPerM,
            e.pricing.outputPerM,
            e.pricing.cachedInputPerM,
            e.pricing.cacheWritePerM ?? e.pricing.inputPerM,
            this.now(),
          ],
        );
    });
  }

  /** Adds credit. The same ref applied twice has one effect. */
  credit(accountId: string, amountMicro: number, ref: string): Promise<boolean> {
    return this.tx("credit", async (db) => {
      // Lock the account before the ledger insert takes its FK lock, in the same order as settle, so the two cannot deadlock.
      await db.get("SELECT 1 FROM accounts WHERE id = ? FOR NO KEY UPDATE", [accountId]);
      const n = await db.run(
        "INSERT INTO ledger_entries (account_id, kind, ref, amount_micro, created_at) VALUES (?, 'credit', ?, ?, ?) ON CONFLICT DO NOTHING",
        [accountId, ref, amountMicro, this.now()],
      );
      if (n === 0) return false;
      await db.run("UPDATE accounts SET balance_micro = balance_micro + ? WHERE id = ?", [amountMicro, accountId]);
      return true;
    });
  }

  /** Worst-case charge for a request across the endpoints that may serve it. */
  estimate(estInputTokens: number, candidates: { pricing: Pricing; maxOutputTokens: number }[]): number {
    const input = Math.ceil(estInputTokens * this.cfg.inputSafety);
    let worst = 0;
    for (const c of candidates) {
      const cost = providerCost(c.pricing, {
        inputTokens: input,
        outputTokens: c.maxOutputTokens,
        cachedInputTokens: 0,
        cacheWriteTokens: input,
      });
      worst = Math.max(worst, customerCharge(cost, this.cfg.markupBps));
    }
    return worst;
  }

  /** Holds credit for a request. Atomic: concurrent requests cannot reserve more than the available balance. */
  async reserve(r: ReserveInput): Promise<void> {
    const now = this.now();
    this.fault("reserve");
    let held: { n: number } | undefined;
    try {
      // One autocommit statement, so the account row is locked only for its own duration.
      held = await this.db.get<{ n: number }>(
        `WITH held AS (
           UPDATE accounts SET reserved_micro = reserved_micro + ?1
           WHERE id = ?2 AND balance_micro - reserved_micro >= ?1
             AND (spend_limit_micro IS NULL OR spent_micro + reserved_micro + ?1 <= spend_limit_micro)
           RETURNING id
         ), req AS (
           INSERT INTO requests (id, account_id, api_key_id, model, stream, status, est_input_tokens, est_output_tokens, created_at, client_request_id)
           SELECT ?3, id, ?4, ?5, ?6, 'pending', ?7, ?8, ?9, ?11 FROM held
           RETURNING id
         ), res AS (
           INSERT INTO reservations (request_id, account_id, amount_micro, status, created_at, expires_at)
           SELECT id, ?2, ?1, 'held', ?9, ?10 FROM req
           RETURNING 1
         )
         SELECT COUNT(*)::int AS n FROM res`,
        [
          r.amountMicro,
          r.accountId,
          r.requestId,
          r.apiKeyId,
          r.model,
          r.stream ? 1 : 0,
          r.estInputTokens,
          r.estOutputTokens,
          now,
          now + this.cfg.reservationTtlMs,
          r.clientRequestId ?? null,
        ],
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateRequestId();
      throw err;
    }
    if (held?.n) return;
    const { dup, ...a } = (await this.db.get<Partial<AccountRow> & { dup: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM requests q WHERE q.id = ?2) AS dup, a.balance_micro, a.reserved_micro, a.spent_micro, a.spend_limit_micro
       FROM (SELECT 1) one LEFT JOIN accounts a ON a.id = ?1`,
      [r.accountId, r.requestId],
    ))!;
    if (dup) throw duplicateRequestId();
    const found = a.balance_micro != null;
    const overLimit = found && a.spend_limit_micro != null && a.spent_micro! + a.reserved_micro! + r.amountMicro > a.spend_limit_micro;
    throw new GatewayError(
      402,
      overLimit ? "spend_limit_exceeded" : "insufficient_credits",
      overLimit
        ? "This request could exceed the organization's spending limit."
        : "Not enough available credit to cover the worst-case cost of this request.",
      {
        type: "billing_error",
        metadata: { required_micro_usd: r.amountMicro, available_micro_usd: found ? a.balance_micro! - a.reserved_micro! : 0 },
      },
    );
  }

  private attemptRows(attempts: SettleInput["attempts"], served: { attemptId: string; usage: Usage; cost: number }[] = []) {
    return attempts.map(({ record: a, pricingVersion }) => {
      const s = served.find((x) => x.attemptId === a.attemptId);
      return {
        id: a.attemptId,
        endpoint_id: a.endpointId,
        provider: a.provider,
        pricing_version: pricingVersion,
        status: a.status,
        http_status: a.httpStatus ?? null,
        error_code: a.errorCode ?? null,
        ambiguous: a.ambiguous ? 1 : 0,
        started_at: a.startedAt,
        duration_ms: Math.round(a.durationMs),
        ttft_ms: a.ttftMs === undefined ? null : Math.round(a.ttftMs),
        input_tokens: s?.usage.inputTokens ?? null,
        output_tokens: s?.usage.outputTokens ?? null,
        cached_input_tokens: s?.usage.cachedInputTokens ?? null,
        usage_estimated: s?.usage.estimated ? 1 : 0,
        // Known cost for the serving attempt, 0 for a clean provider error, unknown (NULL) when ambiguous.
        provider_cost_micro: s ? s.cost : a.ambiguous ? null : 0,
      };
    });
  }

  /**
   * Charges for delivered output and releases the hold, in one autocommit call to settle_request (src/db/index.ts).
   * Safe to call any number of times, and after fail() or expiry: the charge is applied once.
   */
  async settle(s: SettleInput): Promise<SettleResult> {
    this.fault("settle");
    const ownCost = providerCost(s.pricing, s.usage);
    const priorCost = s.prior ? providerCost(s.prior.pricing, s.prior.usage) : 0;
    const cost = ownCost + priorCost;
    const total = s.prior ? sumUsage(s.prior.usage, s.usage) : s.usage;
    const wanted = customerCharge(cost, this.cfg.markupBps);
    const servedId = s.servedAttemptId ?? s.attempts.at(-1)?.record.attemptId;
    const served = servedId ? [{ attemptId: servedId, usage: s.usage, cost: ownCost }] : [];
    if (s.prior) served.push({ attemptId: s.prior.attemptId, usage: s.prior.usage, cost: priorCost });

    const r = (await this.db.get<{ o_status: "settled" | "duplicate" | "unknown_request"; o_charge: number | null }>(
      "SELECT o_status, o_charge FROM settle_request(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        s.requestId,
        s.outcome,
        s.errorCode ?? null,
        s.endpoint.id,
        s.pricing.version,
        this.now(),
        cost,
        wanted,
        total.inputTokens,
        total.outputTokens,
        total.cachedInputTokens,
        total.cacheWriteTokens,
        total.reasoningTokens,
        total.estimated ? 1 : 0,
        this.attemptRows(s.attempts, served),
      ],
    ))!;
    if (r.o_status !== "settled") return { status: r.o_status };
    const charge = r.o_charge!;
    return { status: "settled", providerCostMicro: cost, chargeMicro: charge, writtenOffMicro: wanted - charge };
  }

  /** Closes a request that produced no output: releases the hold, charges nothing. No effect on a settled request. */
  async fail(requestId: string, attempts: SettleInput["attempts"], errorCode: string): Promise<"failed" | "duplicate" | "unknown_request"> {
    this.fault("fail");
    const r = (await this.db.get<{ status: "failed" | "duplicate" | "unknown_request" }>("SELECT fail_request(?, ?, ?, ?) AS status", [
      requestId,
      errorCode,
      this.now(),
      this.attemptRows(attempts),
    ]))!;
    return r.status;
  }

  /** Releases holds whose request never closed (process crash). Returns how many were released. */
  async expireStale(): Promise<number> {
    this.fault("expireStale");
    return (await this.db.get<{ n: number }>("SELECT expire_stale(?) AS n", [this.now()]))!.n;
  }

  /** Ids of requests whose settlement waits in the queue. */
  deferred: { has(id: string): boolean; add(id: string): unknown; delete(id: string): unknown } = new Set<string>();
  /** Sends a settlement that failed to a durable queue. The consumer hands it back to retryDeferred(). */
  enqueue: (item: DeferredItem) => Promise<void> = async () => {
    throw new Error("no settle queue");
  };
  onDeferred: (item: DeferredItem, err: Error) => void = () => {};
  /** Called when the queue refused the work too. The hold will expire uncharged unless someone repairs it. */
  onLost: (item: DeferredItem, err: Error) => void = () => {};

  /** Settlement is idempotent, so retrying after an unknown outcome is safe. */
  async retryDeferred(item: DeferredItem): Promise<void> {
    if (item.op === "settle") await this.settle(item.args);
    else await this.fail(item.requestId, item.args.attempts, item.args.errorCode);
    this.deferred.delete(item.requestId);
  }

  private async orQueue<T>(item: DeferredItem, run: () => Promise<T>): Promise<T | "deferred"> {
    try {
      return await run();
    } catch (err) {
      this.deferred.add(item.requestId);
      this.onDeferred(item, err as Error);
      await this.enqueue(item).catch((e) => {
        this.deferred.delete(item.requestId);
        this.onLost(item, e as Error);
      });
      return "deferred";
    }
  }

  settleOrQueue(s: SettleInput): Promise<SettleResult | "deferred"> {
    return this.orQueue({ op: "settle", requestId: s.requestId, args: s }, () => this.settle(s));
  }

  failOrQueue(requestId: string, attempts: SettleInput["attempts"], errorCode: string) {
    return this.orQueue({ op: "fail", requestId, args: { attempts, errorCode } }, () => this.fail(requestId, attempts, errorCode));
  }

  /** True while a settle or fail of this request waits in the queue. */
  hasPending(requestId: string): boolean {
    return this.deferred.has(requestId);
  }

  async account(accountId: string): Promise<AccountRow> {
    return (await this.db.get<AccountRow>(
      "SELECT balance_micro, reserved_micro, spent_micro, spend_limit_micro FROM accounts WHERE id = ?",
      [accountId],
    ))!;
  }

  /**
   * Checks the ledger invariants on one consistent snapshot. Returns the list of violations, empty when consistent.
   * With `since`, per-request checks cover only usage events created at or after it; account totals are always checked.
   */
  audit(opts: { since?: number } = {}): Promise<string[]> {
    const since = opts.since ?? 0;
    return this.db.tx(async (db) => {
      const problems: string[] = [];
      const rows = await db.all<{
        id: string;
        balance_micro: number;
        reserved_micro: number;
        spent_micro: number;
        ledger_sum: number;
        charge_sum: number;
        held_sum: number;
      }>(
        `SELECT a.id, a.balance_micro, a.reserved_micro, a.spent_micro,
           (SELECT COALESCE(SUM(amount_micro), 0) FROM ledger_entries l WHERE l.account_id = a.id) AS ledger_sum,
           (SELECT COALESCE(SUM(-amount_micro), 0) FROM ledger_entries l WHERE l.account_id = a.id AND l.kind = 'charge') AS charge_sum,
           (SELECT COALESCE(SUM(amount_micro), 0) FROM reservations r WHERE r.account_id = a.id AND r.status = 'held') AS held_sum
         FROM accounts a`,
      );
      for (const r of rows) {
        if (r.balance_micro !== r.ledger_sum) problems.push(`${r.id}: balance ${r.balance_micro} != ledger sum ${r.ledger_sum}`);
        if (r.reserved_micro !== r.held_sum) problems.push(`${r.id}: reserved ${r.reserved_micro} != held reservations ${r.held_sum}`);
        if (r.spent_micro !== r.charge_sum) problems.push(`${r.id}: spent ${r.spent_micro} != charges ${r.charge_sum}`);
        if (r.balance_micro < 0 || r.reserved_micro > r.balance_micro) problems.push(`${r.id}: negative available balance`);
      }
      const mismatch = await db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM usage_events u
         LEFT JOIN ledger_entries l ON l.kind = 'charge' AND l.ref = u.request_id AND l.account_id = u.account_id
         WHERE u.created_at >= ? AND (l.id IS NULL OR -l.amount_micro != u.customer_charge_micro)`,
        [since],
      );
      if (mismatch?.n) problems.push(`${mismatch.n} usage events without a matching charge`);
      const orphan = await db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM requests q JOIN reservations r ON r.request_id = q.id WHERE q.status != 'pending' AND r.status = 'held'",
      );
      if (orphan?.n) problems.push(`${orphan.n} closed requests still hold a reservation`);
      return problems;
    }, "isolation level repeatable read read only");
  }
}
