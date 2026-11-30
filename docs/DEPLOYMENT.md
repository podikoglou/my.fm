# Deployment

Documentation around deployment with alchemy.

## One stack

`alchemy.run.ts` declares every resource. `bun run deploy` updates the current
stage and `bun run destroy` removes it.

## A stage is a full copy

Each stage has its own Worker names, its own D1 database and its own Better Auth
secret. The live and preview stages take their hostnames from the deploy
environment (`WEBSITE_DOMAIN_LIVE`, `WEBSITE_DOMAIN_PREVIEW`), and a stage with
none serves its `workers.dev` URL.

A stage with a hostname serves only that hostname, and Better Auth uses it as
its base URL. It needs a matching Spotify redirect URI. Without it, sign-in fails
while the deploy succeeds.

You can deploy prod with `bun run deploy` and preview with `bun run deploy:preview` .

## Secrets

Don't set the Better Auth secret by hand, and don't replace it. It is minted
once and kept in stack state, and a new value invalidates every session that
Better Auth has issued.

## Migrations

Write a new SQL migration at
`api/migrations/<timestamp>_<name>/migration.sql` and commit it. Existing
migrations are immutable; do not edit or regenerate them. Alchemy applies
pending migrations on the next deploy. Each directory holds only
`migration.sql`; there is no schema snapshot.

## Cache

The API Worker enables Workers Cache. A cache hit is served from the edge and
does not run the Worker. The cache key includes the path and query string, so
API routes are encouraged to be made cache-friendly by having consistent query
strings.

## Rate limits

The Worker declares Cloudflare Rate Limiting bindings. The budget is part of the
Worker script, so a deploy changes it and there is no resource to destroy. The
budgets are in `api/src/rate-limits.ts`.

The binding counts per Cloudflare location and approximately, so it blunts abuse
rather than enforcing a quota. Counters are keyed by namespace id, which is
account-scoped: a stage that declares the same id as another counts against the
same budget.

Spotify's development-mode quota is separate from those Cloudflare bindings and
from Spotify's 30-second rate limit. It is shared by every development app under
the same Spotify developer account, including live and preview. Spotify does
not publish the bucket size. Ingestion honors a 429's `Retry-After`; the
run-complete log now records the `QUOTA_EXCEEDED` reason when Spotify supplies it.

Both stages check due listeners every 15 minutes. Live reads active history at
most hourly and quiet history at most every two hours; preview enforces a
two-hour minimum even for active listeners because its duplicate Spotify reads
consume the same quota. Each response
holds at most 50 plays; a full response requests older pages before advancing
the cursor. Spotify may not expose history beyond its recent-play window, so
long gaps can still lose plays. For lower latency or more users, request Spotify
extended quota rather than shortening the backoff after a 429.

## Free plan limits

Everything runs on the Free plan. D1's cap of 100,000 rows written per day is
account-wide, and an imported play bills ~6 rows, so a large import pauses the
account's writes until midnight UTC and resumes by itself. Workers Paid
($5/mo), which has no daily cap, is advised while importing.

Cloudflare documents no plan requirement and no billed resource for the Rate
Limiting binding; the limits travel in the Worker script.

## Agent Note: Before you change infrastructure

Read <https://alchemy.run/llms-full.txt>. Use the `cf` CLI to confirm a
Cloudflare API or service detail instead of guessing at it.
