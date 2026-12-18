import { refreshAccessToken } from "better-auth/oauth2";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { insertSpotifyReauthNotificationForRefreshToken } from "../db/queries/notifications.ts";
import { SPOTIFY_REAUTH_NOTIFICATION } from "../notifications/spotify-reauth.ts";

const SPOTIFY_TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";

interface SpotifyRefreshConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly clientKey?: string | undefined;
}

const SpotifyTokenFailure = Schema.Struct({
  status: Schema.optionalKey(Schema.Finite),
  error: Schema.optionalKey(Schema.String),
});

const decodeSpotifyTokenFailure = Schema.decodeUnknownOption(SpotifyTokenFailure);

function needsSpotifyReauthorization(cause: unknown) {
  const failure = decodeSpotifyTokenFailure(cause).pipe(Option.getOrUndefined);

  return failure?.error === "invalid_client" || failure?.error === "invalid_grant";
}

function describeRefreshFailure(cause: unknown) {
  if (cause instanceof Error) {
    return { name: cause.name, message: cause.message };
  }

  const failure = decodeSpotifyTokenFailure(cause).pipe(Option.getOrUndefined);

  if (!failure) {
    return { name: "UnknownError", message: String(cause) };
  }

  return {
    name: "SpotifyTokenEndpointError",
    status: failure.status,
    error: failure.error,
  };
}

export function createSpotifyRefreshAccessToken(
  database: SqlClient.SqlClient,
  config: SpotifyRefreshConfig,
) {
  return async (refreshToken: string) => {
    try {
      return await refreshAccessToken({
        refreshToken,
        options: {
          clientId: config.clientId,
          clientKey: config.clientKey,
          clientSecret: config.clientSecret,
        },
        tokenEndpoint: SPOTIFY_TOKEN_ENDPOINT,
      });
    } catch (error) {
      console.warn("spotify token refresh failed", describeRefreshFailure(error));

      if (needsSpotifyReauthorization(error)) {
        await Effect.runPromise(
          insertSpotifyReauthNotificationForRefreshToken(
            refreshToken,
            SPOTIFY_REAUTH_NOTIFICATION,
          ).pipe(Effect.provideService(SqlClient.SqlClient, database)),
        ).catch(() => {
          console.warn("could not create spotify reauthorization notification");
        });
      }

      throw error;
    }
  };
}
