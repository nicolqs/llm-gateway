import { createHash, timingSafeEqual } from "node:crypto";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import { createAccount, createApiKey, type KeyCache, revokeApiKey } from "../auth.ts";
import type { Ledger } from "../billing/ledger.ts";
import type { Db } from "../db/index.ts";
import { AdminApi } from "./api.ts";

export interface AdminDeps {
  db: Db;
  ledger: Ledger;
  keyCache: KeyCache;
  /** Without a token the admin API answers 404. */
  token?: string;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export function createAdmin({ db, ledger, keyCache, token }: AdminDeps): (request: Request) => Promise<Response> {
  const requireAccount = Effect.fn("requireAccount")(function* (id: string) {
    const row = yield* Effect.promise(() => db.get("SELECT 1 FROM accounts WHERE id = ?", [id]));
    if (!row) return yield* new HttpApiError.NotFound();
  });

  const handlers = HttpApiBuilder.group(AdminApi, "admin", (h) =>
    h.handleAll({
      createAccount: ({ payload: p }) =>
        Effect.promise(async () => ({
          accountId: await createAccount(db, p.name, p.balanceMicro, p.spendLimitMicro, p),
        })),
      createKey: ({ params, payload }) =>
        Effect.gen(function* () {
          yield* requireAccount(params.accountId);
          const { id, key } = yield* Effect.promise(() => createApiKey(db, params.accountId, payload));
          return { keyId: id, apiKey: key };
        }),
      addCredit: ({ params, payload }) =>
        Effect.gen(function* () {
          yield* requireAccount(params.accountId);
          return { applied: yield* Effect.promise(() => ledger.credit(params.accountId, payload.amountMicro, payload.ref)) };
        }),
      revokeKey: ({ params }) => Effect.promise(async () => ({ revoked: await revokeApiKey(db, params.keyId, keyCache) })),
    }),
  );
  const { handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(AdminApi).pipe(Layer.provide(handlers), Layer.provide(HttpServer.layerServices)),
  );

  return async (request) => {
    if (!token) return new Response("Not found.", { status: 404 });
    const given = request.headers.get("authorization") ?? "";
    if (!timingSafeEqual(digest(given), digest(`Bearer ${token}`))) return new Response("Unauthorized.", { status: 401 });
    return handler(request);
  };
}
