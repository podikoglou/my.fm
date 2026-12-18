import { Clock, Context, Effect, Layer, Predicate } from "effect";

import { AuthService, type AuthError } from "../auth/service.ts";
import { classifyDbError, type D1QueryError, type D1QuotaExceededError } from "../db/errors.ts";
import type { DatabaseRequirements } from "../db/service.ts";
import { findIngestionRun, recordIngestionRun } from "../db/queries/ingestionRuns.ts";
import {
  findSpotifyAccounts,
  markUserFetchFailed,
  updateUserFetchState,
  type UserFetchStateUpdate,
} from "../db/queries/users.ts";
import { D1Client } from "@effect/sql-d1";
import { SqlClient } from "effect/sql";
import { Scrobbles } from "../scrobbles/service.ts";
import type { SpotifyQuotaExceededError } from "../spotify/errors.ts";
import { SpotifyClient } from "../spotify/service.ts";
import { INGESTION_EVENTS, logIngestionEvent, logIngestionFailure } from "./events.ts";
import {
  ACTIVE_WINDOW_MS,
  MAX_SPOTIFY_FETCHES_PER_TICK,
  computeQuotaBlock,
  decayedQuotaPenalty,
  isSpotifyAttemptDue,
  isUserActive,
  quotaPenaltyAfter429,
  scheduleUrgency,
  toPlayRecord,
} from "./schedule.ts";

export interface IngestionApi {
  readonly run: (now?: Date) => Effect.Effect<void>;
}

const RECENTLY_PLAYED_LIMIT = 50;

type AccountOutcome =
  | { readonly kind: "ok"; readonly plays: number }
  | { readonly kind: "failed"; readonly spotifyAttempted: boolean }
  | { readonly kind: "spotify-quota"; readonly error: SpotifyQuotaExceededError }
  | { readonly kind: "d1-quota"; readonly error: D1QuotaExceededError };

type SpotifyAccount = Effect.Success<ReturnType<typeof findSpotifyAccounts>>[number];

function logD1Quota(error: D1QuotaExceededError): Effect.Effect<void> {
  const event =
    error.limit === "row-read" ? INGESTION_EVENTS.d1ReadLimit : INGESTION_EVENTS.d1WriteLimit;

  return logIngestionFailure(event, error);
}

function deduplicateByUserId<T extends { readonly userId: string }>(
  accounts: ReadonlyArray<T>,
): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];

  for (const account of accounts) {
    if (seen.has(account.userId)) {
      continue;
    }

    seen.add(account.userId);
    unique.push(account);
  }

  return unique;
}

