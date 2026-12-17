// Creates an account with credit and an API key on a running gateway. Prints both as JSON.
import { Effect } from "effect";
import { withAdmin } from "../src/admin/client.ts";
import { ADMIN_TOKEN, GATEWAY_URL } from "./admin-env.ts";

const limit = (name: string, key: string, fallback: number) => {
  const v = Number(process.env[name] ?? fallback);
  return v ? { [key]: v } : {};
};
const out = await withAdmin(GATEWAY_URL, ADMIN_TOKEN, (admin) =>
  Effect.gen(function* () {
    const { accountId } = yield* admin.createAccount({
      payload: { name: process.argv[2] ?? "dev", balanceMicro: Number(process.env.SEED_BALANCE_MICRO ?? 100_000_000) },
    });
    const payload = { ...limit("SEED_RPM", "rpmLimit", 600), ...limit("SEED_TPM", "tpmLimit", 1_000_000) };
    const { apiKey, keyId } = yield* admin.createKey({ params: { accountId }, payload });
    return { accountId, keyId, apiKey };
  }),
);
console.log(JSON.stringify(out, null, 2));
