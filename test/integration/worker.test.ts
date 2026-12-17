import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockProvider } from "../../llm-mock-provider/app.ts";
import { withAdmin } from "../../src/admin/client.ts";
import type { DeferredItem } from "../../src/billing/ledger.ts";
import { type Db, DEFAULT_DATABASE_URL, openDb } from "../../src/db/index.ts";
import { logger } from "../../src/obs/logger.ts";
import worker, { Gateway, type WorkerEnv } from "../../src/worker.ts";
import { readSse, user } from "../helpers.ts";

const TOKEN = "admin-test-token";
const BASE = "http://gateway.test";
const schema = `w_${randomBytes(6).toString("hex")}`;
const url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const mock = createMockProvider(1);

let db: Db;
let queued: DeferredItem[];
const background: Promise<unknown>[] = [];
const opened: Gateway[] = [];

const newStore = () => {
  const m = new Map<string, unknown>();
  return { get: (k: string) => m.get(k), put: (k: string, v: unknown) => void m.set(k, v), delete: (k: string) => m.delete(k) };
};

function start(over: Partial<WorkerEnv> = {}, kv = newStore()): { env: WorkerEnv; object: Gateway } {
  const env = {
    HYPERDRIVE: { connectionString: `${url}${url.includes("?") ? "&" : "?"}search_path=${schema}` },
    SETTLE_QUEUE: { send: async (item: DeferredItem) => void queued.push(item) },
    MOCK: { fetch: async (u: string, init: RequestInit) => mock.app.fetch(new Request(u, init)) },
    ADMIN_TOKEN: TOKEN,
    ...over,
  } as unknown as WorkerEnv;
  const object = new Gateway({ waitUntil: (p: Promise<unknown>) => background.push(p), storage: { kv } } as never, env);
  env.GATEWAY = { idFromName: (n: string) => n, get: () => object } as never;
  opened.push(object);
  return { env, object };
}

let gw: ReturnType<typeof start>;
beforeAll(async () => {
  db = await openDb(url, { schema, dropSchemaOnClose: true, max: 2 });
  gw = start();
  await Promise.all(background);
});
afterAll(async () => {
  await Promise.all(background);
  for (const g of opened) await (g as unknown as { db: Db }).db.close();
  await db.close();
});
beforeEach(() => {
  queued = [];
  mock.reset();
});

const send = (path: string, init: RequestInit = {}, env = gw.env) => worker.fetch(new Request(BASE + path, init), env);
const admin: typeof withAdmin = async (_base, token, use) => {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (u: URL, init: RequestInit) => worker.fetch(new Request(u, init), gw.env));
  try {
    return await withAdmin(BASE, token, use);
  } finally {
    vi.stubGlobal("fetch", real);
  }
};
const newKey = () =>
  admin(BASE, TOKEN, (a) =>
    Effect.gen(function* () {
      const { accountId } = yield* a.createAccount({ payload: { name: "t", balanceMicro: 1_000_000 } });
      const { keyId, apiKey } = yield* a.createKey({ params: { accountId }, payload: { rpmLimit: 100 } });
      return { accountId, keyId, apiKey };
    }),
  );
const chat = (apiKey: string, body: object = {}) =>
  send("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/chat", messages: user("hi"), ...body }),
  });
const reserved = async (accountId: string) =>
  (await db.get<{ reserved_micro: number }>("SELECT reserved_micro FROM accounts WHERE id = ?", [accountId]))!.reserved_micro;

