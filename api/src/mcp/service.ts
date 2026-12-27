import type { CallToolRequest, CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import { Context, Effect, Layer, Predicate, Result, Schema } from "effect";

import { TimeZoneSchema } from "../api/scrobble.ts";
import { NanoidSchema } from "../api/validators.ts";
import {
  DEFAULT_SAMPLE_SIZE,
  DEFAULT_TOP_LIMIT,
  chartPeriodFields,
  type ChartRange,
  StatsInputSchemas,
  TimelineBucketSchema,
  TopKindSchema,
} from "../api/stats.ts";
import { RateLimiter } from "../rate-limit/service.ts";
import type { RateLimitBindingName } from "../rate-limits.ts";
import { Scrobbles } from "../scrobbles/service.ts";
import { Stats } from "../stats/service.ts";
import { Users } from "../users/service.ts";

import { calendarCursor, CalendarRangeFields, exclusiveRange, resolveToolRange } from "./range.ts";
import { presentRecentPlay, RecentExtras } from "./recent.ts";

const TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

const GetMeInputSchema = Schema.Struct({});

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const ListenerUsername = Schema.optionalKey(
  NonEmptyString.annotate({
    description: "Defaults to the signed-in listener. Supply a username to read another profile.",
  }),
);

const GetUserInputSchema = Schema.Struct({
  username: Schema.optional(NonEmptyString),
  id: Schema.optional(NanoidSchema),
}).check(
  Schema.makeFilter(({ username, id }) => (username === undefined) !== (id === undefined), {
    message: "Provide either username or id",
  }),
);

const DEFAULT_RECENT_LIMIT = 50;

const GetRecentScrobblesInputSchema = Schema.Struct({
  include: Schema.optionalKey(RecentExtras),
  username: ListenerUsername,
  since: Schema.optionalKey(
    StatsInputSchemas.unixSeconds.annotate({
      description:
        "Inclusive Unix seconds. For a local day use midnight in the listener's time zone.",
    }),
  ),
  until: Schema.optionalKey(
    StatsInputSchemas.unixSeconds.annotate({
      description:
        "Exclusive Unix seconds. For a local day use the next midnight in the same time zone.",
    }),
  ),
  cursor: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Pass the previous page’s nextCursor with the same filters to continue. Omit it for the first page. A null nextCursor means all dated plays in the range have been returned.",
    }),
  ),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))
    .annotate({
      default: DEFAULT_RECENT_LIMIT,
      description: "Number of plays to return (1–200, default 50).",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_RECENT_LIMIT))),
  ...CalendarRangeFields,
}).check(exclusiveRange);

const GetScrobbleMonthsInputSchema = Schema.Struct({
  username: ListenerUsername,
  timeZone: Schema.optional(TimeZoneSchema),
});

const GetPublicFeedInputSchema = Schema.Struct({
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});

const StatsRangeFields = {
  ...CalendarRangeFields,
  since: Schema.optional(StatsInputSchemas.unixSeconds),
  until: Schema.optional(StatsInputSchemas.unixSeconds),
};

const validToolChartRange = Schema.makeFilter<ChartRange & { range?: string }>(
  ({ period, range, since, until, timeZone }) => {
    if (range !== undefined && period !== undefined) return "Use range or period, not both";

    if (
      (range !== undefined || period !== undefined) &&
      (since !== undefined || until !== undefined)
    ) {
      return "Use a named range or explicit since/until, not both";
    }

    if (timeZone !== undefined && range === undefined && period !== "today") {
      return "timeZone requires a calendar range or period=today";
    }

    return true;
  },
);

const GetSummaryInputSchema = Schema.Struct({
  username: ListenerUsername,
  ...StatsRangeFields,
  period: chartPeriodFields.period,
}).check(validToolChartRange);

const GetTopInputSchema = Schema.Struct({
  q: Schema.optionalKey(StatsInputSchemas.nameQuery),
  username: ListenerUsername,
  kind: TopKindSchema,
  limit: Schema.optional(StatsInputSchemas.topLimit),
  ...StatsRangeFields,
  period: chartPeriodFields.period,
}).check(validToolChartRange);