export class Ingestion extends Context.Service<Ingestion, IngestionApi>()(
  "@my.fm/api/ingestion/Ingestion",
) {
  static readonly layer: Layer.Layer<
    Ingestion,
    never,
    DatabaseRequirements | AuthService | Scrobbles | SpotifyClient
  > = Layer.effect(
    Ingestion,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const d1 = yield* D1Client.D1Client;
      const auth = yield* AuthService;
      const scrobbles = yield* Scrobbles;
      const spotify = yield* SpotifyClient;

      const recordHeartbeatSafe = Effect.fn("Ingestion.recordHeartbeatSafe")(function* (values: {
        readonly at: Date;
        readonly status: "ok" | "partial" | "quota";
        readonly blockedUntil?: Date | null;
        readonly quotaPenalty: number;
        readonly quotaPenaltyUpdatedAt: Date | null;
        readonly lastSpotifyAttemptAt: Date | null;
      }) {
        yield* recordIngestionRun(values).pipe(
          Effect.catchTag("D1QuotaExceededError", (error) => logD1Quota(error)),
          Effect.catchTag("D1QueryError", (error) => Effect.die(error)),
        );
      });

      const markFetchFailedSafe = Effect.fn("Ingestion.markFetchFailedSafe")(function* (
        userId: string,
        at: Date,
      ) {
        yield* markUserFetchFailed(userId, at).pipe(
          Effect.catchTag("D1QuotaExceededError", (error) => logD1Quota(error)),
          Effect.catchTag("D1QueryError", (error) =>
            logIngestionFailure(INGESTION_EVENTS.accountFailed, userId, error),
          ),
        );
      });

      const ingestAccount = Effect.fn("Ingestion.ingestAccount")(function* (
        account: SpotifyAccount,
        now: Date,
      ): Effect.fn.Return<AccountOutcome, never, DatabaseRequirements> {
        const userState = account;

        type TokenResult =
          | { readonly ok: true; readonly accessToken: string | null }
          | { readonly ok: false; readonly kind: "d1-quota"; readonly error: D1QuotaExceededError }
          | { readonly ok: false; readonly kind: "error"; readonly error: AuthError };

        const tokenResult: TokenResult = yield* auth
          .getAccessToken({ accountId: account.id, userId: account.userId })
          .pipe(
            Effect.map((accessToken): TokenResult => ({ ok: true, accessToken })),
            Effect.catchTag("AuthError", (error) => {
              if (error.cause instanceof Error) {
                const dbError = classifyDbError(error.cause);

                if (Predicate.isTagged(dbError, "D1QuotaExceededError")) {
                  return Effect.succeed<TokenResult>({
                    ok: false,
                    kind: "d1-quota",
                    error: dbError,
                  });
                }
              }

              return Effect.succeed<TokenResult>({ ok: false, kind: "error", error });
            }),
          );

        if (!tokenResult.ok) {
          if (tokenResult.kind === "d1-quota") {
            return { kind: "d1-quota", error: tokenResult.error };
          }

          yield* logIngestionFailure(
            INGESTION_EVENTS.accountFailed,
            account.userId,
            tokenResult.error,
          );
          yield* markFetchFailedSafe(account.userId, now);

          return { kind: "failed", spotifyAttempted: false };
        }

        if (!tokenResult.accessToken) {
          yield* logIngestionFailure(INGESTION_EVENTS.tokenMissing, account.userId);
          yield* markFetchFailedSafe(account.userId, now);

          return { kind: "failed", spotifyAttempted: false };
        }

        const client = spotify.forAccessToken(tokenResult.accessToken);

        const cursor = userState.lastRecentTracksFetchTime;

        const pageResult = yield* client
          .getRecentlyPlayedTracks(
            RECENTLY_PLAYED_LIMIT,
            cursor ? { type: "after", timestamp: cursor.getTime() } : undefined,
          )
          .pipe(
            Effect.map((page) => ({ ok: true as const, items: page.items })),
            Effect.catchTag("SpotifyQuotaExceededError", (error) =>
              Effect.succeed({ ok: false as const, kind: "spotify-quota" as const, error }),
            ),
            Effect.catchTag("SpotifyClientError", (error) =>
              Effect.succeed({ ok: false as const, kind: "error" as const, error }),
            ),
          );

        if (!pageResult.ok) {
          if (pageResult.kind === "spotify-quota") {
            return { kind: "spotify-quota", error: pageResult.error };
          }

          yield* logIngestionFailure(
            INGESTION_EVENTS.accountFailed,
            account.userId,
            pageResult.error,
          );
          yield* markFetchFailedSafe(account.userId, now);

          return { kind: "failed", spotifyAttempted: true };
        }

        const plays = pageResult.items;

        const recordsResult = yield* Effect.tryPromise({
          try: () => Promise.all(plays.map((play) => toPlayRecord(account.userId, play))),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          Effect.map((records) => ({ ok: true as const, records })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

        if (!recordsResult.ok) {
          yield* logIngestionFailure(
            INGESTION_EVENTS.accountFailed,
            account.userId,
            recordsResult.error,
          );
          yield* markFetchFailedSafe(account.userId, now);

          return { kind: "failed", spotifyAttempted: true };
        }

        const { records } = recordsResult;

        type WriteResult =
          | { readonly ok: true }
          | { readonly ok: false; readonly kind: "d1-quota"; readonly error: D1QuotaExceededError }
          | { readonly ok: false; readonly kind: "error"; readonly error: D1QueryError };

        const persistResult: WriteResult = yield* scrobbles.persistPlays(records).pipe(
          Effect.as<WriteResult>({ ok: true }),
          Effect.catchTag("D1QuotaExceededError", (error) =>
            Effect.succeed<WriteResult>({ ok: false, kind: "d1-quota", error }),
          ),
          Effect.catchTag("D1QueryError", (error) =>
            Effect.succeed<WriteResult>({ ok: false, kind: "error", error }),
          ),
        );

        if (!persistResult.ok) {
          if (persistResult.kind === "d1-quota") {
            return { kind: "d1-quota", error: persistResult.error };
          }

          yield* logIngestionFailure(
            INGESTION_EVENTS.accountFailed,
            account.userId,
            persistResult.error,
          );

          return { kind: "failed", spotifyAttempted: true };
        }

        let newestPlayDate: Date | null = null;
        let hasRecentPlay = false;

        for (const record of records) {
          const date = record.scrobbleDate;

          if (!date) {
            continue;
          }

          if (!newestPlayDate || date.getTime() > newestPlayDate.getTime()) {
            newestPlayDate = date;
          }

          if (now.getTime() - date.getTime() < ACTIVE_WINDOW_MS) {
            hasRecentPlay = true;
          }
        }

        const nextCursor = newestPlayDate ?? cursor ?? now;

        const update: UserFetchStateUpdate = hasRecentPlay
          ? {
              lastFetchedAt: now,
              lastRecentTracksFetchTime: nextCursor,
              lastActiveAt: newestPlayDate ?? now,
            }
          : {
              lastFetchedAt: now,
              lastRecentTracksFetchTime: nextCursor,
            };

        const updateResult: WriteResult = yield* updateUserFetchState(account.userId, update).pipe(
          Effect.as<WriteResult>({ ok: true }),
          Effect.catchTag("D1QuotaExceededError", (error) =>
            Effect.succeed<WriteResult>({ ok: false, kind: "d1-quota", error }),
          ),
          Effect.catchTag("D1QueryError", (error) =>
            Effect.succeed<WriteResult>({ ok: false, kind: "error", error }),
          ),
        );

        if (!updateResult.ok) {
          if (updateResult.kind === "d1-quota") {
            return { kind: "d1-quota", error: updateResult.error };
          }

          yield* logIngestionFailure(
            INGESTION_EVENTS.accountFailed,
            account.userId,
            updateResult.error,
          );

          return { kind: "failed", spotifyAttempted: true };
        }

        yield* logIngestionEvent({
          event: INGESTION_EVENTS.accountIngested,
          userId: account.userId,
          plays: plays.length,
        });

        return { kind: "ok", plays: plays.length };
      });

      const run = Effect.fn("Ingestion.run")(function* (nowOverride?: Date) {
        const nowMs = yield* Clock.currentTimeMillis;
        const now = nowOverride ?? new Date(nowMs);

        const previousResult = yield* findIngestionRun().pipe(
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catchTag("D1QuotaExceededError", (error) =>
            Effect.succeed({ ok: false as const, error }),
          ),
          Effect.catchTag("D1QueryError", (error) => Effect.die(error)),
        );

        if (!previousResult.ok) {
          yield* logD1Quota(previousResult.error);

          return;
        }

        const previous = previousResult.value;
        const storedPenalty = previous?.quotaPenalty ?? 0;
        const storedPenaltyUpdatedAt = previous?.quotaPenaltyUpdatedAt ?? null;

        let quotaPenalty = decayedQuotaPenalty(storedPenalty, storedPenaltyUpdatedAt, now);
        let quotaPenaltyUpdatedAt = quotaPenalty === storedPenalty ? storedPenaltyUpdatedAt : now;
        let lastSpotifyAttemptAt = previous?.lastSpotifyAttemptAt ?? null;

        if (previous?.blockedUntil && previous.blockedUntil.getTime() > now.getTime()) {
          yield* logIngestionEvent({
            event: INGESTION_EVENTS.runSkipped,
            blockedUntil: previous.blockedUntil.toISOString(),
          });
          yield* recordHeartbeatSafe({
            at: now,
            status: "quota",
            blockedUntil: previous.blockedUntil,
            quotaPenalty,
            quotaPenaltyUpdatedAt,
            lastSpotifyAttemptAt,
          });

          return;
        }

        if (!isSpotifyAttemptDue(lastSpotifyAttemptAt, now, quotaPenalty)) {
          yield* recordHeartbeatSafe({
            at: now,
            status: "ok",
            blockedUntil: null,
            quotaPenalty,
            quotaPenaltyUpdatedAt,
            lastSpotifyAttemptAt,
          });

          return;
        }

        const accountsResult = yield* findSpotifyAccounts().pipe(
          Effect.map((rows) => ({ ok: true as const, rows })),
          Effect.catchTag("D1QuotaExceededError", (error) =>
            Effect.succeed({ ok: false as const, error }),
          ),
          Effect.catchTag("D1QueryError", (error) => Effect.die(error)),
        );

        if (!accountsResult.ok) {
          yield* logD1Quota(accountsResult.error);

          return;
        }

        const uniqueAccounts = deduplicateByUserId(accountsResult.rows);

        const queue = uniqueAccounts
          .flatMap((account) => {
            const urgency = scheduleUrgency(account, now, quotaPenalty);

            if (urgency < 1) {
              return [];
            }

            return [
              {
                account,
                urgency,
                active: isUserActive(account.lastActiveAt, now),
              },
            ];
          })
          .sort((a, b) => b.urgency - a.urgency || Number(b.active) - Number(a.active));

        let fetched = 0;
        let skipped = uniqueAccounts.length - queue.length;
        let totalPlays = 0;
        let failures = 0;
        let spotifyAttempts = 0;
        let queueIndex = 0;

        for (; queueIndex < queue.length; queueIndex++) {
          if (spotifyAttempts >= MAX_SPOTIFY_FETCHES_PER_TICK) {
            break;
          }

          const item = queue[queueIndex];

          if (!item) {
            continue;
          }

          const outcome = yield* ingestAccount(item.account, now);

          if (outcome.kind === "spotify-quota") {
            lastSpotifyAttemptAt = now;

            yield* logIngestionFailure(INGESTION_EVENTS.quotaExhausted, outcome.error);

            const blockedUntil = computeQuotaBlock(outcome.error.retryAfterSeconds, now);

            quotaPenalty = quotaPenaltyAfter429(quotaPenalty, outcome.error.retryAfterSeconds);
            quotaPenaltyUpdatedAt = now;

            yield* recordHeartbeatSafe({
              at: now,
              status: "quota",
              blockedUntil,
              quotaPenalty,
              quotaPenaltyUpdatedAt,
              lastSpotifyAttemptAt,
            });

            yield* logIngestionEvent({
              event: INGESTION_EVENTS.runComplete,
              status: "quota",
              accounts: uniqueAccounts.length,
              fetched,
              skipped: skipped + queue.length - queueIndex,
              plays: totalPlays,
              failures,
              retryAfterSeconds: outcome.error.retryAfterSeconds,
              quotaPenalty,
            });

            return;
          }

          if (outcome.kind === "d1-quota") {
            yield* logD1Quota(outcome.error);

            return;
          }

          if (outcome.kind === "failed") {
            failures += 1;

            if (outcome.spotifyAttempted) {
              lastSpotifyAttemptAt = now;
              spotifyAttempts += 1;
            }

            continue;
          }

          lastSpotifyAttemptAt = now;
          spotifyAttempts += 1;
          fetched += 1;
          totalPlays += outcome.plays;
        }

        skipped += queue.length - queueIndex;

        const status = failures === 0 ? "ok" : "partial";

        yield* logIngestionEvent({
          event: INGESTION_EVENTS.runComplete,
          status,
          accounts: uniqueAccounts.length,
          fetched,
          skipped,
          plays: totalPlays,
          failures,
          quotaPenalty,
        });

        yield* recordHeartbeatSafe({
          at: now,
          status,
          blockedUntil: null,
          quotaPenalty,
          quotaPenaltyUpdatedAt,
          lastSpotifyAttemptAt,
        });
      });

      return Ingestion.of({
        run: (nowOverride) =>
          run(nowOverride).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(D1Client.D1Client, d1),
          ),
      });
    }),
  );
}
