import {
  ACTIVE_FETCH_INTERVAL_MS,
  ACTIVE_WINDOW_MS,
  INACTIVE_FETCH_INTERVAL_MS,
  computeQuotaBlock,
  shouldFetchUser,
} from "../../../api/src/ingestion/schedule.ts";

/**
 * Minute-resolution model of the ingestion cron in `api/src/worker.ts`.
 *
 * The cron runs every minute and `Ingestion.run` walks every Spotify account in
 * DB order, asking `shouldFetchUser` whether that account is due. A due
 * account costs one recently-played request; the first `429` ends the whole
 * run and blocks every later run until `Retry-After` has passed.
 *
 * Reusing the production predicate and quota helpers is deliberate: if the
 * scheduler changes, the simulation changes with it.
 */

export const MINUTES_PER_DAY = 1440;

const MINUTE_MS = 60_000;
const ACTIVE_WINDOW_MINUTES = ACTIVE_WINDOW_MS / MINUTE_MS;
const DAY_START_MS = Date.UTC(2026, 0, 1);

const atMinute = (minute: number): Date => new Date(DAY_START_MS + minute * MINUTE_MS);

/** A stretch of listening. `end` is the minute of the last play, inclusive. */
export interface Session {
  readonly start: number;
  readonly end: number;
}

export interface UserSpec {
  readonly id: string;
  readonly name: string;
  readonly sessions: readonly Session[];
}

export interface QuotaModel {
  readonly enabled: boolean;
  /** Requests allowed in one cron tick before Spotify answers `429`. */
  readonly maxRequestsPerTick: number;
  readonly retryAfterMinutes: number;
}

export interface SimInput {
  readonly users: readonly UserSpec[];
  readonly minutes?: number;
  readonly quota?: QuotaModel;
}

export interface RequestEvent {
  readonly minute: number;
  readonly userId: string;
  readonly whileActive: boolean;
  readonly rejected: boolean;
}

export interface QuotaBlock {
  readonly minute: number;
  readonly until: number;
  readonly retryAfterMinutes: number;
}

export interface UserDayStats {
  readonly id: string;
  readonly name: string;
  readonly requests: number;
  readonly activeRequests: number;
  readonly activeMinutes: number;
  readonly firstRequest: number | null;
}

export interface SimResult {
  /** Requests per minute, indexed by minute of the day. */
  readonly perMinute: readonly number[];
  readonly events: readonly RequestEvent[];
  readonly blocks: readonly QuotaBlock[];
  readonly users: readonly UserDayStats[];
  readonly total: number;
  readonly peak: { readonly minute: number; readonly count: number };
  readonly activeUserMinutes: number;
  readonly blockedMinutes: number;
  readonly perHour: readonly number[];
}

export const NO_QUOTA: QuotaModel = {
  enabled: false,
  maxRequestsPerTick: Number.POSITIVE_INFINITY,
  retryAfterMinutes: 30,
};

interface UserAccumulator extends UserDayStats {
  requests: number;
  activeRequests: number;
  activeMinutes: number;
  firstRequest: number | null;
}

interface FetchState {
  lastFetchedMinute: number | null;
  lastActiveMinute: number | null;
  cursorMinute: number | null;
}

/**
 * The latest play at or before `minute`. Listening is dense enough that a play
 * lands on the minute being examined, so an open session is a play right now.
 */
function lastPlayMinute(sessions: readonly Session[], minute: number): number | null {
  let latest: number | null = null;

  for (const session of sessions) {
    if (minute < session.start) {
      continue;
    }

    const play = Math.min(minute, session.end);

    if (latest === null || play > latest) {
      latest = play;
    }
  }

  return latest;
}

export function isListening(user: UserSpec, minute: number): boolean {
  return user.sessions.some((session) => minute >= session.start && minute <= session.end);
}

