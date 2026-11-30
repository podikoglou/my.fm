import { env } from "cloudflare:workers";
import { Cause, Effect, Exit, Layer } from "effect";
import { http } from "msw";
import { describe, expect, test } from "vitest";

import { AuthConfig } from "../src/auth/service.ts";
import { getSpotifyQuotaError, SpotifyQuotaExceededError } from "../src/spotify/errors.ts";
import { SpotifyClient } from "../src/spotify/service.ts";
import { network } from "./network.ts";

const quotaBody = {
  error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" },
};

const sdkQuotaError = "The app has exceeded its rate limits.";

function makeTestSpotifyLayer() {
  return SpotifyClient.layer.pipe(
    Layer.provide(
      AuthConfig.layer({
        betterAuthSecret: env.BETTER_AUTH_SECRET,
        spotifyClientId: env.SPOTIFY_CLIENT_ID,
        spotifyClientSecret: env.SPOTIFY_CLIENT_SECRET,
      }),
    ),
  );
}

function runWithSpotify<A, E>(
  effect: Effect.Effect<A, E, SpotifyClient>,
): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(effect.pipe(Effect.provide(makeTestSpotifyLayer())));
}

describe("getSpotifyQuotaError", () => {
  test("reports the SDK quota error without a retry window", () => {
    const quota = getSpotifyQuotaError(new Error(sdkQuotaError));

    expect(quota).toBeInstanceOf(SpotifyQuotaExceededError);
    expect(quota?.retryAfterSeconds).toBeNull();
  });

  test("reports the retry window from a client quota error", () => {
    const quota = getSpotifyQuotaError(
      new SpotifyQuotaExceededError({ retryAfterSeconds: 66_362, reason: null }),
    );

    expect(quota).toBeInstanceOf(SpotifyQuotaExceededError);
    expect(quota?.retryAfterSeconds).toBe(66_362);
  });

  test("ignores other errors", () => {
    expect(getSpotifyQuotaError(new Error("Spotify unavailable"))).toBeNull();
    expect(getSpotifyQuotaError(new Error("Unrecognised response code: 500"))).toBeNull();
  });
});

describe("SpotifyClient.getRecentlyPlayedTracks", () => {
  test("sends the before cursor without an after cursor", async () => {
    const requested: URL[] = [];

    network.use(
      http.get("https://api.spotify.com/v1/me/player/recently-played", ({ request }) => {
        requested.push(new URL(request.url));

        return Response.json({
          href: request.url,
          items: [],
          limit: 50,
          next: null,
          cursors: { after: null, before: null },
          total: 0,
        });
      }),
    );

    const exit = await runWithSpotify(
      Effect.gen(function* () {
        const spotify = yield* SpotifyClient;

        return yield* spotify.forAccessToken("token-1").getRecentlyPlayedTracks(50, {
          type: "before",
          timestamp: 1_784_000_000_000,
        });
      }),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(requested).toHaveLength(1);
    expect(requested[0]?.searchParams.get("before")).toBe("1784000000000");
    expect(requested[0]?.searchParams.has("after")).toBe(false);
  });

  test("turns a 429 into a quota error with the retry delay", async () => {
    network.use(
      http.get("https://api.spotify.com/v1/me/player/recently-played", async () =>
        Response.json(quotaBody, { status: 429, headers: { "retry-after": "66362" } }),
      ),
    );

    const exit = await runWithSpotify(
      Effect.gen(function* () {
        const spotify = yield* SpotifyClient;

        return yield* spotify.forAccessToken("token-1").getRecentlyPlayedTracks(50);
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);

      expect(error).toBeInstanceOf(SpotifyQuotaExceededError);

      if (error instanceof SpotifyQuotaExceededError) {
        expect(error.retryAfterSeconds).toBe(66_362);
        expect(error.reason).toBe("QUOTA_EXCEEDED");
      }
    }
  });

  test("keeps the quota classification when the response has no retry delay", async () => {
    network.use(
      http.get("https://api.spotify.com/v1/me/player/recently-played", async () =>
        Response.json(quotaBody, { status: 429 }),
      ),
    );

    const exit = await runWithSpotify(
      Effect.gen(function* () {
        const spotify = yield* SpotifyClient;

        return yield* spotify.forAccessToken("token-1").getRecentlyPlayedTracks(50);
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);

      expect(error).toBeInstanceOf(SpotifyQuotaExceededError);

      if (error instanceof SpotifyQuotaExceededError) {
        expect(error.retryAfterSeconds).toBeNull();
        expect(error.reason).toBe("QUOTA_EXCEEDED");
      }
    }
  });

  test("accepts only a whole, non-negative retry delay", async () => {
    const cases: { header: string; expected: number | null }[] = [
      { header: "0", expected: 0 },
      { header: "66362", expected: 66_362 },
      { header: "-5", expected: null },
      { header: "1.5", expected: null },
      { header: "abc", expected: null },
      { header: "", expected: null },
      { header: "Wed, 21 Oct 2026 07:28:00 GMT", expected: null },
    ];

    for (const { header, expected } of cases) {
      network.use(
        http.get("https://api.spotify.com/v1/me/player/recently-played", async () =>
          Response.json(quotaBody, { status: 429, headers: { "retry-after": header } }),
        ),
      );

      const exit = await runWithSpotify(
        Effect.gen(function* () {
          const spotify = yield* SpotifyClient;

          return yield* spotify.forAccessToken("token-1").getRecentlyPlayedTracks(50);
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);

        expect(error).toBeInstanceOf(SpotifyQuotaExceededError);

        if (error instanceof SpotifyQuotaExceededError) {
          expect(error.retryAfterSeconds).toBe(expected);
        }
      }
    }
  });
});
