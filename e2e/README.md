# Leak suite

`leak-probe.mjs` checks whether an identity can reach unpublished entries through any read surface. An identity is an anonymous visitor, a reader's session cookie or a bearer token. Unpublished entries are scheduled early-access entries and members-only drafts.

**What it probes:**
- the content REST API: lists by status, single entries, revisions, previews and trash;
- search;
- MCP;
- the media API;
- sitemaps and feeds;
- public page routes.

A probe counts as a leak when the response is 2xx and its body or `Location` header contains a canary: a unique string or ID that belongs only to the unpublished entries.

```
node e2e/leak-probe.mjs --base http://127.0.0.1:4931 --label anonymous \
  --canary LEAKCANARY123 --entry episodes:<id>:<slug> --media <mediaId>:<storageKey> \
  --page "/episodes/{slug}" --path /rss.xml
```

Pass `--cookie "astro-session=…"` or `--bearer <token>` to probe as a signed-in reader.

**Exit codes:** 0 means no leaks, 1 means at least one leak, 2 means the probe itself failed.

**Status.** The probe started in phase 0's verification spikes. Against EmDash 1.6.0 with the planned reader guard in place, it found no leaks for anonymous visitors or readers. Since `emdash-readers` (phase 2), `leak-suite.mjs` runs it on the demo site with real reader identities.

## Leak suite with reader identities

`leak-suite.mjs` drives the demo site's dev server. It creates unpublished entries with canaries and their own images (a scheduled post, a draft post, a published post with an unpublished edit, an early-access episode and a members-only draft), signs a reader up through `emdash-readers`, mints the reader a bearer token through the OAuth device flow, and runs the probe as:
- an anonymous visitor;
- the Subscriber's session;
- the Subscriber's bearer token.

Each must show 0 leaks. Two controls make "0 leaks" meaningful: an admin token must find the canaries through the same probes, and the reader must see the published entry.

```
node e2e/leak-suite.mjs --start                      # starts `astro dev` on port 5022 with a fresh database
node e2e/leak-suite.mjs --base http://127.0.0.1:5020 # or a dev server you started
node e2e/leak-suite.mjs --start --json leaks.json    # also writes every probe row
```

The demo's `/early/<slug>` page isn't probed: in the demo any signed-in user counts as a supporter there, so it shows early entries to readers by design.

## Reader sign-in

`readers-e2e.mjs` checks `emdash-readers` end to end on the demo site's dev server (the console email provider, whose inbox the script reads, exists only under `astro dev`): the pages and their `no-store` headers, sign-up by link, the confirm page, sign-in and the account page, used and malformed links, the same answer for every address, staff and disabled accounts, a planted session ID, sign-out, the reader guard for a session and a bearer token, each sign-up policy, the per-address and per-network rate limits (IPv6 by /64), and Turnstile with Cloudflare's published test keys.

```
node e2e/readers-e2e.mjs --start                      # own dev server on port 5020, fresh database
node e2e/readers-e2e.mjs --base http://127.0.0.1:5020 # or a dev server you started
```

A dev server you start yourself needs `EMDASH_TRUSTED_PROXY_HEADERS=x-forwarded-for` (the script acts as several clients) and an `EMDASH_ENCRYPTION_KEY` (the Turnstile secret is a secret setting); `--start` sets both, with a throwaway key. The Turnstile checks call Cloudflare's siteverify with the test keys; set `E2E_SKIP_TURNSTILE=1` to skip them offline. `--keep` leaves a started server running.

## Account export and deletion

`account-e2e.mjs` checks `emdash-readers`' account export and deletion on the demo site's dev server, with the demo's purge targets (`emdash-bookmarks`, `emdash-payments`, `emdash-notify`). A reader signs up, bookmarks an episode, comments on a post, subscribes to email updates (confirmed) and mints a bearer token; exports their data (the file must hold all of it, and nothing secret); asks to delete the account and confirms from the emailed link. The script then checks that the user, their bookmarks and their subscription are gone, that both of the reader's sessions and the bearer token are signed out, that the comment stays without its link to the account, and that another reader's bookmark and another address's subscription are untouched. It also checks the signed-out pages, cross-site posts, the export rate limit, staff refusal and single-use links.

```
node e2e/account-e2e.mjs --start                      # own dev server on port 5040, fresh database
node e2e/account-e2e.mjs --base http://127.0.0.1:5040 # or a dev server you started
```
