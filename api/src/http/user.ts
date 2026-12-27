import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { CurrentUser, MyFmApi, OptionalSession } from "../api/index.ts";
import { Users } from "../users/service.ts";
import { dbErrors, profileErrors } from "./errors.ts";

export const UserHandlers = HttpApiBuilder.group(
  MyFmApi,
  "user",
  Effect.fn(function* (handlers) {
    const users = yield* Users;

    return handlers
      .handle("me", () => CurrentUser)
      .handle("byUsername", ({ query }) =>
        Effect.gen(function* () {
          const session = yield* OptionalSession;

          return yield* users
            .viewProfileByUsername(query.username, session?.userId)
            .pipe(Effect.catchTags({ ...profileErrors, ...dbErrors }));
        }),
      )
      .handle("byId", ({ query }) =>
        Effect.gen(function* () {
          const session = yield* OptionalSession;

          return yield* users
            .viewProfileById(query.id, session?.userId)
            .pipe(Effect.catchTags({ ...profileErrors, ...dbErrors }));
        }),
      )
      .handle("updateSettings", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;

          return yield* users.updateSettings(user.id, payload).pipe(Effect.catchTags(dbErrors));
        }),
      )
      .handle("onboard", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;

          return yield* users.onboard(user.id, payload).pipe(
            Effect.catchTags({
              UserNotFoundError: profileErrors.UserNotFoundError,
              AlreadyOnboardedError: () => Effect.fail({ error: "Already onboarded" as const }),
              ...dbErrors,
            }),
          );
        }),
      );
  }),
);
