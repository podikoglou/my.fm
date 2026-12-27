import { env } from "cloudflare:workers";
import { afterEach, describe, expect, test, vi } from "vitest";

import worker from "../src/worker.ts";
import { insertRows, updateRows } from "./d1.ts";
import { baseUrl } from "./session.ts";

const userId = "V1StGXR8_Z5jdHi6B-myT";
const seconds = (iso: string) => Date.parse(iso) / 1000;

let clients = 0;

/** Each call comes from its own address so the stats budget only bites where a test spends it. */
function get(path: string, ip = `198.51.100.${(clients += 1)}`) {
  return worker.fetch(
    new Request(`${baseUrl}/api/stats/${path}`, { headers: { "cf-connecting-ip": ip } }),
    env,
  );
}

async function seed() {
  await insertRows(env.DB, "users", {
    id: userId,
    username: "alex",
    name: "Alex",
    email: "alex@example.com",
    updatedAt: new Date(),
    onboarded: true,
  });

  await insertRows(env.DB, "artists", [
    { spotifyUri: "spotify:artist:1", name: "First Artist" },
    { spotifyUri: "spotify:artist:2", name: "Second Artist" },
  ]);

  await insertRows(
    env.DB,
    "albums",
    [1, 2].map((index) => ({
      spotifyUri: `spotify:album:${index}`,
      name: `Album ${index}`,
      releaseDate: "2026",
      totalTracks: 1,
      albumType: "album",
      imageUrl: "https://example.com/album.jpg",
    })),
  );

  await insertRows(
    env.DB,
    "tracks",
    [1, 2].map((index) => ({
      spotifyUri: `spotify:track:${index}`,
      name: `Track ${index}`,
      trackNumber: 1,
      releaseDate: "2026",
      imageUrl: "https://example.com/track.jpg",
      duration: 180_000,
    })),
  );

  // Track 2 features First Artist, but only its lead artist is credited a play.
  await insertRows(env.DB, "track_artists", [
    { trackSpotifyUri: "spotify:track:1", artistSpotifyUri: "spotify:artist:1", position: 0 },
    { trackSpotifyUri: "spotify:track:2", artistSpotifyUri: "spotify:artist:2", position: 0 },
    { trackSpotifyUri: "spotify:track:2", artistSpotifyUri: "spotify:artist:1", position: 1 },
  ]);

  await insertRows(
    env.DB,
    "album_artists",
    [1, 2].map((index) => ({
      albumSpotifyUri: `spotify:album:${index}`,
      artistSpotifyUri: `spotify:artist:${index}`,
      position: 0,
    })),
  );

  const play = (id: string, track: 1 | 2, date: string) => ({
    id,
    userId,
    trackSpotifyUri: `spotify:track:${track}`,
    albumSpotifyUri: `spotify:album:${track}`,
    scrobbleDate: new Date(date),
  });

  await insertRows(env.DB, "scrobbles", [
    play("jan-1", 1, "2026-01-05T10:00:00Z"),
    play("jan-2", 1, "2026-01-06T10:00:00Z"),
    play("jan-3", 1, "2026-01-07T10:00:00Z"),
    play("apr-1", 2, "2026-04-02T10:00:00Z"),
    play("apr-2", 2, "2026-04-03T10:00:00Z"),
    {
      id: "apr-loose",
      userId,
      trackName: "Loose Song",
      artistName: "Loose Artist",
      albumName: "Loose Album",
      scrobbleDate: new Date("2026-04-04T10:00:00Z"),
    },
  ]);
}