export function simulate(input: SimInput): SimResult {
  const minutes = input.minutes ?? MINUTES_PER_DAY;
  const quota = input.quota ?? NO_QUOTA;
  const users = input.users;

  const states: FetchState[] = users.map(() => ({
    lastFetchedMinute: null,
    lastActiveMinute: null,
    cursorMinute: null,
  }));

  const perMinute = new Array<number>(minutes).fill(0);
  const events: RequestEvent[] = [];
  const blocks: QuotaBlock[] = [];

  const perUser: UserAccumulator[] = users.map((user) => ({
    id: user.id,
    name: user.name,
    requests: 0,
    activeRequests: 0,
    activeMinutes: 0,
    firstRequest: null,
  }));

  let blockedUntil = -1;
  let blockedMinutes = 0;
  let activeUserMinutes = 0;

  for (let minute = 0; minute < minutes; minute++) {
    if (minute < blockedUntil) {
      blockedMinutes += 1;
      continue;
    }

    const now = atMinute(minute);

    for (let index = 0; index < users.length; index++) {
      const state = states[index];
      const user = users[index];

      if (!state || !user) {
        continue;
      }

      const due = shouldFetchUser(
        {
          lastFetchedAt: state.lastFetchedMinute === null ? null : atMinute(state.lastFetchedMinute),
          lastActiveAt: state.lastActiveMinute === null ? null : atMinute(state.lastActiveMinute),
          lastRecentTracksFetchTime:
            state.cursorMinute === null ? null : atMinute(state.cursorMinute),
        },
        now,
      );

      if (!due) {
        continue;
      }

      const whileActive =
        state.lastActiveMinute !== null && minute - state.lastActiveMinute < ACTIVE_WINDOW_MINUTES;

      const calls = (perMinute[minute] ?? 0) + 1;

      perMinute[minute] = calls;

      const stats = perUser[index];

      if (stats) {
        stats.requests += 1;
        stats.firstRequest ??= minute;

        if (whileActive) {
          stats.activeRequests += 1;
        }
      }

      const overBudget = quota.enabled && calls > quota.maxRequestsPerTick;

      events.push({ minute, userId: user.id, whileActive, rejected: overBudget });

      if (overBudget) {
        const retryAfterSeconds = quota.retryAfterMinutes * 60;

        const until = Math.ceil(
          (computeQuotaBlock(retryAfterSeconds, now).getTime() - now.getTime()) / MINUTE_MS,
        );

        blocks.push({ minute, until: minute + until, retryAfterMinutes: quota.retryAfterMinutes });
        blockedUntil = minute + until;

        break;
      }

      state.lastFetchedMinute = minute;

      const play = lastPlayMinute(user.sessions, minute);

      if (play !== null && minute - play < ACTIVE_WINDOW_MINUTES) {
        state.lastActiveMinute = minute;

        if (stats) {
          stats.activeMinutes += 1;
        }
      }

      state.cursorMinute =
        play !== null && (state.cursorMinute === null || play > state.cursorMinute)
          ? play
          : (state.cursorMinute ?? minute);
    }

    activeUserMinutes += users.filter((user) => isListening(user, minute)).length;
  }

  const perHour = new Array<number>(Math.ceil(minutes / 60)).fill(0);

  perMinute.forEach((count, minute) => {
    perHour[Math.floor(minute / 60)] = (perHour[Math.floor(minute / 60)] ?? 0) + count;
  });

  let peak = { minute: 0, count: 0 };

  perMinute.forEach((count, minute) => {
    if (count > peak.count) {
      peak = { minute, count };
    }
  });

  const total = perMinute.reduce((sum, count) => sum + count, 0);

  return {
    perMinute,
    perHour,
    events,
    blocks,
    users: perUser,
    total,
    peak,
    activeUserMinutes,
    blockedMinutes,
  };
}

/** Cadence a user is polled at right now, for the legend. */
export const CADENCES = {
  activeMs: ACTIVE_FETCH_INTERVAL_MS,
  inactiveMs: INACTIVE_FETCH_INTERVAL_MS,
  windowMs: ACTIVE_WINDOW_MS,
};
