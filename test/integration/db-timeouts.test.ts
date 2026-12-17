import { randomBytes } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { openDb } from "../../src/db/index.ts";

const open = (opts: { statementTimeoutMs?: number; lockTimeoutMs?: number } = {}) =>
  openDb(undefined, { schema: `t_${randomBytes(6).toString("hex")}`, dropSchemaOnClose: true, max: 2, ...opts });

test("every connection has a statement and lock timeout by default", async () => {
  const db = await open();
  onTestFinished(() => db.close());
  expect(await db.get("SHOW statement_timeout")).toEqual({ statement_timeout: "30s" });
  expect(await db.get("SHOW lock_timeout")).toEqual({ lock_timeout: "5s" });
});

test("a slow statement is cancelled, and a blocked lock wait gives up", async () => {
  const db = await open({ statementTimeoutMs: 1000, lockTimeoutMs: 200 });
  onTestFinished(() => db.close());
  await expect(db.get("SELECT pg_sleep(2)")).rejects.toMatchObject({ code: "57014" });
  await db.run("CREATE TABLE t (id INT PRIMARY KEY)");
  await db.run("INSERT INTO t VALUES (1)");
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const holder = db.tx(async (t) => {
    await t.get("SELECT id FROM t WHERE id = 1 FOR UPDATE");
    locked();
    await held;
  });
  await isLocked;
  await expect(db.run("UPDATE t SET id = 1 WHERE id = 1")).rejects.toMatchObject({ code: "55P03" });
  release();
  await holder;
});
