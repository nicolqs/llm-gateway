import { Cause, Effect } from "effect";
import { Idempotency } from "./billing/idempotency.ts";
import type { Ledger } from "./billing/ledger.ts";
import { reconcilePending } from "./billing/reconcile.ts";
import type { Db } from "./db/index.ts";
import { logger } from "./obs/logger.ts";

const DAY_MS = 24 * 60 * 60_000;

/** The hourly jobs, in order. One that fails or hangs is logged and does not stop the others. Returns the names that failed. */
export function runJobs(db: Db, ledger: Ledger, timeoutMs = 60_000): Promise<string[]> {
  const jobs = {
    expire_holds: async () => {
      const expired = await ledger.expireStale();
      if (expired) logger.warn({ expired }, "released stale reservations");
    },
    idempotency_purge: () => new Idempotency(db).purgeExpired(),
    ledger_audit: async () => {
      const problems = await ledger.audit({ since: Date.now() - DAY_MS });
      if (problems.length) throw new Error(`ledger audit found violations: ${problems.join("; ")}`);
    },
    invoice_reconcile: async () => {
      const reconciled = await reconcilePending(db);
      if (Object.keys(reconciled).length) logger.info({ reconciled }, "invoices reconciled");
    },
  };
  return Effect.forEach(Object.entries(jobs), ([job, run]) =>
    Effect.tryPromise(async () => void (await run())).pipe(
      Effect.timeout(timeoutMs),
      Effect.as<string[]>([]),
      Effect.catchCause((cause) => {
        logger.error({ job, cause: Cause.pretty(cause) }, "job failed");
        return Effect.succeed([job]);
      }),
    ),
  ).pipe(
    Effect.map((failed) => failed.flat()),
    Effect.runPromise,
  );
}