const GetTimelineInputSchema = Schema.Struct({
  username: ListenerUsername,
  bucket: TimelineBucketSchema,
  ...StatsRangeFields,
}).check(exclusiveRange);

const GetSampleInputSchema = Schema.Struct({
  username: ListenerUsername,
  size: Schema.optional(StatsInputSchemas.sampleSize),
  seed: Schema.optional(StatsInputSchemas.sampleSeed),
  ...StatsRangeFields,
}).check(exclusiveRange);

const RANGE_HINT =
  "Optional since/until are Unix seconds bounding the scrobbles considered (until is exclusive).";

const CHART_HINT = `Use a named period for standard charts, or request an exact range. ${RANGE_HINT}`;

function toToolInputSchema(schema: Schema.Top): Tool["inputSchema"] {
  const doc = Schema.toJsonSchemaDocument(schema);
  const root = doc.schema;
  const inputSchema: Tool["inputSchema"] = { type: "object" };

  if (Predicate.isObject(root)) {
    Object.assign(inputSchema, root, { type: "object" });
  }

  return inputSchema;
}

const MCP_TOOLS: ReadonlyArray<Tool> = [
  {
    name: "get_me",
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetMeInputSchema),
  },
  {
    name: "get_user",
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetUserInputSchema),
  },
  {
    name: "get_recent_scrobbles",
    description:
      "List a profile's recorded plays, newest first. The upper time bound is exclusive and uses Unix seconds.",
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetRecentScrobblesInputSchema),
  },
  {
    name: "get_scrobble_months",
    description:
      "Count a profile's plays by calendar month, newest month first. Months with no plays are omitted. timeZone is an IANA zone such as Europe/Athens and defaults to UTC.",
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetScrobbleMonthsInputSchema),
  },
  {
    name: "get_public_feed",
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetPublicFeedInputSchema),
  },
  {
    name: "get_summary",
    description: `Quick taste profile and library envelope: total scrobbles, first and last play, distinct artists, albums and tracks, and the top five of each. ${CHART_HINT}`,
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetSummaryInputSchema),
  },
  {
    name: "get_top",
    description: `Ranked artists, albums, or tracks with play count, share of all scrobbles, and first/last seen in the range. Use q to find entities whose name contains the given text before limiting the results. distinct counts matching entities. An artist is the lead credited artist. limit defaults to 10. ${CHART_HINT}`,
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetTopInputSchema),
  },
  {
    name: "get_timeline",
    description: `Play counts per day, week (starting Monday), month, or year in a time zone (default UTC), from the first to the last scrobble, with the longest runs of empty buckets as gaps. At most 400 buckets per call. ${RANGE_HINT}`,
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetTimelineInputSchema),
  },
  {
    name: "get_sample",
    description: `Stratified historical sample: splits the history into size (default 20) equal time slices and returns one play from each, so every era is represented. The same seed returns the same sample. ${RANGE_HINT}`,
    annotations: TOOL_ANNOTATIONS,
    inputSchema: toToolInputSchema(GetSampleInputSchema),
  },
];

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function toolData<T>(data: T): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

const decodeGetMeInput = Schema.decodeUnknownEffect(GetMeInputSchema);
const decodeGetUserInput = Schema.decodeUnknownEffect(GetUserInputSchema);

const decodeGetRecentScrobblesInput = Schema.decodeUnknownEffect(GetRecentScrobblesInputSchema, {
  onExcessProperty: "error",
});

const decodeGetScrobbleMonthsInput = Schema.decodeUnknownEffect(GetScrobbleMonthsInputSchema);
const decodeGetPublicFeedInput = Schema.decodeUnknownEffect(GetPublicFeedInputSchema);
const decodeGetSummaryInput = Schema.decodeUnknownEffect(GetSummaryInputSchema);
const decodeGetTopInput = Schema.decodeUnknownEffect(GetTopInputSchema);
const decodeGetTimelineInput = Schema.decodeUnknownEffect(GetTimelineInputSchema);
const decodeGetSampleInput = Schema.decodeUnknownEffect(GetSampleInputSchema);

