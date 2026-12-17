import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createAccount } from "../../src/auth.ts";
import { Idempotency } from "../../src/billing/idempotency.ts";
import { Ledger, type SettleInput, sumUsage } from "../../src/billing/ledger.ts";
import { importInvoice, reconcile } from "../../src/billing/reconcile.ts";
import { type Db, DEFAULT_DATABASE_URL, openDb, openTestDb } from "../../src/db/index.ts";
import type { AttemptRecord } from "../../src/gateway/execute.ts";
import type { Endpoint, Usage } from "../../src/providers/types.ts";

const pricing = { version: "v1", inputPerM: 400_000, outputPerM: 1_600_000, cachedInputPerM: 100_000 };
const endpoint = { id: "p/m", provider: "p", pricing } as Endpoint;
const usage = (i: number, o: number): Usage => ({
  inputTokens: i,
  outputTokens: o,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});
const attempt = (id: string, over: Partial<AttemptRecord> = {}): SettleInput["attempts"][number] => ({
  record: { attemptId: id, endpointId: "p/m", provider: "p", startedAt: 1000, durationMs: 10, status: "success", ...over },
  pricingVersion: "v1",
});
const settleInput = (requestId: string, over: Partial<SettleInput> = {}): SettleInput => ({
  requestId,
  outcome: "success",
  endpoint,
  pricing,
  usage: usage(1000, 500),
  attempts: [attempt(`att-${requestId}`)],
  ...over,
});
const dbUrl = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;

let db: Db;
let ledger: Ledger;
let acct: string;
const reserve = (l: Ledger, requestId: string, amountMicro = 5000) =>
  l.reserve({ requestId, accountId: acct, apiKeyId: "k", model: "m", stream: false, estInputTokens: 10, estOutputTokens: 10, amountMicro });

beforeEach(async () => {
  db = await openTestDb();
  ledger = new Ledger(db);
  acct = await createAccount(db, "a", 10_000);
});
afterEach(() => db.close());

describe("ledger", () => {
  test("summed usage is marked estimated only when a part was estimated", () => {
    expect(sumUsage(usage(1, 2), usage(3, 4))).toEqual({ ...usage(4, 6), recovered: true });
    expect(sumUsage(usage(1, 2), { ...usage(3, 4), estimated: true })).toMatchObject({ estimated: true });
  });

  test("a reserve error that is not a duplicate id is passed through", async () => {
    const closed = await openTestDb();
    await closed.close();
    const err = (await reserve(new Ledger(closed), "r1").catch((e: unknown) => e)) as Error & { code?: string };
    expect(err).toBeInstanceOf(Error);
    expect(err.code).not.toBe("duplicate_request_id");
  });

  test("audit reports reservation, spend, balance and orphan violations", async () => {
    await reserve(ledger, "r1");
    await db.run("ALTER TABLE accounts DROP CONSTRAINT accounts_check");
    await reserve(ledger, "r2", 1);
    await ledger.settle(settleInput("r2", { usage: usage(0, 0) }));
    await db.run("DELETE FROM ledger_entries WHERE ref = 'r2'");
    await db.run("UPDATE requests SET status = 'failed' WHERE id = 'r1'");
    await db.run("UPDATE accounts SET reserved_micro = 20000, spent_micro = 7 WHERE id = ?", [acct]);
    expect(await ledger.audit()).toEqual([
      `${acct}: reserved 20000 != held reservations 5000`,
      `${acct}: spent 7 != charges 0`,
      `${acct}: negative available balance`,
      "1 usage events without a matching charge",
      "1 closed requests still hold a reservation",
    ]);
  });
});

test("reconcile matches a clean failure with no invoice line and does not flag an ambiguous attempt billed at 0", async () => {
  await reserve(ledger, "r1");
  await ledger.settle(
    settleInput("r1", {
      attempts: [attempt("free", { status: "failed" }), attempt("amb0", { status: "timeout", ambiguous: true }), attempt("ok")],
    }),
  );
  await importInvoice(
    db,
    "p",
    [
      { attemptId: "ok", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, costMicro: 1200 },
      { attemptId: "amb0", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costMicro: 0 },
    ],
    2000,
  );
  expect(await reconcile(db, "p", 2000)).toEqual({
    matched: 2,
    costMismatch: 0,
    ambiguousBilled: 1,
    ambiguousNotBilled: 0,
    unknownAttempt: 0,
    missingFromInvoice: 0,
  });
  expect(await db.all("SELECT kind FROM billing_discrepancies")).toEqual([]);
});

