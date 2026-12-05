# Leak suite

`leak-suite.mjs` checks that nobody without access can read unpublished entries, or their images, through any read surface. It runs on the demo site's **Node build** (CI runs it after the smoke test), so it needs no dev server, dev bypass or email.

```
pnpm smoke                                        # builds the site with EMDASH_DATA_DIR=.smoke
pnpm leaks                                        # = node e2e/leak-suite.mjs --start
node e2e/leak-suite.mjs --start --json leaks.json # also writes every probe row
node e2e/leak-suite.mjs --start --verbose         # prints every row
```

`--start` runs `fixtures/demo-site/dist/server/entry.mjs` in `fixtures/demo-site/.e2e/leaks/` on port 4932 (`--port`), so its database is fresh and apart from the smoke test's, runs the setup seed, makes the content and the identities, probes, and stops the server (`--keep` leaves it running). The build bakes in the data folder (`EMDASH_DATA_DIR`, relative to the working directory); pass `--data-dir` if you built with another one. It takes about 10 seconds.

**Exit codes:** 0 when every check passes, 1 otherwise.

## What it makes

**Content.** Each piece carries its own canaries: unique strings in its title, body, excerpt or transcript, alt text and image file name, plus its ID, slug, draft revision ID, and its images' IDs and storage keys. Canaries belong to a group:

| Group | Content | Who may see it |
|---|---|---|
| `early` | An episode scheduled 3 days out in a series with 7 days of early access (open now) | Supporters, on `/early` pages only |
| `members` | A members-only draft episode | Supporters, on `/early` pages only |
| `later` | An episode scheduled 10 days out (early access not open yet) | Nobody |
| `scheduled` | A scheduled post, with a category, a tag and a menu item pointing at it | Nobody |
| `draft` | A draft post, with a category and a tag | Nobody |
| `pending` | An unpublished edit (new text and image) of a published episode | Nobody |

**Identities.** A built site has no dev bypass and no email (P24), so they are made in the database, test-only:
- an administrator and an API token: tables `users` and `_emdash_api_tokens`;
- two readers: a sign-in token each in `_plugin_storage` (plugin `auth:readers`, collection `tokens`, stored hashed as `emdash-readers` stores its own), redeemed at `emdash-readers`' verify route, which creates the Subscriber and its session;
- the supporter: the `supporter` tier saved through `emdash-payments`' `tiers/save` route, and a Patreon-shaped customer and active membership in `_plugin_storage` (plugin `mm-payments`, collections `customers` and `grants`);
- bearer tokens for both readers from EmDash's OAuth device flow, approved with each reader's session, as a reader would mint one.

The content goes through the REST API with the admin token, so EmDash's and the plugins' hooks run (`emdash-releases` opens the early-access windows).

## What it probes

Every identity: anonymous, anonymous with the `emdash-edit-mode` cookie (pages only), the Subscriber's session and bearer token, and the supporter's session and bearer token. About 320 requests each:
- **REST:** content lists by status, trash and authors; each entry by ID and slug, its revisions, compare, translations, lock, threads and preview URL; revisions by ID; comments.
- **Search:** core search and suggestions for every text canary, also with `status=scheduled|draft`; the site's `/search` page.
- **Taxonomies and navigation:** taxonomy and term routes, menus (`/_emdash/api/menus*`), sections, widget areas; the category and tag pages; the menu rendered in every page.
- **Feeds and sitemaps:** `/rss.xml`, `/episodes/feed.xml`, `/episodes/feed.json`, `/sitemap.xml`, `/sitemap-<collection>.xml`.
- **Pages:** each entry's page by slug and ID, listings, the library, support and account pages, and the **JSON-LD** in every HTML page (a row of its own).
- **Media:** the media API (list, item, usage, file by ID and name) and each file by its storage key.
- **MCP:** `tools/list`, `content_list`, `content_get`, `revision_list`, `content_compare`, `search`, `media_list`.
- **Early access:** `/early/<slug>` for every hidden entry, and `/early`.
- Calendar, dashboard, snapshot, manifest, robots.txt.

A row is a **leak** when the response (any status), its `Location` header or its JSON-LD contains a canary the identity may not see. Canaries the request itself carried don't count, since search pages and error messages echo them. A media file fetched by its storage key is reported as `KNOWN-BY-KEY`, never as a leak: EmDash has no private media (P12), so the key is the secret, and the suite checks that no surface reveals it.

