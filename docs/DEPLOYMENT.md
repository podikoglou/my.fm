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

Preview Spotify credentials live in the ignored root `.env.preview` file. Put
the preview app's values in `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`
there. `bun run deploy:preview` removes those variables inherited from the
default `.env` before starting Alchemy with `.env.preview`, so preview cannot
silently deploy with the production Spotify app credentials. The regular
`bun run deploy` continues to use `.env`.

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

## Free plan limits

Everything runs on the Free plan. D1's cap of 100,000 rows written per day is
account-wide, and an imported play bills ~6 rows, so a large import pauses the
account's writes until midnight UTC and resumes by itself. Workers Paid
($5/mo), which has no daily cap, is advised while importing.

Cloudflare documents no plan requirement and no billed resource for the Rate
Limiting binding; the limits travel in the Worker script.

## Observability

Workers Observability stores Worker logs and groups repeated errors into Issues;
the Discord webhook is only a notification path, not the store. Use the `cf`
CLI to inspect both.

Find the deployed Worker names first:

```sh
cf workers list
```

List active Issues for a Worker, most recent first:

```sh
cf o11y issues list --service <worker-name> --status active \
  --order-by lastObserved --order desc --per-page 50
```

Query recent error events (timestamps are Unix milliseconds):

```sh
now=$(date +%s000)
cf o11y telemetry query --view events \
  --timeframe-from "$((now - 3600000))" --timeframe-to "$now" \
  --limit 100 --query-id recent-errors \
  --parameters-datasets cloudflare-workers \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"<worker-name>"},{"key":"$metadata.level","type":"string","operation":"eq","value":"error"}]'
```

Stream live events while reproducing a request with
`cf observability tail --worker <worker-name>`.

## Agent Note: Before you change infrastructure

Read <https://alchemy.run/llms-full.txt>. Use the `cf` CLI to confirm a
Cloudflare API or service detail instead of guessing at it.