export interface McpServiceApi {
  readonly listTools: () => ReadonlyArray<Tool>;
  readonly callTool: (
    userId: string,
    params: CallToolRequest["params"],
  ) => Effect.Effect<CallToolResult>;
}

export class McpService extends Context.Service<McpService, McpServiceApi>()(
  "@my.fm/api/mcp/McpService",
) {
  static readonly layer: Layer.Layer<McpService, never, Users | Scrobbles | Stats | RateLimiter> =
    Layer.effect(
      McpService,
      Effect.gen(function* () {
        const users = yield* Users;
        const scrobbles = yield* Scrobbles;
        const stats = yield* Stats;
        const rateLimiter = yield* RateLimiter;

        const withPolicy = (
          policy: RateLimitBindingName,
          userId: string,
          run: () => Effect.Effect<CallToolResult>,
        ): Effect.Effect<CallToolResult> =>
          Effect.gen(function* () {
            const allowed = yield* rateLimiter.check(policy, userId).pipe(
              Effect.as(true),
              Effect.catchTag("RateLimitExceededError", () => Effect.succeed(false)),
              Effect.orDie,
            );

            if (!allowed) {
              return toolError("Too many requests");
            }

            return yield* run();
          });

        const withRateLimit = (userId: string, run: () => Effect.Effect<CallToolResult>) =>
          withPolicy("PUBLIC_READ_RATE_LIMIT", userId, run);

        const profileErrors = {
          UserNotFoundError: () => Effect.succeed(toolError("User not found")),
          ProfilePrivateError: () => Effect.succeed(toolError("Profile is private")),
          D1QuotaExceededError: (err: { readonly message: string }) =>
            Effect.succeed(toolError(err.message)),
          D1QueryError: (err: { readonly description: { readonly message: string } }) =>
            Effect.succeed(toolError(err.description.message)),
        };

        const callTool = Effect.fn("McpService.callTool")(function* (
          userId: string,
          params: CallToolRequest["params"],
        ): Effect.fn.Return<CallToolResult> {
          const { name } = params;
          const rawArgs = params.arguments ?? {};

          switch (name) {
            case "get_me": {
              const decoded = yield* decodeGetMeInput(rawArgs).pipe(Effect.result);

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              return yield* withRateLimit(userId, () =>
                users.getMeForMcp(userId).pipe(
                  Effect.map(toolData),
                  Effect.catchTags({
                    UserNotFoundError: () => Effect.succeed(toolError("User not found")),
                    D1QuotaExceededError: (err) => Effect.succeed(toolError(err.message)),
                    D1QueryError: (err) => Effect.succeed(toolError(err.description.message)),
                  }),
                ),
              );
            }

            case "get_user": {
              const decoded = yield* decodeGetUserInput(rawArgs).pipe(Effect.result);

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const { username, id } = decoded.success;

              return yield* withRateLimit(userId, () => {
                const lookup =
                  username !== undefined
                    ? users.viewProfileByUsername(username, userId)
                    : id !== undefined
                      ? users.viewProfileById(id, userId)
                      : undefined;

                if (lookup === undefined) {
                  return Effect.succeed(toolError("Provide either username or id"));
                }

                return lookup.pipe(
                  Effect.map(({ avatarUrl: _, ...user }) => toolData(user)),
                  Effect.catchTags({
                    UserNotFoundError: () => Effect.succeed(toolError("User not found")),
                    ProfilePrivateError: () => Effect.succeed(toolError("Profile is private")),
                    D1QuotaExceededError: (err) => Effect.succeed(toolError(err.message)),
                    D1QueryError: (err) => Effect.succeed(toolError(err.description.message)),
                  }),
                );
              });
            }

            case "get_recent_scrobbles": {
              const decoded = yield* decodeGetRecentScrobblesInput(rawArgs).pipe(
                Effect.flatMap(resolveToolRange),
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                scrobbles
                  .getRecentPage(
                    {
                      ...input,
                      includeAlbumReleaseDate: input.include?.includes("albumReleaseDate"),
                      includeAlbumArtists: input.include?.includes("albumArtists") ?? false,
                    },
                    userId,
                  )
                  .pipe(
                    Effect.map(({ items, nextCursor }) =>
                      toolData({
                        items: items.map((item) => presentRecentPlay(item, input.include)),
                        nextCursor: calendarCursor(input.calendar, nextCursor),
                      }),
                    ),
                    Effect.catchTags({
                      ...profileErrors,
                      InvalidCursorError: () => Effect.succeed(toolError("Invalid cursor")),
                    }),
                  ),
              );
            }

            case "get_scrobble_months": {
              const decoded = yield* decodeGetScrobbleMonthsInput(rawArgs).pipe(Effect.result);

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                scrobbles
                  .getMonths(
                    {
                      username: input.username,
                      timeZone: input.timeZone ?? "UTC",
                    },
                    userId,
                  )
                  .pipe(
                    Effect.map(toolData),
                    Effect.catchTags({
                      UserNotFoundError: () => Effect.succeed(toolError("User not found")),
                      ProfilePrivateError: () => Effect.succeed(toolError("Profile is private")),
                      D1QuotaExceededError: (err) => Effect.succeed(toolError(err.message)),
                      D1QueryError: (err) => Effect.succeed(toolError(err.description.message)),
                    }),
                  ),
              );
            }

            case "get_public_feed": {
              const decoded = yield* decodeGetPublicFeedInput(rawArgs).pipe(Effect.result);

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                scrobbles
                  .getPublicFeed({
                    cursor: input.cursor,
                    limit: input.limit ?? 20,
                  })
                  .pipe(
                    Effect.map((page) =>
                      toolData({
                        ...page,
                        items: page.items.map((item) => {
                          const { avatarUrl: _, ...user } = item.user;

                          return { ...item, user };
                        }),
                      }),
                    ),
                    Effect.catchTags({
                      InvalidCursorError: () => Effect.succeed(toolError("Invalid cursor")),
                      D1QuotaExceededError: (err) => Effect.succeed(toolError(err.message)),
                      D1QueryError: (err) => Effect.succeed(toolError(err.description.message)),
                    }),
                  ),
              );
            }

            case "get_summary": {
              const decoded = yield* decodeGetSummaryInput(rawArgs).pipe(
                Effect.flatMap(resolveToolRange),
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              return yield* withRateLimit(userId, () =>
                stats
                  .getSummary(decoded.success, userId)
                  .pipe(Effect.map(toolData), Effect.catchTags(profileErrors)),
              );
            }

            case "get_top": {
              const decoded = yield* decodeGetTopInput(rawArgs).pipe(
                Effect.flatMap(resolveToolRange),
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                stats
                  .getTop({ ...input, limit: input.limit ?? DEFAULT_TOP_LIMIT }, userId)
                  .pipe(Effect.map(toolData), Effect.catchTags(profileErrors)),
              );
            }

            case "get_timeline": {
              const decoded = yield* decodeGetTimelineInput(rawArgs).pipe(
                Effect.flatMap(resolveToolRange),
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                stats.getTimeline({ ...input, timeZone: input.timeZone ?? "UTC" }, userId).pipe(
                  Effect.map(toolData),
                  Effect.catchTags({
                    ...profileErrors,
                    TimelineTooLongError: (err) => Effect.succeed(toolError(err.message)),
                  }),
                ),
              );
            }

            case "get_sample": {
              const decoded = yield* decodeGetSampleInput(rawArgs).pipe(
                Effect.flatMap(resolveToolRange),
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return toolError(String(decoded.failure));
              }

              const input = decoded.success;

              return yield* withRateLimit(userId, () =>
                stats
                  .getSample(
                    { ...input, size: input.size ?? DEFAULT_SAMPLE_SIZE, seed: input.seed ?? 0 },
                    userId,
                  )
                  .pipe(Effect.map(toolData), Effect.catchTags(profileErrors)),
              );
            }

            default:
              return toolError(`Unknown tool: ${name}`);
          }
        });

        return McpService.of({
          listTools: () => MCP_TOOLS,
          callTool,
        });
      }),
    );
}