**Also checked:**
- **Route cache.** For each `/early` page and public listing, feed and sitemap: the supporter requests it first, then an anonymous visitor. The anonymous response must hold no canary, and on a fresh address (`?leakcache=…`) it must not come from the cache (`X-Astro-Cache` or `CF-Cache-Status` `HIT`/`STALE`), which would mean the supporter's render was stored. The demo site has no route cache, so this mostly matters for the webcomic template.
- **Preview links.** A preview link for the draft post shows the draft (control), `private, no-store` and uncached; the same address without the link then shows nothing; a made-up preview token shows nothing.
- **Supporter feeds.** `/feed/supporters.xml` with no token, a made-up token, the Subscriber's token and the supporter's (from `emdash-payments`' `feeds/token`; in remote mode `LEAK_SUPPORTER_FEED_URL`). Only the supporter's own feed may show `early` and `members` canaries, and it must answer 200 (control). **Skipped**, and reported as skipped, while the feed answers 404 even to the supporter's own URL (a site without private feeds), unless the profile marks it `required: true`, as the demo site does.
- **Site checks** (a profile's `checks`). The demo site's: with `emdash-payments`' supporter-only comments on for episodes, a comment on the published episode is refused (`403 COMMENT_REJECTED`) for an anonymous visitor and for the Subscriber, and taken from the supporter (control). Local mode only: it saves the setting and posts comments.

**Controls**, so that "0 leaks" means something:
- the admin token finds canaries of every group through the same API probes;
- the supporter's session reads the `early` and `members` entries on their `/early` pages;
- the Subscriber sees the published entry over REST, search, its page and its JSON-LD, listings and feeds;
- the supporter's private feed answers 200.

A supporter's bearer token gets the anonymous view of the `/early` pages: EmDash only reads the session on pages, not bearer tokens.

## Remote mode

For a deployed site, such as the end-of-phase run on Cloudflare (the runbook is in the private research repo). Remote mode writes nothing: the content and accounts are made in the admin beforehand, and the identities come from environment variables, never from arguments, so they stay out of shell history. Their values, and the site's address, are replaced with `[redacted]` in everything printed and in the `--json` file.

```
LEAK_READER_COOKIE=…     # a Subscriber's astro-session cookie (the value, or astro-session=…)
LEAK_SUPPORTER_COOKIE=…  # a supporter's session cookie
LEAK_READER_TOKEN=…      # optional: the Subscriber's bearer token
LEAK_SUPPORTER_TOKEN=…   # optional: the supporter's bearer token
LEAK_ADMIN_TOKEN=…       # optional: an admin API token (content:read, media:read, mcp:tools) for the control
LEAK_SUPPORTER_FEED_URL=… # optional: the supporter's private feed URL

node e2e/leak-suite.mjs --remote --base https://<site> --fixture leak-fixture.json --mint-tokens --delay 50
```

`--mint-tokens` mints the readers' bearer tokens from their sessions through the device flow (as a reader could) and revokes them at the end. `--delay` pauses between requests. The fixture file lists the unpublished entries, their group and their canaries, and a published entry for the control:

```json
{
  "entries": [
    { "collection": "episodes", "slug": "leak-early-q7", "series": "the-long-road", "group": "early",
      "canaries": ["LeakQ7Early", "leak-q7-early.png"] },
    { "collection": "episodes", "slug": "leak-members-q7", "series": "the-long-road", "group": "members",
      "canaries": ["LeakQ7Members"] },
    { "collection": "posts", "slug": "leak-draft-q7", "group": "draft", "canaries": ["LeakQ7Draft"] }
  ],
  "published": { "collection": "episodes", "slug": "episode-2", "series": "the-long-road", "texts": ["Episode 2"] }
}
```

With `LEAK_ADMIN_TOKEN`, the suite reads each entry (GET only) to check its status and add its ID, draft revision and images to the canaries; without it, only slugs and the given canaries are probed. The preview check needs a token that may also call `preview-url` (`content:write`); otherwise it's skipped. Don't run remote mode against a site you don't run.

## Shared with the webcomic kit

`leak-probe.mjs` (the probes and verdicts) and `leak-lib.mjs` (the runner, identities, remote mode and checks) are copied into `emdash-webcomic-kit`'s `e2e/`, whose `leak-suite.mjs` describes the template's pages and content. Keep the copies identical: change them here, then copy them over.

## Reader sign-in

`readers-e2e.mjs` checks `emdash-readers` end to end on the demo site's dev server (the console email provider, whose inbox the script reads, exists only under `astro dev`): the pages and their `no-store` headers, sign-up by link, the confirm page, sign-in and the account page, used and malformed links, the same answer for every address, staff and disabled accounts, a planted session ID, sign-out, the reader guard for a session and a bearer token, each sign-up policy, the per-address and per-network rate limits (IPv6 by /64), display names (the confirm page's field for new accounts, the account page's form, a comment through EmDash's form under the name, the prompt for a reader without one), and Turnstile with Cloudflare's published test keys. From the P2-12b review: a link refused once its account has become staff (an administrator promotes the reader between send and verify), the confirm page naming the account and the reader it would replace, `+tags` sharing the per-address limit and the site-wide hourly cap, and the Readers plugin disabled in the admin (sign-in off: sends and verifies refused, a pending link kept for later, signed-in readers' pages and the guard unaffected, the saved policy back once it's enabled).

```
node e2e/readers-e2e.mjs --start                      # own dev server on port 5020, fresh database
node e2e/readers-e2e.mjs --base http://127.0.0.1:5020 # or a dev server you started
```

A dev server you start yourself needs `EMDASH_TRUSTED_PROXY_HEADERS=x-forwarded-for` (the script acts as several clients) and an `EMDASH_ENCRYPTION_KEY` (the Turnstile secret is a secret setting); `--start` sets both, with a throwaway key. The Turnstile checks call Cloudflare's siteverify with the test keys; set `E2E_SKIP_TURNSTILE=1` to skip them offline. `--keep` leaves a started server running.

## Account export and deletion

`account-e2e.mjs` checks `emdash-readers`' account export and deletion on the demo site's dev server, with the demo's purge targets (`emdash-bookmarks`, `emdash-payments`, `emdash-notify`). A reader signs up, bookmarks an episode, comments on a post, subscribes to email updates (confirmed) and mints a bearer token; exports their data (the file must hold all of it, and nothing secret); asks to delete the account and confirms from the emailed link. The script then checks that the user, their bookmarks and their subscription are gone, that both of the reader's sessions and the bearer token are signed out, that the comment stays without its link to the account, and that another reader's bookmark and another address's subscription are untouched. It also checks the signed-out pages, cross-site posts, the export rate limit, staff refusal and single-use links.

A second reader then deletes their account while `emdash-payments` holds a live Stripe subscription for them that it can't cancel (written into payments' storage in the dev database; the dev site has no Stripe key): the failure page names `mm-payments`, says the earlier targets finished (payments goes last), the account stays signed in, and **Try again** finishes once the subscription has ended. Afterwards no sign-in or deletion link of theirs is left in readers' storage, and a new-account link sent before the account existed no longer works. Last, it makes readers' hourly `prune` task due and waits, up to a minute, for EmDash's cron to delete an expired link.