describe("profile stats", () => {
  afterEach(() => vi.useRealTimers());

  test("shares a period across chart kinds and limits until it expires", async () => {
    await seed();
    vi.setSystemTime(new Date("2026-04-04T12:00:00Z"));
    const summary = () => get("getSummary?username=alex&period=week");
    const top = await get("getTop?username=alex&period=week&kind=artists&limit=1");
    expect(await top.json()).toMatchObject({
      totalScrobbles: 3,
      items: [{ name: "Second Artist" }],
    });

    await insertRows(env.DB, "scrobbles", {
      id: "backfill",
      userId,
      trackName: "Another song",
      scrobbleDate: new Date("2026-04-01"),
    });
    expect(await (await summary()).json()).toMatchObject({
      totalScrobbles: 3,
      topTracks: [{ name: "Track 2" }, { name: "Loose Song" }],
    });
    const exact = await get(`getSummary?username=alex&since=${seconds("2026-04-01")}`);
    expect(await exact.json()).toMatchObject({ totalScrobbles: 4 });

    vi.setSystemTime(new Date("2026-04-04T12:15:00Z"));
    expect(await (await summary()).json()).toMatchObject({ totalScrobbles: 4 });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM chart_snapshots").first("n")).toBe(1);
  });

  test("today separates zones and refreshes at local midnight before its TTL", async () => {
    await seed();
    await insertRows(env.DB, "scrobbles", {
      id: "local-day",
      userId,
      trackName: "Late song",
      scrobbleDate: new Date("2026-04-03T22:00:00Z"),
    });
    vi.setSystemTime(new Date("2026-04-04T20:59:00Z"));
    const today = "getSummary?username=alex&period=today";
    expect(await (await get(today)).json()).toMatchObject({ totalScrobbles: 1 });
    expect(await (await get(`${today}&timeZone=Europe/Athens`)).json()).toMatchObject({
      totalScrobbles: 2,
    });
    vi.setSystemTime(new Date("2026-04-04T21:00:00Z"));
    expect(await (await get(`${today}&timeZone=Europe/Athens`)).json()).toMatchObject({
      totalScrobbles: 0,
    });
  });

  test("ranks lead artists with share and first and last play", async () => {
    await seed();

    const response = await get("getTop?username=alex&kind=artists");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      kind: "artists",
      totalScrobbles: 6,
      distinct: 3,
      items: [
        {
          name: "First Artist",
          artist: null,
          spotifyUri: "spotify:artist:1",
          plays: 3,
          share: 0.5,
          firstPlayedAt: "2026-01-05T10:00:00.000Z",
          lastPlayedAt: "2026-01-07T10:00:00.000Z",
        },
        {
          name: "Second Artist",
          artist: null,
          spotifyUri: "spotify:artist:2",
          plays: 2,
          share: 0.3333,
          firstPlayedAt: "2026-04-02T10:00:00.000Z",
          lastPlayedAt: "2026-04-03T10:00:00.000Z",
        },
        {
          name: "Loose Artist",
          artist: null,
          spotifyUri: null,
          plays: 1,
          share: 0.1667,
          firstPlayedAt: "2026-04-04T10:00:00.000Z",
          lastPlayedAt: "2026-04-04T10:00:00.000Z",
        },
      ],
    });
  });

  test("limits rankings to plays inside since and until", async () => {
    await seed();

    const since = seconds("2026-04-01T00:00:00Z");
    const until = seconds("2026-04-04T00:00:00Z");
    const response = await get(`getTop?username=alex&kind=albums&since=${since}&until=${until}`);

    expect(await response.json()).toMatchObject({
      totalScrobbles: 2,
      distinct: 1,
      items: [{ name: "Album 2", artist: "Second Artist", plays: 2, share: 1 }],
    });
  });

  test("finds a lower-ranked imported track by name and preserves its share of all plays", async () => {
    await seed();

    const response = await get("getTop?username=alex&kind=tracks&q=loOSE&limit=1");
    expect(await response.json()).toMatchObject({
      totalScrobbles: 6,
      distinct: 1,
      items: [
        { name: "Loose Song", plays: 1, share: 0.1667, lastPlayedAt: "2026-04-04T10:00:00.000Z" },
      ],
    });
  });

  test("finds a track below the cached top 50 within the requested week", async () => {
    await seed();
    vi.setSystemTime(new Date("2026-04-04T12:00:00Z"));
    await insertRows(
      env.DB,
      "scrobbles",
      Array.from({ length: 50 }, (_, i) => ({
        id: `recent-${i}`,
        userId,
        trackName: `Recent track ${i}`,
        scrobbleDate: new Date(Date.parse("2026-04-04T11:00:00Z") + i * 1000),
      })),
    );
    const week = "getTop?username=alex&kind=tracks&period=week";
    const unfiltered = await get(week);
    expect(await unfiltered.json()).toMatchObject({ distinct: 52 });

    const filtered = await get(`${week}&q=Loose`);
    expect(await filtered.json()).toMatchObject({
      totalScrobbles: 53,
      distinct: 1,
      items: [{ name: "Loose Song", plays: 1 }],
    });
  });

  test("returns live stats when the snapshot table is unavailable", async () => {
    await seed();
    await env.DB.exec("DROP TABLE chart_snapshots");

    const response = await get("getSummary?username=alex");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ totalScrobbles: 6 });
  });

  test("counts plays in the range when none of them has an album", async () => {
    await seed();

    await insertRows(env.DB, "scrobbles", {
      id: "bare",
      userId,
      trackName: "Bare Song",
      scrobbleDate: new Date("2026-05-01T00:00:00Z"),
    });

    const since = seconds("2026-05-01T00:00:00Z");
    const response = await get(`getTop?username=alex&kind=albums&since=${since}`);

    expect(await response.json()).toEqual({
      kind: "albums",
      totalScrobbles: 1,
      distinct: 0,
      items: [],
    });
  });

  test("summarises the library envelope and taste", async () => {
    await seed();

    const response = await get("getSummary?username=alex");

    expect(await response.json()).toMatchObject({
      totalScrobbles: 6,
      firstScrobbleAt: "2026-01-05T10:00:00.000Z",
      lastScrobbleAt: "2026-04-04T10:00:00.000Z",
      distinct: { artists: 3, albums: 3, tracks: 3 },
      topArtists: [{ name: "First Artist" }, { name: "Second Artist" }, { name: "Loose Artist" }],
      topAlbums: [{ name: "Album 1" }, { name: "Album 2" }, { name: "Loose Album" }],
      topTracks: [
        { name: "Track 1", artist: "First Artist", plays: 3 },
        { name: "Track 2", artist: "Second Artist", plays: 2 },
        { name: "Loose Song", artist: "Loose Artist", plays: 1 },
      ],
    });
  });

  test("buckets plays by local month and reports empty runs as gaps", async () => {
    await seed();

    const response = await get("getTimeline?username=alex&bucket=month&timeZone=Europe/Athens");

    expect(await response.json()).toEqual({
      bucket: "month",
      timeZone: "Europe/Athens",
      totalScrobbles: 6,
      activeBuckets: 2,
      buckets: [
        { label: "2026-01", count: 3 },
        { label: "2026-02", count: 0 },
        { label: "2026-03", count: 0 },
        { label: "2026-04", count: 3 },
      ],
      gaps: [{ from: "2026-02", to: "2026-03", buckets: 2 }],
    });
  });

  test("starts weeks on Monday in the requested time zone", async () => {
    await seed();

    // 2026-01-05 is a Monday; 10:00 UTC on Sunday the 4th would still be Sunday.
    const until = seconds("2026-01-08T00:00:00Z");
    const response = await get(`getTimeline?username=alex&bucket=week&until=${until}`);

    expect(await response.json()).toMatchObject({
      buckets: [{ label: "2026-01-05", count: 3 }],
      gaps: [],
    });
  });

  test("rejects a timeline with more buckets than one call allows", async () => {
    await seed();

    await insertRows(env.DB, "scrobbles", {
      id: "old",
      userId,
      trackName: "Old Song",
      scrobbleDate: new Date("2024-01-01T00:00:00Z"),
    });

    expect((await get("getTimeline?username=alex&bucket=day")).status).toBe(400);
    expect((await get("getTimeline?username=alex&bucket=week")).status).toBe(200);
  });

  test("samples one play per time slice, repeatably for a seed", async () => {
    await seed();

    const first: unknown[] = await (await get("getSample?username=alex&size=50&seed=7")).json();
    const again: unknown[] = await (await get("getSample?username=alex&size=50&seed=7")).json();

    // Slices are about two days wide, so plays a day apart can share one, and
    // the first slice holds only January plays of Track 1.
    expect(first).toEqual(again);
    expect(first.length).toBeGreaterThan(1);
    expect(first[0]).toMatchObject({
      track: "Track 1",
      artist: "First Artist",
      album: "Album 1",
      spotifyUri: "spotify:track:1",
    });

    const one = await (await get("getSample?username=alex&size=1")).json();
    expect(one).toHaveLength(1);
  });

  test("rejects unbounded inputs and hides private profiles", async () => {
    await seed();

    for (const path of [
      "getTop?username=alex&kind=artists&limit=51",
      "getTop?username=alex&kind=genres",
      "getTimeline?username=alex&bucket=hour",
      "getSample?username=alex&size=0",
      "getSummary?username=alex&since=-1",
      "getSummary?username=alex&period=month&since=0",
      "getTop?username=alex&kind=artists&period=lastMonth",
      "getTop?username=alex&kind=tracks&period=week&timeZone=UTC",
    ]) {
      expect((await get(path)).status).toBe(400);
    }

    expect((await get("getSummary?username=alex")).status).toBe(200);
    await updateRows(env.DB, "users", { isPrivate: true }, { id: userId });

    expect((await get("getSummary?username=alex")).status).toBe(403);
    expect((await get("getSummary?username=missing")).status).toBe(404);
  });
});
