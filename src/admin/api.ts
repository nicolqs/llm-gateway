import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/http-api";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const MicroUsd = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const limits = { rpmLimit: Schema.optionalKey(PositiveInt), tpmLimit: Schema.optionalKey(PositiveInt) };

/** The admin API. The server implements it and the scripts call it through a client generated from it. */
export const AdminApi = HttpApi.make("admin").add(
  HttpApiGroup.make("admin")
    .add(
      HttpApiEndpoint.post("createAccount", "/accounts", {
        payload: Schema.Struct({
          name: Schema.NonEmptyString,
          balanceMicro: Schema.optionalKey(MicroUsd),
          spendLimitMicro: Schema.optionalKey(PositiveInt),
          ...limits,
        }),
        success: Schema.Struct({ accountId: Schema.String }),
      }),
    )
    .add(
      HttpApiEndpoint.post("createKey", "/accounts/:accountId/keys", {
        params: { accountId: Schema.String },
        payload: Schema.Struct({
          ...limits,
          zdrOnly: Schema.optionalKey(Schema.Boolean),
          denyDataCollection: Schema.optionalKey(Schema.Boolean),
          priority: Schema.optionalKey(Schema.Literals(["high", "low"])),
        }),
        success: Schema.Struct({ keyId: Schema.String, apiKey: Schema.String }),
        error: HttpApiError.NotFound,
      }),
    )
    .add(
      HttpApiEndpoint.post("addCredit", "/accounts/:accountId/credits", {
        params: { accountId: Schema.String },
        payload: Schema.Struct({ amountMicro: PositiveInt, ref: Schema.NonEmptyString }),
        success: Schema.Struct({ applied: Schema.Boolean }),
        error: HttpApiError.NotFound,
      }),
    )
    .add(
      HttpApiEndpoint.delete("revokeKey", "/keys/:keyId", {
        params: { keyId: Schema.String },
        success: Schema.Struct({ revoked: Schema.Boolean }),
      }),
    )
    .prefix("/admin"),
);
