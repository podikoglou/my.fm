const FALLBACK_DOMAIN = "users.my.fm.invalid";

/**
 * Spotify's Personal tier omits `email` from `GET /me` after the February 2026
 * platform update, while Better Auth requires an email to create a user.
 * Linked accounts keep their stored email; new accounts get this stable
 * non-routable address derived from the Spotify id.
 */
export const spotifyFallbackEmail = (spotifyUserId: string) =>
  `spotify-${spotifyUserId}@${FALLBACK_DOMAIN}`;

export const isSpotifyFallbackEmail = (email: string) => email.endsWith(`@${FALLBACK_DOMAIN}`);
