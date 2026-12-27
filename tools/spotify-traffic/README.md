# spotify-traffic

A local TUI that replays one day of the ingestion cron in one-minute steps and
shows every call it would make to the Spotify Web API.

```
 spotify scheduler traffic                                                    20 at 9-to-5
 5,220 calls/day   20 peak/min   6.6 listening avg   no 429s
 one cell = one minute, one row = one hour   cursor 18:00          users        listening      req/day
00  │░         ░         ░         ░         ░         ░        > amelia              █████     262
01  │░         ░         ░         ░         ░         ░          ben                 █████     261
...
09  │▒░░▒▒░▒▒░░▒░▒▒░░▒▒░▒▒░░▒░▒▒░░▒▒░▒▒░░▒░▒▒░░▒▒░▒▒░░▒░▒▒░░        ...
...
18  │█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░█░          ...
```

## Run it

```sh
bun install                      # the repo, for the api modules below
cd tools/spotify-traffic
bun install                      # this tool's own dependencies
bun start
```

The tool is not part of the Bun workspace: it pulls `tui` (Vercel Labs, still
pre-1.0, needs Node.js 24 or newer) without putting it in the root install.

## What it simulates

The rules come from the worker, not from a copy: `src/sim.ts` imports
`shouldFetchUser`, `computeQuotaBlock` and the interval constants from
`api/src/ingestion/schedule.ts`.

- One cron tick per minute, walking every Spotify account in order.
- A user is polled every 10 minutes, or every 3 minutes while they played in
  the last 15 minutes.
- Each poll is one `GET /me/player/recently-played`.
- A `429` ends the tick and blocks every account until `Retry-After` has
  passed, so the accounts after the blocked one get no turn.

The simulation starts with an empty database, so the first tick fetches
everyone at once.

## Reading the grid

- One cell is one minute, one row is one hour, so a day is 24 rows of 60.
- Shade grows with the number of calls in that minute: `░ ▒ ▓ █`.
- A listening user shows as a block in their row; `▄` means partial coverage
  of that column.
- The `req/day` column counts what the scheduler spent on that account.

## Controls

| Key | Action |
| --- | --- |
| `up` / `down` | select a user |
| `left` / `right` | move the cursor 15 minutes (`shift` for an hour) |
| `a` | add a session at the cursor for the selected user |
| `A` | add a user with a form |
| `x` | drop the session under the cursor |
| `d` | delete the selected user |
| `[` / `]` | session length, 15 to 360 minutes |
| `p` | cycle the quota model: off, 1, 2, 3, 5, 10, 20, 50 calls per tick |
| `1`–`5` | presets: one evening, three friends, 20 at 9-to-5, 50 spread, 5 always on |
| `q` | quit |

With the mouse, clicking a grid cell moves the cursor to that minute, clicking
a user row selects it, and the wheel moves the cursor.

## Limits

- Content is assumed dense enough that a listening minute always has a play.
- Token refreshes (`accounts.spotify.com`) are not counted as Web API calls.
- The quota model is a burst cap per tick, since Spotify's real limit is not
  public; the `Retry-After` handling is the worker's.

## Screenshots

```sh
bun run shot   # writes PNGs to /tmp/opencode/spotify-traffic
```

It drives the real view through `createTestApp` and renders the resulting
cell buffer, so the images are what a terminal would show.
