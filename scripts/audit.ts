// Checks the ledger invariants on DATABASE_URL and prints the result as JSON.
import { Ledger } from "../src/billing/ledger.ts";
import { openDb } from "../src/db/index.ts";

const db = await openDb(process.env.DATABASE_URL, { statementTimeoutMs: 0 });
const count = async (sql: string) => (await db.get<{ n: number }>(sql))!.n;
const violations = await new Ledger(db).audit();
console.log(
  JSON.stringify({
    violations,
    requests: await count("SELECT COUNT(*) n FROM requests"),
    settled: await count("SELECT COUNT(*) n FROM requests WHERE status = 'settled'"),
    pending: await count("SELECT COUNT(*) n FROM requests WHERE status = 'pending'"),
    charges: await count("SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge'"),
    discrepancies: await count("SELECT COUNT(*) n FROM billing_discrepancies"),
  }),
);
await db.close();
process.exit(violations.length ? 1 : 0);
