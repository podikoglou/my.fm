import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { SqlClient as SqlClientService } from "effect/sql/SqlClient";

import type { DbError } from "../db/errors.ts";
import { asDbError } from "../db/service.ts";
import {
  acknowledgeNotificationsByType,
  hasUnacknowledgedNotificationOfType,
  insertNotification,
} from "../db/queries/notifications.ts";
import type { User } from "../db/schema.ts";
import { SPOTIFY_SCOPES } from "../spotify/scopes.ts";
import type { NotificationSource } from "./service.ts";

export const SPOTIFY_REAUTH_TYPE = "spotify-reauth";

const TITLE = "Reconnect Spotify";

const BODY = "Sign in again to give my.fm the Spotify permissions it needs.";

function hasEveryScope(granted: string | null) {
  const scopes = new Set(granted?.split(/[ ,]+/).filter(Boolean) ?? []);

  return SPOTIFY_SCOPES.every((scope) => scopes.has(scope));
}

const hasSpotifyAccountLackingScope = Effect.fn("Notifications.hasSpotifyAccountLackingScope")(
  function* (userId: User["id"]) {
    const sql = yield* SqlClient.SqlClient;

    const find = SqlSchema.findAll({
      Request: Schema.Struct({ userId: Schema.String }),
      Result: Schema.Struct({ scope: Schema.NullOr(Schema.String) }),
      execute: ({ userId }) =>
        sql`SELECT scope FROM accounts WHERE user_id = ${userId} AND provider_id = 'spotify'`,
    });

    const accounts = yield* asDbError(find({ userId }));

    return accounts.some(({ scope }) => !hasEveryScope(scope));
  },
);

export const spotifyReauthNotificationSource: NotificationSource = {
  type: SPOTIFY_REAUTH_TYPE,
  sync: Effect.fn("Notifications.syncSpotifyReauth")(function* (
    userId: User["id"],
    nowMs: number,
  ): Effect.fn.Return<void, DbError, SqlClientService> {
    const needsReauth = yield* hasSpotifyAccountLackingScope(userId);
    const hasOpenNotice = yield* hasUnacknowledgedNotificationOfType(userId, SPOTIFY_REAUTH_TYPE);

    if (needsReauth === hasOpenNotice) {
      return;
    }

    if (needsReauth) {
      yield* insertNotification(userId, {
        type: SPOTIFY_REAUTH_TYPE,
        title: TITLE,
        body: BODY,
      });

      return;
    }

    yield* acknowledgeNotificationsByType(userId, SPOTIFY_REAUTH_TYPE, nowMs);
  }),
};
