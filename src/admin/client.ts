import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { AdminApi } from "./api.ts";

const make = (baseUrl: string, token: string) =>
  HttpApiClient.make(AdminApi, { baseUrl, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) });

type AdminClient = Effect.Success<ReturnType<typeof make>>["admin"];

/** Runs one program against the admin API of a running gateway. */
export const withAdmin = <A, E>(baseUrl: string, token: string, use: (admin: AdminClient) => Effect.Effect<A, E>): Promise<A> =>
  make(baseUrl, token).pipe(
    Effect.flatMap((client) => use(client.admin)),
    Effect.provide(FetchHttpClient.layer),
    Effect.runPromise,
  );
