# spotify-traffic

A local TUI that replays one day of the ingestion cron in one-minute steps and
shows every call it would make to the Spotify Web API.

```
 spotify scheduler traffic                                                    20 at 9-to-5
 1,126 calls/day   1 peak/min   19.2m avg update lag   84m worst   no 429s
 one cell = one minute, one row = one hour   cursor 18:00          users        listening      req/day
00  │░         ░         ░         ░         ░         ░        > amelia              █████      65
01  │░         ░         ░         ░         ░         ░          ben                 █████      62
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
`scheduleUrgency`, `computeQuotaBlock` and the pacing helpers from
`api/src/ingestion/schedule.ts`.

- One cron tick per minute can make at most one Spotify call.
- The due account with the largest overdue ratio wins. A user is polled every
  30 minutes, or every 5 minutes while they played in the last 15 minutes, so
  active listeners rise through the queue faster.
- Each poll is one `GET /me/player/recently-played`.
- A `429` ends the run and blocks every account until `Retry-After` has
  passed. It also raises the adaptive penalty, which stretches user cadences
  and leaves more idle cron minutes between attempts.

The simulation starts with an empty database, so the opening minutes are spent
onboarding the backlog one account at a time.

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
| `p` | cycle the quota model: off, then 1 to 4 calls per rolling five minutes |
| `1`–`5` | presets: one evening, three friends, 20 at 9-to-5, 50 spread, 5 always on |
| `q` | quit |

With the mouse, clicking a grid cell moves the cursor to that minute, clicking
a user row selects it, and the wheel moves the cursor.

## Limits

- Content is assumed dense enough that a listening minute always has a play.
- Token refreshes (`accounts.spotify.com`) are not counted as Web API calls.
- The quota model is a rolling five-minute burst cap, since Spotify's real
  limit is not public; the `Retry-After` handling is the worker's.

## Screenshots

```sh
bun run shot   # writes PNGs to /tmp/opencode/spotify-traffic
```

It drives the real view through `createTestApp` and renders the resulting
cell buffer, so the images are what a terminal would show.