describe("idempotency", () => {
  const body = { model: "m" };
  const hash = Idempotency.hash(body);
  const seedKey = (requestId: string, createdAt = Date.now()) =>
    db.run(
      "INSERT INTO idempotency_keys (account_id, key, request_hash, request_id, status, created_at) VALUES (?, 'k', ?, ?, 'in_progress', ?)",
      [acct, hash, requestId, createdAt],
    );

  test("by default an expired first request frees its key", async () => {
    await reserve(new Ledger(db, { now: () => 1000 }), "old");
    expect(await ledger.expireStale()).toBe(1);
    await seedKey("old");
    expect(await new Idempotency(db).begin(acct, "k", hash, "new")).toEqual({ kind: "new" });
    expect(await db.get("SELECT request_id FROM idempotency_keys WHERE key = 'k'")).toEqual({ request_id: "new" });
  });

  test("a stored body without a status replays as 200", async () => {
    await seedKey("first");
    await db.run("UPDATE idempotency_keys SET status = 'completed', response_status = NULL, response_body = '{}'");
    expect(await new Idempotency(db).begin(acct, "k", hash, "second")).toEqual({
      kind: "replay",
      status: 200,
      body: "{}",
      requestId: "first",
    });
  });

  test("a key that vanishes between insert and read is begun again", async () => {
    await seedKey("first");
    await db.run("UPDATE idempotency_keys SET status = 'completed', response_status = 201, response_body = 'x'");
    let gets = 0;
    const racy: Db = { ...db, get: (text, params) => (++gets === 1 ? Promise.resolve(undefined) : db.get(text, params)) } as Db;
    expect(await new Idempotency(racy).begin(acct, "k", hash, "second")).toEqual({
      kind: "replay",
      status: 201,
      body: "x",
      requestId: "first",
    });
    expect(gets).toBe(2);
  });

  test("losing the takeover of a stale key to another request starts over", async () => {
    await seedKey("ghost", Date.now() - 120_000);
    let lost = false;
    const racy: Db = {
      ...db,
      run: (text, params) => {
        if (!lost && text.startsWith("UPDATE idempotency_keys SET request_hash")) {
          lost = true;
          return Promise.resolve(0);
        }
        return db.run(text, params);
      },
    } as Db;
    expect(await new Idempotency(racy).begin(acct, "k", hash, "mine")).toEqual({ kind: "new" });
    expect(lost).toBe(true);
    expect(await db.get("SELECT request_id FROM idempotency_keys WHERE key = 'k'")).toEqual({ request_id: "mine" });
  });
});

describe("database", () => {
  test("undefined parameters are sent as NULL", async () => {
    expect(await db.get("SELECT ?::text IS NULL AS n", [undefined])).toEqual({ n: true });
  });

  test("a nested transaction runs inside the outer one", async () => {
    const [outer, inner] = await db.tx(async (t) => {
      const a = await t.get<{ x: number }>("SELECT txid_current() AS x");
      const b = await t.tx((t2) => t2.get<{ x: number }>("SELECT txid_current() AS x"));
      return [a!.x, b!.x];
    });
    expect(inner).toBe(outer);
  });

  test("closed flips on close, and closing twice is safe", async () => {
    const d = await openTestDb();
    expect(d.closed).toBe(false);
    await d.close();
    expect(d.closed).toBe(true);
    await d.close();
  });

  test("an invalid schema name is refused", async () => {
    await expect(openDb(undefined, { schema: "Bad-Name" })).rejects.toThrow("invalid schema name Bad-Name");
  });

  test("without a schema the pool uses public", async () => {
    const d = await openDb();
    try {
      expect(await d.get("SELECT current_schema() AS s")).toEqual({ s: "public" });
    } finally {
      await d.close();
    }
  });

  test("closing still succeeds when dropping the test schema fails", async () => {
    const target = new URL(dbUrl);
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((c) => {
      const up = net.connect(Number(target.port || 5432), target.hostname);
      sockets.add(c).add(up);
      c.pipe(up).pipe(c);
      c.on("error", () => up.destroy());
      up.on("error", () => c.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const viaProxy = new URL(dbUrl);
    viaProxy.hostname = "127.0.0.1";
    viaProxy.port = String((proxy.address() as net.AddressInfo).port);
    const schema = `t_cov_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const d = await openDb(viaProxy.toString(), { schema, dropSchemaOnClose: true, max: 1 });
    proxy.close();
    for (const s of sockets) s.destroy();
    await d.close();
    expect(d.closed).toBe(true);
    expect(await db.get("SELECT COUNT(*)::int AS n FROM information_schema.schemata WHERE schema_name = ?", [schema])).toEqual({ n: 1 });
    await db.run(`DROP SCHEMA ${schema} CASCADE`);
  });
});
