import { Effect } from "effect";

import { ServiceUnavailableError } from "../api/index.ts";
import type { D1QueryError, D1QuotaExceededError } from "../db/errors.ts";

export const quotaError = {
  D1QuotaExceededError: (error: D1QuotaExceededError) =>
    Effect.fail(new ServiceUnavailableError({ error: error.message })),
};

export const dbErrors = {
  ...quotaError,
  D1QueryError: (error: D1QueryError) => Effect.die(error),
};

export const profileErrors = {
  UserNotFoundError: () => Effect.fail({ error: "User not found" as const }),
  ProfilePrivateError: () => Effect.fail({ error: "Profile is private" as const }),
};
