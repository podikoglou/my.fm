import { type MaxInt, SpotifyApi } from "@spotify/web-api-ts-sdk";
import { Context, Effect, Layer } from "effect";

import { AuthConfig } from "../auth/service.ts";
import {
  getSpotifyQuotaError,
  parseRetryAfter,
  spotifyQuotaReason,
  SpotifyClientError,
  SpotifyQuotaExceededError,
  spotifyResponseError,
} from "./errors.ts";

export interface SpotifyArtist {
  readonly uri: string;
  readonly name: string;
}

export interface SpotifyAlbum {
  readonly uri: string;
  readonly name: string;
  readonly release_date: string;
  readonly total_tracks: number;
  readonly album_type: string;
  readonly images: ReadonlyArray<{ readonly url: string }>;
  readonly artists: ReadonlyArray<SpotifyArtist>;
}

export interface SpotifyTrack {
  readonly uri: string;
  readonly name: string;
  readonly track_number: number;
  readonly explicit: boolean;
  readonly duration_ms: number;
  readonly artists: ReadonlyArray<SpotifyArtist>;
  readonly album: SpotifyAlbum;
}

export interface SpotifyPlay {
  readonly played_at: string;
  readonly track: SpotifyTrack;
}

export interface RecentlyPlayedOptions {
  readonly type: "after" | "before";
  readonly timestamp: number;
}

export interface SpotifyUserClient {
  readonly getRecentlyPlayedTracks: (
    limit: MaxInt<50>,
    options?: RecentlyPlayedOptions,
  ) => Effect.Effect<
    { readonly items: ReadonlyArray<SpotifyPlay> },
    SpotifyQuotaExceededError | SpotifyClientError
  >;
}

export interface SpotifyClientApi {
  readonly forAccessToken: (accessToken: string) => SpotifyUserClient;
}

/**
 * Wrap `fetch` so failed responses throw before `@spotify/web-api-ts-sdk`
 * replaces them with a bare message: HTTP 429 becomes
 * `SpotifyQuotaExceededError` with the parsed `Retry-After` header, and any
 * other failure a `SpotifyClientError` with Spotify's status and reason.
 */
async function spotifyFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const response = await fetch(input, init);

  if (response.status === 429) {
    throw new SpotifyQuotaExceededError({
      retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
      reason: await spotifyQuotaReason(response),
    });
  }

  if (!response.ok) {
    throw await spotifyResponseError(response);
  }

  return response;
}

function classifySpotifyError(cause: unknown): SpotifyQuotaExceededError | SpotifyClientError {
  if (cause instanceof SpotifyClientError) {
    return cause;
  }

  if (cause instanceof SpotifyQuotaExceededError || cause instanceof Error) {
    const quota = getSpotifyQuotaError(cause);

    if (quota !== null) {
      return quota;
    }
  }

  return new SpotifyClientError({ status: null, reason: null, requestId: null, cause });
}

function makeSdkUserClient(clientId: string, accessToken: string): SpotifyUserClient {
  // Better Auth refreshes the access token before this client is constructed.
  const sdk = SpotifyApi.withAccessToken(
    clientId,
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "",
    },
    { fetch: spotifyFetch },
  );

  const getRecentlyPlayedTracks = Effect.fn("SpotifyClient.getRecentlyPlayedTracks")(function* (
    limit: MaxInt<50>,
    options?: RecentlyPlayedOptions,
  ) {
    return yield* Effect.tryPromise({
      try: () => sdk.player.getRecentlyPlayedTracks(limit, options),
      catch: classifySpotifyError,
    });
  });

  return { getRecentlyPlayedTracks };
}

export class SpotifyClient extends Context.Service<SpotifyClient, SpotifyClientApi>()(
  "@my.fm/api/spotify/SpotifyClient",
) {
  static readonly layer: Layer.Layer<SpotifyClient, never, AuthConfig> = Layer.effect(
    SpotifyClient,
    Effect.gen(function* () {
      const config = yield* AuthConfig;

      return SpotifyClient.of({
        forAccessToken: (accessToken) => makeSdkUserClient(config.spotifyClientId, accessToken),
      });
    }),
  );

  static readonly layerFromFactory = (
    forAccessToken: (accessToken: string) => SpotifyUserClient,
  ): Layer.Layer<SpotifyClient> => Layer.succeed(SpotifyClient, { forAccessToken });
}
