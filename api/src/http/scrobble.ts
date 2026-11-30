import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { MyFmApi, OptionalSession } from "../api/index.ts";
import { Scrobbles } from "../scrobbles/service.ts";
import { dbErrors, profileErrors } from "./errors.ts";

export const ScrobbleHandlers = HttpApiBuilder.group(
  MyFmApi,
  "scrobble",
  Effect.fn(function* (handlers) {
    const scrobbles = yield* Scrobbles;

    return handlers
      .handle("getRecent", ({ query }) =>
        Effect.gen(function* () {
          const session = yield* OptionalSession;

          return yield* scrobbles
            .getRecent(
              {
                username: query.username,
                offset: query.offset,
                limit: query.limit ?? 8,
                before: query.before,
              },
              session?.userId,
            )
            .pipe(Effect.catchTags({ ...profileErrors, ...dbErrors }));
        }),
      )
      .handle("getMonths", ({ query }) =>
        Effect.gen(function* () {
          const session = yield* OptionalSession;

          return yield* scrobbles
            .getMonths(
              {
                username: query.username,
                timeZone: query.timeZone ?? "UTC",
              },
              session?.userId,
            )
            .pipe(Effect.catchTags({ ...profileErrors, ...dbErrors }));
        }),
      );
  }),
);
