import { createScrobbleId, type PlayRecord } from "../db/queries/scrobbles.ts";
import type { SpotifyPlay } from "../spotify/service.ts";

/** Fallback Spotify quota block when no numeric Retry-After is available (30 min). */
export const SPOTIFY_QUOTA_FALLBACK_SECONDS = 30 * 60;

/** Maximum Spotify quota block duration (24 hours). */
export const SPOTIFY_QUOTA_MAX_SECONDS = 24 * 60 * 60;

/** Active listeners are polled often enough for a listening feed without chasing every track. */
export const ACTIVE_FETCH_INTERVAL_MS = 5 * 60_000;

/** Inactive users are polled on a loose cadence; active listening gets the scarce budget. */
export const INACTIVE_FETCH_INTERVAL_MS = 30 * 60_000;

/** A user stays active for 15 minutes after their latest recent play. */
export const ACTIVE_WINDOW_MS = 15 * 60_000;

/** One cron minute can spend one Spotify call, so accounts can never burst together. */
export const MAX_SPOTIFY_FETCHES_PER_TICK = 1;

/** A failed account leaves the front of the queue for fifteen minutes. */
export const FAILED_FETCH_RETRY_MS = 15 * 60_000;

export const QUOTA_PENALTY_MAX_LEVEL = 4;
export const QUOTA_PENALTY_RECOVERY_MS = 6 * 60 * 60_000;

const LONG_QUOTA_BLOCK_SECONDS = 60;

const clampPenaltyLevel = (level: number): number =>
  Math.max(0, Math.min(QUOTA_PENALTY_MAX_LEVEL, Math.floor(level)));

export interface FetchIntervals {
  readonly activeMs: number;
  readonly inactiveMs: number;
}

/**
 * Inactive checks are the first thing scarce quota should give up. Active
 * polling backs off linearly so a listener still appears promptly under pressure.
 */
export function fetchIntervalsForPenalty(level: number): FetchIntervals {
  const penalty = clampPenaltyLevel(level);

  return {
    activeMs: ACTIVE_FETCH_INTERVAL_MS * (penalty + 1),
    inactiveMs: INACTIVE_FETCH_INTERVAL_MS * 2 ** penalty,
  };
}

/** Reduce one stored penalty level every recovery window without a 429. */
export function decayedQuotaPenalty(level: number, updatedAt: Date | null, now: Date): number {
  const penalty = clampPenaltyLevel(level);

  if (!updatedAt) {
    return penalty;
  }

  const steps = Math.floor((now.getTime() - updatedAt.getTime()) / QUOTA_PENALTY_RECOVERY_MS);

  return Math.max(0, penalty - Math.max(0, steps));
}

/** Long Retry-After blocks mean exhausted quota, not a momentary burst. */
export function quotaPenaltyAfter429(level: number, retryAfterSeconds: number | null): number {
  const seconds = retryAfterSeconds ?? SPOTIFY_QUOTA_FALLBACK_SECONDS;
  const increment = seconds >= LONG_QUOTA_BLOCK_SECONDS ? 2 : 1;

  return clampPenaltyLevel(clampPenaltyLevel(level) + increment);
}

/**
 * Penalty level one leaves one idle cron minute between attempts; each further
 * level leaves one more. Level zero needs no extra spacing because the cron
 * itself is the one-minute pacemaker.
 */
const cronMinute = (time: Date): number => Math.floor(time.getTime() / 60_000);

export function isSpotifyAttemptDue(
  lastAttemptAt: Date | null,
  now: Date,
  penaltyLevel: number,
): boolean {
  const penalty = clampPenaltyLevel(penaltyLevel);

  if (!lastAttemptAt || penalty === 0) {
    return true;
  }

  return cronMinute(now) - cronMinute(lastAttemptAt) >= penalty + 1;
}

export interface UserScheduleState {
  readonly lastFetchedAt: Date | null;
  readonly lastActiveAt: Date | null;
  readonly lastRecentTracksFetchTime?: Date | null;
  readonly lastFetchFailedAt?: Date | null;
}

export function isUserActive(lastActiveAt: Date | null, now: Date): boolean {
  if (!lastActiveAt) {
    return false;
  }

  return now.getTime() - lastActiveAt.getTime() < ACTIVE_WINDOW_MS;
}

/**
 * Ratios above one are due; larger values are more overdue. A never-fetched
 * account has infinite urgency so a new user wins the next available slot.
 */
export function scheduleUrgency(user: UserScheduleState, now: Date, penaltyLevel = 0): number {
  const failedAt = user.lastFetchFailedAt;

  if (failedAt && (!user.lastFetchedAt || failedAt.getTime() >= user.lastFetchedAt.getTime())) {
    const retryMs = FAILED_FETCH_RETRY_MS * (clampPenaltyLevel(penaltyLevel) + 1);
    const failureRatio = (now.getTime() - failedAt.getTime()) / retryMs;

    if (failureRatio < 1) {
      return failureRatio;
    }
  }

  if (!user.lastFetchedAt || user.lastRecentTracksFetchTime === null) {
    return Number.POSITIVE_INFINITY;
  }

  const intervals = fetchIntervalsForPenalty(penaltyLevel);

  const intervalMs = isUserActive(user.lastActiveAt, now)
    ? intervals.activeMs
    : intervals.inactiveMs;

  return (now.getTime() - user.lastFetchedAt.getTime()) / intervalMs;
}

/**
 * Decide whether an account's history interval has elapsed.
 *
 * Returns `true` immediately when the user has never been fetched or when
 * their cursor was reset to `null`.
 */
export function shouldFetchUser(user: UserScheduleState, now: Date, penaltyLevel = 0): boolean {
  return scheduleUrgency(user, now, penaltyLevel) >= 1;
}

export function computeQuotaBlock(retryAfterSeconds: number | null, now: Date): Date {
  const seconds = Math.min(
    Math.max(retryAfterSeconds ?? SPOTIFY_QUOTA_FALLBACK_SECONDS, 1),
    SPOTIFY_QUOTA_MAX_SECONDS,
  );

  return new Date(now.getTime() + seconds * 1000);
}

export async function toPlayRecord(userId: string, play: SpotifyPlay): Promise<PlayRecord> {
  const scrobbleDate = new Date(play.played_at);
  const id = await createScrobbleId(userId, scrobbleDate);
  const albumImageUrl = play.track.album.images[0]?.url;

  return {
    id,
    userId,
    scrobbleDate,
    artistName: play.track.artists.map((artist) => artist.name).join(", "),
    albumName: play.track.album.name,
    trackName: play.track.name,
    coverArtUrl: albumImageUrl ?? null,
    track: {
      name: play.track.name,
      spotifyUri: play.track.uri,
      releaseDate: play.track.album.release_date,
      imageUrl: albumImageUrl ?? "",
      trackNumber: play.track.track_number,
      explicit: play.track.explicit,
      duration: play.track.duration_ms,
      artists: play.track.artists.map((artist) => ({
        name: artist.name,
        spotifyUri: artist.uri,
      })),
    },
    album: {
      name: play.track.album.name,
      spotifyUri: play.track.album.uri,
      releaseDate: play.track.album.release_date,
      totalTracks: play.track.album.total_tracks,
      albumType: play.track.album.album_type,
      imageUrl: albumImageUrl ?? "",
      artists: play.track.album.artists.map((artist) => ({
        name: artist.name,
        spotifyUri: artist.uri,
      })),
    },
  };
}