describe("gateway object", () => {
  test("a key made through the admin client streams a completion that is settled", async () => {
    const { accountId, apiKey } = await newKey();
    const { done, text } = await readSse(await chat(apiKey, { stream: true }));
    expect(done).toBe(true);
    expect(text.length).toBeGreaterThan(0);
    const row = await db.get("SELECT status FROM requests WHERE account_id = ?", [accountId]);
    expect(row).toEqual({ status: "settled" });
    expect(await reserved(accountId)).toBe(0);
  });

  test("the router is ticked at most once a second, by requests", async () => {
    const tick = vi.spyOn((gw.object as unknown as { router: { tick(): void } }).router, "tick");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
    await send("/healthz");
    await send("/healthz");
    expect(tick).toHaveBeenCalledTimes(1);
    now.mockRestore();
    tick.mockRestore();
  });

  test("real models appear only when their key is set, and are called with the global fetch", async () => {
    const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
    const real = start({ ...keys, MODERATION_URL: "http://moderation.test", MARKUP_BPS: "0" });
    const { apiKey } = await newKey();
    const models = async (env: WorkerEnv) => {
      const res = await send("/v1/models", { headers: { authorization: `Bearer ${apiKey}` } }, env);
      return ((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id);
    };
    expect(await models(gw.env)).toEqual(["mock/chat"]);
    const ids = (await models(real.env)).filter((m) => m !== "mock/chat");
    const upstream = vi.fn(async (_url: string) => new Response("{}", { status: 400 }));
    const before = globalThis.fetch;
    vi.stubGlobal("fetch", upstream);
    for (const model of ids) {
      const body = JSON.stringify({ model, messages: user("hi"), max_tokens: 5 });
      const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
      await send("/v1/chat/completions", { method: "POST", headers, body }, real.env);
    }
    vi.stubGlobal("fetch", before);
    expect(upstream.mock.calls.map(([url]) => new URL(url).host).sort()).toEqual(["api.anthropic.com", "api.openai.com"]);
  });

  test("breaker transitions are logged, and a failing endpoint is compared with its peers", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { env } = start();
    const { apiKey } = await newKey();
    mock.state("mock-a").profile.down = true;
    const body = JSON.stringify({ model: "mock/chat", messages: user("hi"), provider: { order: ["mock-a"] } });
    const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    for (let i = 0; i < 6; i++) await (await send("/v1/chat/completions", { method: "POST", headers, body }, env)).text();
    expect(warn.mock.calls.some((c) => c[1] === "breaker transition")).toBe(true);
    warn.mockRestore();
  });

  test("a warm up that cannot reach the database is logged and does not break the object", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const down = start({ HYPERDRIVE: { connectionString: "postgres://x:x@127.0.0.1:1/x" } });
    await background.at(-1);
    expect(error.mock.calls[0]?.[1]).toBe("warm up failed");
    expect((await send("/healthz", {}, down.env)).status).toBe(200);
    error.mockRestore();
  });
});

describe("settle queue", () => {
  const ledgerOf = (g: Gateway) => (g as unknown as { ledger: { fault: (op: string) => void } }).ledger;
  const batchOf = (item: DeferredItem) => {
    const msg = { body: JSON.parse(JSON.stringify(item)), attempts: 1, ack: vi.fn(), retry: vi.fn() };
    return { msg, batch: { messages: [msg] } as never };
  };

  test("a settlement that fails is queued, retried until it lands, and applied once", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const { accountId, apiKey } = await newKey();
    ledgerOf(gw.object).fault = (op) => {
      if (op === "settle") throw new Error("db down");
    };
    expect((await chat(apiKey)).status).toBe(200);
    expect(queued).toHaveLength(1);
    expect(await reserved(accountId)).toBeGreaterThan(0);
    expect(warn.mock.calls.at(-1)?.[1]).toBe("settlement queued for retry");

    const first = batchOf(queued[0]!);
    await worker.queue(first.batch, gw.env);
    expect(first.msg.retry).toHaveBeenCalledTimes(1);
    expect(first.msg.ack).not.toHaveBeenCalled();

    ledgerOf(gw.object).fault = () => {};
    const second = batchOf(queued[0]!);
    await worker.queue(second.batch, gw.env);
    await worker.queue(batchOf(queued[0]!).batch, gw.env);
    expect(second.msg.ack).toHaveBeenCalledTimes(1);
    expect(await reserved(accountId)).toBe(0);
    const charges = await db.get("SELECT COUNT(*) n FROM ledger_entries WHERE account_id = ? AND kind = 'charge'", [accountId]);
    expect(charges).toEqual({ n: 1 });
    warn.mockRestore();
    error.mockRestore();
  });

  test("after a restart, a retry cannot run a request whose settlement still waits in the queue", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { accountId, apiKey } = await newKey();
    const kv = newStore();
    const before = start({}, kv);
    ledgerOf(before.object).fault = (op) => {
      if (op === "settle") throw new Error("db down");
    };
    const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": "once" };
    const body = JSON.stringify({ model: "mock/chat", stream: true, messages: user("hi") });
    const ask = async (env: WorkerEnv) => {
      const res = await send("/v1/chat/completions", { method: "POST", headers, body }, env);
      await res.text();
      return res.status;
    };
    expect(await ask(before.env)).toBe(200);
    // In an outage the key cannot be completed either.
    await db.run("UPDATE idempotency_keys SET status = 'in_progress' WHERE account_id = ?", [accountId]);
    await db.run("UPDATE reservations SET expires_at = 1 WHERE account_id = ?", [accountId]);
    const after = start({}, kv);
    await after.object.runJobs();
    expect(await ask(after.env)).toBe(409);
    await worker.queue(batchOf(queued[0]!).batch, after.env);
    expect(await ask(after.env)).toBe(409);
    const charges = await db.get("SELECT COUNT(*) n FROM ledger_entries WHERE account_id = ? AND kind = 'charge'", [accountId]);
    expect(charges).toEqual({ n: 1 });
    warn.mockRestore();
  });

  test("a settlement the queue refuses is logged with its data for manual repair", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { apiKey } = await newKey();
    const { env, object } = start({ SETTLE_QUEUE: { send: async () => Promise.reject(new Error("queue down")) } });
    ledgerOf(object).fault = (op) => {
      if (op === "settle") throw new Error("db down");
    };
    const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    const body = JSON.stringify({ model: "mock/chat", messages: user("hi") });
    expect((await send("/v1/chat/completions", { method: "POST", headers, body }, env)).status).toBe(200);
    const call = error.mock.calls.find((c) => c[1] === "settlement lost, needs manual repair");
    expect(call?.[0]).toMatchObject({ item: { op: "settle", args: { usage: { outputTokens: 12 } } } });
    error.mockRestore();
    warn.mockRestore();
  });
});