```
node e2e/account-e2e.mjs --start                      # own dev server on port 5040, fresh database
node e2e/account-e2e.mjs --base http://127.0.0.1:5040 # or a dev server you started
```

A server you start yourself needs its database in `fixtures/demo-site/.e2e/account` (`EMDASH_DATA_DIR`), where the script writes payments' storage and reads readers' tokens.

## Supporter early-access emails

`supporter-emails-e2e.mjs` checks supporter early-access emails on the demo site's dev server (Node, console email): `emdash-releases` says what opened, the supporters come from `emdash-payments`, and `emdash-notify` sends, joined by the `mm-supporter-emails` task plugin. The script starts the task (its first run only records the time), gives three addresses a supporter membership by writing payments' storage in the dev database (payments has no manual-grant route; one reader opted out, one membership lapsed), and schedules an episode whose early access has already started and one whose early access is weeks away. It runs the task, runs it again, and runs it once more from an earlier watermark; then it waits for notify's sending task and checks that the supporter got exactly one email (title, early link, why and how to stop, no episode text), that nobody else did, and that it stays one after another sending cycle. Last, the supporter stops these emails through the email's link, and a re-run queues nothing for them.

```
node e2e/supporter-emails-e2e.mjs --start                      # own dev server on port 5070, fresh database
node e2e/supporter-emails-e2e.mjs --base http://127.0.0.1:5070 # or a dev server you started
```

It takes about four minutes: the task reads up to a minute behind (so an entry being saved is never missed), and notify sends once a minute. Emails need absolute links, so the dev server needs `EMDASH_SITE_URL` (`--start` sets it); a server you start yourself also needs its database in `fixtures/demo-site/.e2e/supporter-emails`, where the script writes payments' storage.
