import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Layer, Option, Redacted } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { fileURLToPath } from "node:url";

import { API_DEV_PORT } from "../../dev.ts";
import { StageDomain } from "../../stage-domain.ts";
import { AuthConfig } from "./auth/service.ts";
import { DbLive } from "./db/service.ts";
import { Imports } from "./import/service.ts";
import { Ingestion } from "./ingestion/service.ts";
import { handleOAuthEdgeRequest } from "./oauth/edge.ts";
import { RateLimiter } from "./rate-limit/service.ts";
import { RATE_LIMITS, type RateLimitBindingName } from "./rate-limits.ts";
import { ImportsStorage } from "./storage/service.ts";
import { IngestionLive } from "./worker.ts";

/** D1 database with the handwritten SQL migrations. */
export const Database = Cloudflare.D1.Database("Database", {
  migrations: fileURLToPath(new URL("../migrations/", import.meta.url).href),
});

export const ImportsBucket = Cloudflare.R2.Bucket("ImportsBucket");
export const OAuthKv = Cloudflare.KV.Namespace("OAuthKv");

/**
 * Minted once and kept in stack state. A new value would invalidate every
 * session that Better Auth has issued.
 */
const BetterAuthSecret = Alchemy.makeRandom("BetterAuthSecret");

function rateLimitResource(name: RateLimitBindingName) {
  const { namespaceId, limit, period } = RATE_LIMITS[name];

  return Cloudflare.Workers.RateLimit(name, { namespaceId, simple: { limit, period } });
}

export const AuthRateLimit = rateLimitResource("AUTH_RATE_LIMIT");
export const PublicReadRateLimit = rateLimitResource("PUBLIC_READ_RATE_LIMIT");

/**
 * Effectful Alchemy Cloudflare Worker definition.
 *
 * The outer Effect binds Cloudflare resources (D1, R2, KV, rate limits,
 * secrets) and registers the one-minute Cron trigger at deploy and cold-start
 * time. The inner `fetch` and `cron` Effects resolve request-scoped bindings
 * into typed Effect service Layers.
 *
 * Must be the module's default export: the Worker bundle's virtual entry
 * imports it as `entrypoint`.
 */
export default class Worker extends Cloudflare.Workers.Worker<Worker>()(
  "Worker",
  Effect.gen(function* () {
    const domain = yield* StageDomain;
    const stage = yield* Alchemy.Stage;

    return {
      main: import.meta.url,
      compatibility: { date: "2026-11-02", flags: ["global_fetch_strictly_public"] },
      dev: { port: API_DEV_PORT, strictPort: true },
      cache: { enabled: true },
      observability: { enabled: true, issues: { enabled: true } },
      // The website reaches this Worker through its service binding, so a
      // stage with a domain serves auth on that one origin only.
      workersDev: Option.isNone(domain),
      env: {
        BETTER_AUTH_SECRET: BetterAuthSecret,
        SPOTIFY_CLIENT_ID: Config.String("SPOTIFY_CLIENT_ID"),
        SPOTIFY_CLIENT_SECRET: Config.Redacted("SPOTIFY_CLIENT_SECRET"),
        INGESTION_MIN_INTERVAL_MS: stage === "preview" ? String(2 * 60 * 60_000) : "0",
        ...Option.match(domain, {
          onNone: () => ({}),
          onSome: (hostname) => ({ BETTER_AUTH_URL: `https://${hostname}` }),
        }),
      },
    };
  }),
  Effect.gen(function* () {
    const dbClient = yield* Cloudflare.D1.QueryDatabase(Database);
    const importsBucket = yield* Cloudflare.R2.ReadWriteBucket(ImportsBucket);
    const oauthKv = yield* Cloudflare.KV.ReadWriteNamespace(OAuthKv);
    // The module-scope values from `rateLimitResource` are already the
    // binding values: yield them directly. Re-calling the constructor with the
    // binding as its `name` arg crashes, since `props` is then undefined.
    const authLimiter = yield* AuthRateLimit;
    const publicReadLimiter = yield* PublicReadRateLimit;

    const makeInfraLayer = Effect.gen(function* () {
      const rawDb = yield* dbClient.raw;
      const rawBucket = yield* importsBucket.raw;
      const rawAuthLimiter = yield* authLimiter.raw;
      const rawPublicReadLimiter = yield* publicReadLimiter.raw;
      const betterAuthSecret = yield* Config.String("BETTER_AUTH_SECRET").pipe(Effect.orDie);
      const spotifyClientId = yield* Config.String("SPOTIFY_CLIENT_ID").pipe(Effect.orDie);

      const betterAuthUrl = yield* Config.String("BETTER_AUTH_URL").pipe(
        Config.option,
        Effect.map(Option.getOrUndefined),
        Effect.orDie,
      );

      const spotifyClientSecret = yield* Config.Redacted("SPOTIFY_CLIENT_SECRET").pipe(
        Effect.map(Redacted.value),
        Effect.orDie,
      );

      return Layer.mergeAll(
        DbLive(rawDb),
        ImportsStorage.layerFromBinding(rawBucket),
        RateLimiter.layerFromBindings({
          AUTH_RATE_LIMIT: rawAuthLimiter,
          PUBLIC_READ_RATE_LIMIT: rawPublicReadLimiter,
        }),
        AuthConfig.layer({
          betterAuthSecret,
          betterAuthUrl,
          spotifyClientId,
          spotifyClientSecret,
        }),
      );
    });

    yield* Cloudflare.Workers.cron("*/15 * * * *", (controller) =>
      Effect.gen(function* () {
        const minIntervalMs = yield* Config.Number("INGESTION_MIN_INTERVAL_MS").pipe(Effect.orDie);
        const infraLayer = yield* makeInfraLayer;

        const cronLayer = Layer.mergeAll(IngestionLive, Imports.layer).pipe(
          Layer.provide(infraLayer),
        );

        yield* Effect.gen(function* () {
          const ingestion = yield* Ingestion;
          const imports = yield* Imports;

          yield* ingestion.run(new Date(controller.scheduledTime), minIntervalMs);
          yield* imports.runTick();
        }).pipe(Effect.provide(cronLayer));
      }),
    );

    return {
      fetch: Effect.gen(function* () {
        const infraLayer = yield* makeInfraLayer;
        const rawKv = yield* oauthKv.raw;
        const workerCtx = yield* Cloudflare.Workers.WorkerExecutionContext;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const webRequest = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);

        const webResponse = yield* Effect.promise(() =>
          handleOAuthEdgeRequest(webRequest, rawKv, workerCtx.raw, infraLayer),
        );

        return HttpServerResponse.fromWeb(webResponse);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.R2.ReadWriteBucketBinding,
        Cloudflare.KV.ReadWriteNamespaceBinding,
        Cloudflare.Workers.RateLimitBinding,
        Cloudflare.Workers.CronEventSourceLive,
      ),
    ),
  ),
) {}
