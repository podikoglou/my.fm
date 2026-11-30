import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { OptionalSessionMiddleware, PublicReadRateLimitMiddleware } from "./auth.ts";
import {
  ProfilePrivateApiError,
  ServiceUnavailableApiError,
  UserNotFoundApiError,
} from "./errors.ts";
import { TimeZoneSchema } from "./scrobble.ts";

/**
 * Profile statistics. Each aggregate reads a profile's history in one call,
 * so these bounds keep a request cheap whichever surface (HTTP or MCP) serves
 * it.
 */

export const MAX_TIMELINE_BUCKETS = 400;
export const DEFAULT_TOP_LIMIT = 10;
export const MAX_TOP_LIMIT = 50;
export const DEFAULT_SAMPLE_SIZE = 20;

export const TIMELINE_TOO_LONG =
  "The range spans more than 400 buckets; narrow since/until or use a larger bucket";

const integerBetween = (minimum: number, maximum: number) =>
  [Schema.isInt(), Schema.isBetween({ minimum, maximum })] as const;

/** Unix seconds up to the end of year 9999, so every value is a valid `Date`. */
const UNIX_SECONDS = integerBetween(0, 253_402_300_799);
const TOP_LIMIT = integerBetween(1, MAX_TOP_LIMIT);
const SAMPLE_SIZE = integerBetween(1, 50);
const SAMPLE_SEED = integerBetween(0, 0xff_ff_ff_ff);

export const TopKindSchema = Schema.Literals(["artists", "albums", "tracks"]);

const ChartPeriodSchema = Schema.Literals(["today", "week", "month", "sixMonths", "year", "all"]);

export type ChartPeriod = typeof ChartPeriodSchema.Type;

export const chartPeriodFields = {
  period: Schema.optionalKey(
    ChartPeriodSchema.annotate({
      description:
        "Today, the trailing 7, 30, 180 or 365 days, or all time (default without since/until). Do not combine a period with since/until.",
    }),
  ),
  timeZone: Schema.optionalKey(
    TimeZoneSchema.annotate({
      description:
        "IANA time zone for the start of today; defaults to UTC. Only valid for period=today.",
    }),
  ),
};

export type ChartRange = {
  period?: ChartPeriod;
  timeZone?: string;
  since?: number;
  until?: number;
};

export const validChartRange = Schema.makeFilter<ChartRange>(
  ({ period, timeZone, since, until }) => {
    if (period !== undefined && (since !== undefined || until !== undefined)) {
      return "Choose a period or explicit since/until bounds, not both";
    }

    if (timeZone !== undefined && period !== "today") {
      return "timeZone only applies to period=today";
    }

    return true;
  },
);

export const TimelineBucketSchema = Schema.Literals(["day", "week", "month", "year"]);

/** Inputs decoded from JSON, as MCP tool arguments arrive. */
export const StatsInputSchemas = {
  nameQuery: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  unixSeconds: Schema.Finite.check(...UNIX_SECONDS),
  topLimit: Schema.Finite.check(...TOP_LIMIT),
  sampleSize: Schema.Finite.check(...SAMPLE_SIZE),
  sampleSeed: Schema.Finite.check(...SAMPLE_SEED),
};

/** The same inputs decoded from a query string. */
const StatsQuerySchemas = {
  unixSeconds: Schema.FiniteFromString.check(...UNIX_SECONDS),
  topLimit: Schema.FiniteFromString.check(...TOP_LIMIT),
  sampleSize: Schema.FiniteFromString.check(...SAMPLE_SIZE),
  sampleSeed: Schema.FiniteFromString.check(...SAMPLE_SEED),
};

export const TopItemSchema = Schema.Struct({
  name: Schema.String,
  artist: Schema.NullOr(Schema.String),
  spotifyUri: Schema.NullOr(Schema.String),
  plays: Schema.Finite,
  share: Schema.Finite,
  firstPlayedAt: Schema.DateFromString,
  lastPlayedAt: Schema.DateFromString,
});

export const TopEntitiesSchema = Schema.Struct({
  kind: TopKindSchema,
  totalScrobbles: Schema.Finite,
  distinct: Schema.Finite,
  items: Schema.Array(TopItemSchema),
});

export const SummarySchema = Schema.Struct({
  totalScrobbles: Schema.Finite,
  firstScrobbleAt: Schema.NullOr(Schema.DateFromString),
  lastScrobbleAt: Schema.NullOr(Schema.DateFromString),
  distinct: Schema.Struct({
    artists: Schema.Finite,
    albums: Schema.Finite,
    tracks: Schema.Finite,
  }),
  topArtists: Schema.Array(TopItemSchema),
  topAlbums: Schema.Array(TopItemSchema),
  topTracks: Schema.Array(TopItemSchema),
});

export const TimelineSchema = Schema.Struct({
  bucket: TimelineBucketSchema,
  timeZone: Schema.String,
  totalScrobbles: Schema.Finite,
  activeBuckets: Schema.Finite,
  buckets: Schema.Array(Schema.Struct({ label: Schema.String, count: Schema.Finite })),
  gaps: Schema.Array(
    Schema.Struct({ from: Schema.String, to: Schema.String, buckets: Schema.Finite }),
  ),
});

export const SampledPlaySchema = Schema.Struct({
  playedAt: Schema.DateFromString,
  track: Schema.NullOr(Schema.String),
  artist: Schema.NullOr(Schema.String),
  album: Schema.NullOr(Schema.String),
  spotifyUri: Schema.NullOr(Schema.String),
});

export const TimelineTooLongApiError = Schema.Struct({
  error: Schema.Literal(TIMELINE_TOO_LONG),
}).pipe(HttpApiSchema.status(400));

const rangeQuery = {
  username: Schema.String,
  since: Schema.optionalKey(StatsQuerySchemas.unixSeconds),
  until: Schema.optionalKey(StatsQuerySchemas.unixSeconds),
};

const profileErrors = [UserNotFoundApiError, ProfilePrivateApiError, ServiceUnavailableApiError];

export class StatsGroup extends HttpApiGroup.make("stats")
  .add(
    HttpApiEndpoint.get("getSummary", "/getSummary", {
      query: Schema.Struct({ ...rangeQuery, ...chartPeriodFields }).check(validChartRange),
      success: SummarySchema,
      error: profileErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getTop", "/getTop", {
      query: Schema.Struct({
        ...rangeQuery,
        ...chartPeriodFields,
        kind: TopKindSchema,
        q: Schema.optionalKey(StatsInputSchemas.nameQuery),
        limit: Schema.optionalKey(StatsQuerySchemas.topLimit),
      }).check(validChartRange),
      success: TopEntitiesSchema,
      error: profileErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getTimeline", "/getTimeline", {
      query: {
        ...rangeQuery,
        bucket: TimelineBucketSchema,
        timeZone: Schema.optionalKey(TimeZoneSchema),
      },
      success: TimelineSchema,
      error: [...profileErrors, TimelineTooLongApiError],
    }),
  )
  .add(
    HttpApiEndpoint.get("getSample", "/getSample", {
      query: {
        ...rangeQuery,
        size: Schema.optionalKey(StatsQuerySchemas.sampleSize),
        seed: Schema.optionalKey(StatsQuerySchemas.sampleSeed),
      },
      success: Schema.Array(SampledPlaySchema),
      error: profileErrors,
    }),
  )
  .middleware(PublicReadRateLimitMiddleware)
  .middleware(OptionalSessionMiddleware)
  .prefix("/api/stats") {}
