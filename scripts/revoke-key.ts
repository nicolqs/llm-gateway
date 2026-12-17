// Disables an API key on a running gateway. Takes effect at once.
import { withAdmin } from "../src/admin/client.ts";
import { ADMIN_TOKEN, GATEWAY_URL } from "./admin-env.ts";

const keyId = process.argv[2];
if (!keyId) {
  console.error("usage: node scripts/revoke-key.ts <key id>");
  process.exit(2);
}
const { revoked } = await withAdmin(GATEWAY_URL, ADMIN_TOKEN, (admin) => admin.revokeKey({ params: { keyId } }));
console.log(revoked ? `revoked ${keyId}` : `no active key ${keyId}`);
process.exit(revoked ? 0 : 1);
