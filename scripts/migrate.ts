// Creates or updates the schema on DATABASE_URL and sets the timeouts new connections start with. Safe to run again.
import { openDb } from "../src/db/index.ts";

const db = await openDb(process.env.DATABASE_URL);
const { name } = (await db.get<{ name: string }>("SELECT quote_ident(current_database()) AS name"))!;
await db.run(`ALTER DATABASE ${name} SET statement_timeout = '30s'`);
await db.run(`ALTER DATABASE ${name} SET lock_timeout = '5s'`);
await db.close();
console.log("schema is up to date");