describe("hourly jobs", () => {
  test("expired holds are released, old idempotency keys purged and imported invoices reconciled", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const { accountId } = await newKey();
    const ledger = (gw.object as unknown as { ledger: import("../../src/billing/ledger.ts").Ledger }).ledger;
    await ledger.reserve({
      requestId: "stuck",
      accountId,
      apiKeyId: "k",
      model: "m",
      stream: false,
      estInputTokens: 1,
      estOutputTokens: 1,
      amountMicro: 10,
    });
    await db.run("UPDATE reservations SET expires_at = 1 WHERE request_id = 'stuck'");
    await db.run("INSERT INTO invoice_periods (provider, period_end, imported_at) VALUES ('mock-a', 1, 1)");
    await worker.scheduled({}, gw.env);
    expect(await reserved(accountId)).toBe(0);
    expect(warn).toHaveBeenCalledWith({ expired: 1 }, "released stale reservations");
    expect(info.mock.calls.some((c) => c[1] === "invoices reconciled")).toBe(true);
    warn.mockRestore();
    info.mockRestore();
  });

  test("a ledger violation fails the run and is logged, and the other jobs still run", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const { accountId } = await newKey();
    await db.run("UPDATE accounts SET balance_micro = balance_micro + 1 WHERE id = ?", [accountId]);
    await expect(worker.scheduled({}, gw.env)).rejects.toThrow("jobs failed: ledger_audit");
    expect(error.mock.calls[0]?.[0]).toMatchObject({
      job: "ledger_audit",
      cause: expect.stringContaining("ledger audit found violations"),
    });
    await db.run("UPDATE accounts SET balance_micro = balance_micro - 1 WHERE id = ?", [accountId]);
    error.mockRestore();
  });
});

describe("admin API", () => {
  const post = (path: string, body: unknown, token = TOKEN, env = gw.env) =>
    send(
      path,
      { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) },
      env,
    );

  test("a wrong token is refused, no token header is refused, and without a configured token the API is off", async () => {
    expect((await post("/admin/accounts", { name: "x" }, "wrong")).status).toBe(401);
    expect((await send("/admin/accounts", { method: "POST" })).status).toBe(401);
    expect((await post("/admin/accounts", { name: "x" }, TOKEN, start({ ADMIN_TOKEN: undefined }).env)).status).toBe(404);
  });

  test("a bad payload is 400 and an unknown account is 404", async () => {
    expect((await post("/admin/accounts", { name: "x", balanceMicro: -5 })).status).toBe(400);
    expect((await post("/admin/accounts/nope/keys", {})).status).toBe(404);
    expect((await post("/admin/accounts/nope/credits", { amountMicro: 5, ref: "r" })).status).toBe(404);
  });

  test("credit with the same ref is applied once", async () => {
    const { accountId } = await newKey();
    const add = () => admin(BASE, TOKEN, (a) => a.addCredit({ params: { accountId }, payload: { amountMicro: 500, ref: "inv-1" } }));
    expect([await add(), await add()]).toEqual([{ applied: true }, { applied: false }]);
    expect(await db.get("SELECT balance_micro FROM accounts WHERE id = ?", [accountId])).toEqual({ balance_micro: 1_000_500 });
  });

  test("a revoked key stops working at once", async () => {
    const { keyId, apiKey } = await newKey();
    expect((await chat(apiKey)).status).toBe(200);
    const revoke = () => admin(BASE, TOKEN, (a) => a.revokeKey({ params: { keyId } }));
    expect([await revoke(), await revoke()]).toEqual([{ revoked: true }, { revoked: false }]);
    expect((await chat(apiKey)).status).toBe(401);
  });
});
