# Demo site

A neutral EmDash site for testing this repo's packages with no site kit. It's the stock EmDash blog template (1.6.0, with the 1.7.0 Worker entry) with three changes:
- A serial content model: a `series` collection, a `chapters` collection, and an `episodes` collection with the serial and release profile fields.
- Plain episode pages that build previous/next links from indexed-field queries.
- System fonts, so builds never depend on a font download.

It isn't published.

## Run it

```
pnpm install                 # at the repo root
pnpm --filter @matterandmotion/emdash-demo-site dev
```

## Smoke test

```
pnpm smoke                   # at the repo root: builds for Node, then runs scripts/smoke.mjs
```

The smoke test does five things:
1. Starts the built server on a fresh SQLite database.
2. Runs the setup wizard's seed step, the same step a new site owner runs, to load the sample content.
3. Checks the public pages and RSS.
4. Checks that the content API refuses anonymous visitors.
5. Stops the server.

## Cloudflare build

`EMDASH_TARGET=cloudflare pnpm --filter @matterandmotion/emdash-demo-site build:cloudflare` builds for Workers (D1, R2, Worker Loader). Fill in `database_id` in `wrangler.jsonc` before deploying. The Worker's default export is EmDash's `EmDashWorker` (`src/worker.ts`), which runs EmDash's scheduled tasks on the cron trigger and can purge Workers Cache after a scheduled publish.

## License

The template code comes from EmDash's blog template, © 2026 Cloudflare Inc., under the MIT License (see `LICENSE-emdash-template`). Our changes are MIT, © Matter & Motion.
