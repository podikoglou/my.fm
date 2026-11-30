import { createScrobbleId, type PlayRecord } from "../db/queries/scrobbles.ts";
import type { SpotifyPlay } from "../spotify/service.ts";

/** Fallback Spotify quota block when no numeric Retry-After is available (30 min). */
export const SPOTIFY_QUOTA_FALLBACK_SECONDS = 30 * 60;

/** Maximum Spotify quota block duration (24 hours). */
export const SPOTIFY_QUOTA_MAX_SECONDS = 24 * 60 * 60;

/** A full Spotify history page holds 50 plays, so an hourly active read leaves room for normal listening. */
export const ACTIVE_FETCH_INTERVAL_MS = 60 * 60_000;

/** Quiet accounts need fewer reads from the developer-account-wide Spotify quota. */
export const INACTIVE_FETCH_INTERVAL_MS = 2 * 60 * 60_000;

/** Activity survives the next hourly check, even though no plays arrive between checks. */
export const ACTIVE_WINDOW_MS = 90 * 60_000;

export interface UserScheduleState {
  readonly lastFetchedAt: Date | null;
  readonly lastFailedFetchAt?: Date | null;
  readonly lastActiveAt: Date | null;
  readonly lastRecentTracksFetchTime?: Date | null;
}

export function isUserActive(lastActiveAt: Date | null, now: Date): boolean {
  if (!lastActiveAt) {
    return false;
  }

  return now.getTime() - lastActiveAt.getTime() < ACTIVE_WINDOW_MS;
}

/**
 * Decide whether an account's history interval has elapsed.
 *
 * A reset cursor gets an immediate read, except while a failed preview read
 * is cooling down. The Spotify cursor is never used to track failed attempts.
 */
export function shouldFetchUser(user: UserScheduleState, now: Date, minIntervalMs = 0): boolean {
  if (
    minIntervalMs > 0 &&
    user.lastFailedFetchAt &&
    now.getTime() - user.lastFailedFetchAt.getTime() < minIntervalMs
  ) {
    return false;
  }

  if (!user.lastFetchedAt || user.lastRecentTracksFetchTime === null) {
    return true;
  }

  const intervalMs = isUserActive(user.lastActiveAt, now)
    ? ACTIVE_FETCH_INTERVAL_MS
    : INACTIVE_FETCH_INTERVAL_MS;

  return now.getTime() - user.lastFetchedAt.getTime() >= Math.max(intervalMs, minIntervalMs);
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
