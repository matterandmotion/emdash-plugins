# Architecture plan

**Status:** v0.3, phase 2 built · **Date:** 2026-12-05 · **Targets:** EmDash ≥ 1.6.0 (`emdash-readers`: ≥ 1.7.0)

`emdash-plugins` is a set of general-purpose plugins and libraries for [EmDash CMS](https://github.com/emdash-cms/emdash). They cover:
- series and releases, including early access;
- payments and supporter access through Stripe, Patreon and Ko-fi;
- reader accounts and bookmarks;
- email notifications;
- likes and views;
- feeds.

None of these packages knows what kind of site it runs on. Each one is configured to work with a site's own content model.

This document covers which packages exist, what each one owns, how they work together within EmDash's plugin rules, and how money and reader access work. The first site kit built on these packages is [`emdash-webcomic-kit`](https://github.com/matterandmotion/emdash-webcomic-kit), which has its own architecture document.

Every platform claim here was checked against the EmDash 1.6.0 source (and again against 1.7.0, §2), and many were also tested on a local site with native and sandboxed test plugins. An independent review of the plan against that evidence is reflected here. Items still to verify, mostly on Cloudflare, are in [§14](#14-verification-backlog).

Decision IDs (D…) and platform-fact IDs (P…) are shared with the `emdash-webcomic-kit` architecture document.

---

## 1. Scope, goals and non-goals

**Goals**
- **Useful on any EmDash site.** A blog, web serial, webcomic, podcast or membership site can install any one package by itself.
- **Fully open source (MIT).** No paid tiers, no licence checks, no feature gating.
- **Cloudflare first, Node too.** Cloudflare Workers Paid (D1 + R2) is the primary target, and self-hosted Node (SQLite) is also supported.
- **Portable data.** Every package can export its data as JSON and purge a reader's data on request.

**Non-goals**
- **Vertical-specific features.** Comic page editors, podcast players and the like belong in site kits such as `emdash-webcomic-kit`.
- **Workers Free as a supported target.** V1 (2026-11-30) found that a stock EmDash 1.6.0 site regularly exceeds Free's documented 10 ms CPU limit. Even so, Cloudflare didn't reject any of 95 low-volume requests, so Free is best-effort only. Free also has no plugin sandbox.
- **Replacing Patreon or Ko-fi.** We integrate with them and add a direct Stripe option with no platform fee.

---

## 2. Platform facts that drive this design

Facts P1–P18 were found on EmDash 1.6.0. For 1.7.0 (4 December 2026) the source behind each was compared with 1.6.0 and the packages' tests and smoke checks were run again; the rows say what changed. P19–P25 are new in 1.7.0 or were found during that upgrade. The kit's `docs/emdash-upgrades.md` lists what changed in each release. P26 and on were found on 1.7.0 while building phase 2; only those that shape a plugin's design are listed, so their numbers skip.

| # | Fact (EmDash 1.7.0) | Consequence |
|---|---|---|
| P1 | No plugin API creates collections, fields or taxonomies. Seeds apply once, at setup. Taxonomy terms only carry a `description`, with no custom data. | **The site's template owns the content model.** Packages ship **seed fragments** (content profiles, [§6](#6-content-profiles)). Plugins are *configured* to point at fields and check them with `schema:read`. Anything that needs metadata is a **collection**, not a taxonomy. |
| P2 | Plugins have no channel to each other: no custom hooks, no events, no shared storage, no enforced dependencies, and HTTP calls to the site's own origin are blocked. | Plugins cooperate only through **shared content plus core hooks**, or through **trusted site code** that calls plugin routes in-process: `locals.emdash.handlePluginApiRoute` when a user is signed in, `withEmDashRuntime(…)` otherwise. |
| P3 | Plugin routes live under `/_emdash/api/plugins/<id>/<name>`. They can return JSON, RSS/Atom/JSON Feed, ActivityPub/JRD JSON, text or images. They **can't** return HTML or generic XML, set cookies or custom headers, or use any other path. This applies to native plugins too. | Pages, root paths (`/feed.xml`, `/.well-known/*`), cookies and HTML live in the **site template**, or in a native package's **Astro integration**. |
| P4 | Standard-format plugins run in-process or sandboxed from the same build. Every hook has a **5 s default timeout** in both modes. Sandboxed plugins also get 50 ms CPU and 30 bridge calls, but only Cloudflare enforces those two limits. Measured on Workers Paid (V2): the 30-call limit is exact (call 31 throws). The CPU kill came only at about 2 s. Each bridge call costs about 60 ms of wall time (a D1 round trip). An in-process hub call into a sandboxed plugin gets a fresh 30-call budget. | Packages use the **standard format**. Every handler stays small, chunked and idempotent. Handlers count their bridge calls and still design for 50 ms CPU, since the loose kill point may tighten. Keep a request to about 10 bridge calls, or about 0.6 s of wall time. |
| P5 | Native plugins add React admin UI, Portable Text blocks with Astro renderers, page fragments, constructor options and env bindings. They ship on npm only, never in the registry. | A package is native **only** when it needs one of those things. |
| P6 | Plugin storage has indexes, real unique indexes, `compareAndSet` (insert-if-absent) and guarded `updateIf`. It has no transactions, and each plugin's storage is private to it. | Ledgers and counters stay race-safe through CAS and `updateIf`. Each plugin owns its data and exposes it only through its own routes. |
| P7 | `ctx.content.create` runs save hooks, but `ctx.content.update` runs **none**. On collections with revisions, `update` writes only the **draft revision**. A failing `afterSave` stops the `afterSave` hooks of later plugins. `afterPublish` fires on **every** publish. | Plugins never depend on hooks firing after their own updates. Fields are set before publishing, and re-publishing goes through `content:publish`. After-hooks use `errorPolicy: "continue"`. Publish reactions are deduplicated. |
| P8 | `Astro.locals.user` is set on public pages for any signed-in role. Public plugin routes never see the user, but private routes with `permission: "content:read"` do. The route cache **ignores cookies**, and a response is kept out of it **only when `locals.user` is set or the response says `private`/`no-store`**. | Readers are **EmDash Subscriber users**. Any response that varies by reader, or must never be shared, sends `Cache-Control: private, no-store`. |
| P9 | Subscribers hold `content:read` (published entries over REST), `media:read` (the whole media library) and `taxonomies:read`. Only Contributors and above hold `content:read_drafts`, which covers drafts and **scheduled** entries. Since 1.7.0, REST and MCP reads for callers without it leave out `draftRevisionId`, `version` and `_rev`, and menus leave out items that link to unpublished entries. | **Supporter-only content is never published** until it becomes public ([§7.1](#71-early-access-and-supporter-only-content)). `emdash-readers` ships a **reader guard** middleware that keeps readers out of the media API and the admin. |
| P10 | `ctx.email` sends one message per call and can't set headers. Cron runs at most 10 tasks a minute for the whole site, one at a time. There is no private media and no plugin cache purge. Since 1.7.0 a scheduled publish purges the route cache on Node, and on Cloudflare when the Worker's default export is `EmDashWorker` (P21); the Cloudflare purge isn't tested yet. | Bulk email goes through an email provider's API. Background work is chunked. Listings still rely on short cache lifetimes, not purges. |
| P11 | Sandboxed webhooks get exact raw body bytes and declared headers. WebCrypto HMAC-SHA256 works everywhere. MD5 and `subtle.timingSafeEqual` exist in workerd but **not** in Node's WebCrypto. plugin-cli bundles can't import `node:*`. Encrypted `secret` settings are available. | Payments can be a standard plugin. The toolkit ships **pure-JS MD5 and a constant-time compare** as the main implementations. |
| P12 | EmDash skips transforms when a *requested* width or height exceeds 4000 px (`MAX_TRANSFORM_DIMENSION`), so every srcset entry of a taller image returns the original. On Cloudflare the `IMAGES` binding flattens animated GIFs to a single-frame WebP (V3). Up to 1.6.0, builds without `siteUrl`/`EMDASH_SITE_URL` emitted plain `<img>` tags with no transforms at all; since 1.7.0 that only applies to prerendered pages (pages rendered on demand were checked locally on Node and under `wrangler dev`). Media keys are ULIDs (80 random bits). | Packages that handle media store tall images as segments of at most 4000 px, and serve animated images untransformed. Sites must set their site URL. Unpublished media is "unlisted": it's reachable only through no-store renders, and the reader guard closes the media API. |
| P13 | EmDash creates one index per indexed field, shaped `((field IS NOT NULL), field, id)`. A filtered, ordered query such as "`series = X` and `number < N`, ordered by `number`" can't use it, so SQLite scans and sorts every row. V8 measured this on D1 at 5,000 entries in one series: about 35K rows read and 14 ms CPU per page. A composite `(series, number, id)` index cut each navigation query to 1 row. | Sites add a composite navigation index with their CLI's `migrate` step (plain SQL, outside the plugin API, so opt-in), and we propose composite indexes upstream. Sitemaps page through entries or use a sitemap index: a 5,000-entry sitemap took 200–379 ms CPU and 5–6 s wall. |
| P14 | `content:beforeSave` receives only the entry's field data: a create has no slug, status or ID, and an update carries only the fields being saved. A rejection (`rejectSave()`) is swallowed unless the hook's `errorPolicy` is `"abort"`, the default. For a translation, non-translatable fields are copied from the source entry *after* the hook runs. | Slug rules go in `content:beforePublish`/`beforeSchedule` (capability `hooks.content-policy:register`), whose event carries the whole entry. Save hooks treat a missing field as unchanged and leave translations alone. |
| P15 | A sandboxed route can't choose its HTTP status by throwing: any error becomes a 500. Private routes refuse requests without the `X-EmDash-Request: 1` header (CSRF protection) unless they're called with a token; a private route without `permission` needs `plugins:manage`. Since 1.7.0 a raw route answering a request other than `GET` or `HEAD` can't redirect with 307 or 308, nor with 301 or 302 unless the request was a `POST` (EmDash answers 500 instead), and a public raw route's absolute `Location` must use the site URL's origin. | A route that answers 400 or 404 declares `response: "raw"` and returns JSON through `pluginResponse()`. Hubs and admin pages send the header. Redirects after a write use 303, or a relative path. |
| P16 | plugin-cli bundles `devDependencies` into a plugin's build but leaves `dependencies` as imports, which the sandbox can't resolve. | Plugin packages list shared libraries, such as the toolkit, as **devDependencies**, so every build is self-contained. Workspace packages are built before they're typechecked, because they compile against each other's `dist/`. |
| P17 | `getEmDashCollection` takes range bounds as strings (`{ lt: "10" }`). SQLite, and so D1, compares them numerically against integer columns. | Template helpers pass `String(number)`. The demo site's smoke test checks ordering past 9. |
| P18 | Saving a `secret` setting fails with `PLUGIN_SETTING_ENCRYPTION_KEY_MISSING` unless the site sets `EMDASH_ENCRYPTION_KEY`. `ctx.settings.list()` and `get()` return secrets decrypted. Plugin-test hosts can't set the key, so tests store secrets as raw fixtures. | Every site that uses payments or email sets `EMDASH_ENCRYPTION_KEY` (a Worker secret on Cloudflare) and backs it up; losing it loses every stored secret. |
| P19 | Since 1.7.0 every core sign-in calls `session.regenerate()` before `session.set("user", { id })` (`startUserSession`, still internal). Tested on 1.7.0: an auth-provider route that only calls `set()` keeps the session ID the browser sent, so a live ID planted beforehand becomes signed in as the new user; with `regenerate()` first, the user gets a new ID and the old one stops working. | `emdash-readers` calls `await session.regenerate()` before `session.set()`. |
| P20 | `AuthProviderDescriptor`, `getAuthProviderStorage()` and the `@emdash-cms/auth` token and user helpers are unchanged in 1.7.0, and the phase 0 reader sign-in spike gives the same results on it (V4, V7). Core's magic-link and sign-up routes now answer before they look up the account and send the email, through `after()` (exported from `emdash`), so the response time doesn't reveal whether an address has an account. On sites whose admin signs in through an external provider such as Cloudflare Access, auth-provider routes answer `400 NOT_SUPPORTED` outside `astro dev`. Core rate limits count IPv6 clients by /64 network. | `emdash-readers` sends its email after answering, with the same message for every address, and counts IPv6 clients by /64 in its own rate limits. It supports sites with EmDash's own sign-in, not Cloudflare Access. |
| P21 | Since 1.7.0 `@emdash-cms/cloudflare/worker` exports `EmDashWorker`, a `WorkerEntrypoint` meant to be the Worker's default export; only that form lets a scheduled publish purge Workers Cache. A subclass can override `scheduled(controller)`, handle its own cron expressions and pass the rest to `super.scheduled(controller)`; `withEmDashRuntime()` and `runtime.handlePluginApiRoute()` work there (tested under `wrangler dev`). EmDash's own scheduled tasks run on every cron expression. | The demo site and the kit template export `EmDashWorker`. Site-level scheduled work (for example supporter early-access emails) extends it rather than replacing it. |
| P22 | 1.7.0 still has no REST route or plugin API that deletes a user; the admin can only disable one. Trusted code can use `UserRepository.delete(id)` (exported from `emdash`) or the auth adapter's `deleteUser(id)`. The database cascades the delete to passkeys, auth tokens, OAuth accounts, API and OAuth tokens and edit locks, and sets the user to null on comments (`author_user_id`), bylines and editorial threads. Sessions in the session store aren't removed, but a session whose user is gone no longer signs anyone in. | `emdash-readers` deletes an account from trusted code, after the purge targets have run. Comments stay, without their link to the user. |
| P23 | Since 1.7.0 a state-changing plugin route on Cloudflare can answer `503 STORAGE_INDEXES_NOT_READY` while the plugin's storage indexes are being created, instead of hanging. The storage API itself (`compareAndSet`, `updateIf`, indexed `where`/`orderBy`) is unchanged. | Callers treat a 503 from a plugin route as "try again". Webhook providers retry on their own. |
| P24 | Since 1.7.0 the console email provider, the dev bypass and `/_emdash/api/dev/*` exist only under `astro dev`. A built site never gets them, whatever `NODE_ENV` it was built with, so without an email provider `ctx.email` is undefined and core's email routes answer `503 EMAIL_NOT_CONFIGURED`. | End-to-end tests that read emails run against `astro dev`; smoke tests of built sites expect no email. |
| P25 | Since 1.7.0 Block Kit `form` blocks can't contain `repeater` fields: for sandboxed plugins' admin pages and widgets, and every plugin's content-editor panels, the whole response fails with `INVALID_BLOCK_RESPONSE`. `number_input` now accepts decimals such as `5.25`. | Plugin admin pages use repeated rows of fields, or tables, instead of repeaters in forms. |
| P26 | Sandboxed plugins on Cloudflare get 30 subrequests and 50 ms CPU **per invocation** (`DEFAULT_LIMITS` in `@emdash-cms/cloudflare`'s sandbox runner). Every bridge call counts: storage, KV, settings, `ctx.log.*`, `ctx.http.fetch`, `ctx.email`, `ctx.users`, `ctx.cron`; `putMany` is one call, and `ctx.url()` and `ctx.site` are local. The plugin-test host doesn't enforce the limit. A call-counting `Proxy` around `ctx` works sandboxed and in-process. | Every handler meters its own calls, plans for 28 and stops with its place saved (`next`, `incomplete`, a continuation task). Budget tests run each route, hook and cron task at its worst case against a counting context. |
| P29 | `locals.emdash.handlePluginApiRoute(pluginId, method, path, request, user?)`: the fifth argument becomes `routeCtx.user`, so site code can run a private route in-process as the signed-in reader. Permissions aren't checked in-process. Failures come back as values: a disabled or unknown plugin gives `NOT_FOUND` with no status, a missing route `ROUTE_NOT_FOUND` 404, a thrown error `INTERNAL_ERROR` 500, and a storage-index wait `503 STORAGE_INDEXES_NOT_READY` before the body is read. | `/astro` helpers run reader routes as the reader and hub-only routes as trusted code. Callers treat `NOT_FOUND` as "plugin off" (`emdash-readers` then turns reader sign-in off) and other failures as "unavailable". |
| P30 | Plugin storage `where` and `orderBy` accept only fields named in a declared index, composite ones included (others throw "Cannot query on non-indexed field"). `query` caps `limit` at 100 and pages with keyset cursors (a bad cursor throws); without `orderBy`, rows come in `(created_at, id)` order, and all `orderBy` fields must sort the same way. Index changes in the manifest are applied when the plugin updates. `{ gt: … }` never matches a null field. | Every query has a declared index behind it, composite where it filters and sorts. Open-ended dates are stored as `9999-12-31T23:59:59.999Z`, not null. |
| P43 | A storage `query` with `where: { f: { in: [...] } }` isn't chunked: on D1 (about 100 bound parameters) a list of about 98 values fails with `too many SQL variables`. `getMany` and `deleteMany` chunk by 50 themselves. | `in` lists hold 50 values or fewer. |
| P44 | Plugin routes get `routeCtx.requestMeta` (`{ ip, userAgent, referer, geo }`), the IP resolved as core does it (`CF-Connecting-IP` on Cloudflare, then the trusted proxy headers), sandboxed and in-process. | Public routes that write rate-limit by a keyed hash of the client's network (IPv6 by /64), and fall back to site-wide caps when there's no IP. |
| P46 | EmDash never resolves `locals.user` on auth-provider routes (they're public API paths); pages an integration injects outside `/_emdash` do get the session user. On pages, only the session cookie signs anyone in: a bearer token sets `locals.user` only on `/_emdash/api/*`. Private plugin routes always answer `private, no-store` and refuse anonymous callers with 401 before the CSRF check; without a `permission` they need `plugins:manage`. | `emdash-readers`' account pages and actions are injected Astro routes, not auth-provider routes. Its guard sees bearer-token readers on the API. |
| P60 | `plugin:activate` runs once, when a configured plugin's state row is first created; updates never run it again. `ctx.cron.schedule(name, { schedule: <ISO time> })` makes a one-shot task that's deleted after it succeeds and retried after 1, 2, 4, 8 and 16 minutes when it fails; a one-shot can't reschedule itself. Disabling a plugin pauses its cron tasks. | Cron tasks added in a later version are also scheduled lazily, from a route that runs anyway. Long jobs continue through a second, differently named one-shot task. |
| P62 | Without a site URL (`siteUrl`, `EMDASH_SITE_URL`, or the one setup stores; a production Node site refuses setup without one), `ctx.site.url` is empty in cron tasks and in-process hub calls, and `ctx.url()` returns a bare path. | Plugins that email links refuse without a site URL (notify's `supporters/queue` answers `no-site-url`), and admin pages show placeholders such as `https://<your site>/…`. |
| P64 | (Testing.) With plugin-test 0.2.14, several runtime test files sharing one vitest worker can lose the pool's WebSocket to workerd (1009 "Message is too large"), and the later files never run. | Packages with many runtime test files run one worker per file (`maxWorkers`). |
| P75 | `comment:beforeCreate` runs for every comment, staff included, and its event carries no role (`ctx.users.get` needs `users:read`). Returning `false` answers `403 COMMENT_REJECTED`; a thrown error lets the comment through under `errorPolicy: "continue"` and fails it with 500 under `"abort"`. No hook fires when a plugin's settings change. | `emdash-payments`' supporter-only comment rule uses `"abort"` so it never fails open, and caches its settings for 30 s. |
| P76 | EmDash 1.7.0's `CommentForm` posts a signed-in user's `name` as the author name and shows no name field, and the API requires one (`min(1)`), so an account without a name gets `400 Invalid request data`. | `emdash-readers` asks readers for a display name (on first sign-in and on the account page) and offers a prompt in place of the form. |
| P78 | A registry update that adds a capability stops with `CAPABILITY_ESCALATION` until an admin confirms ("{plugin} is requesting additional permissions"). Config installs aren't asked. | A release that adds a capability says so in its changelog. |
| P84 | Astro's route cache serves the anonymous render to signed-in visitors on a hit, and stores nothing rendered with `locals.user` (P8). `routeRules` patterns compile to regular expressions, so a dynamic segment (`/[series]`) also matches static routes such as `/account`. | Components on cacheable pages hold nothing personal and ask the server from the browser. Sites opt pages into the cache one by one (`Astro.cache.set`) rather than by pattern, and reader pages never. |
| P130 | A `url` settings field only checks `URL.canParse` on save: `http:` and `javascript:` addresses are accepted, and so is an empty value. | Plugins check the scheme in code (`emdash-payments` takes `https://` only). |
| P150 | EmDash creates no SQL indexes for auth-provider storage: declared indexes only allow the fields in `query` and `count`, which scan the provider's rows. | Auth providers keep their storage small and prune it (`emdash-readers` prunes expired tokens hourly). |
| P167 | The admin (1.7) lists plugin pages in the sidebar and shows plugin dashboard widgets to every role that can open it: only EmDash's own items have a `minRole`, and the manifest has no field for it. Content-editor panels and list columns do have `minRole`. | Admin-only plugins accept that Editors see their pages and widgets but get "Plugin error (403)"; the route's `permission` stays the guard. |

---

## 3. Design principles

1. **The site template is the composition root.** It owns the schema, wires the plugins, renders pages and decides any flow that involves more than one plugin.
2. **Plugins never decide to call each other.** Each works alone, given the content fields it's configured for. The rare cross-plugin call (account deletion) runs from a list of targets that the **site** passes to a native package. A plugin never discovers peers on its own.
3. **Configured, not hard-coded.** Collection, field and taxonomy names come from settings. Each plugin checks them on activation and has a Block Kit **setup check** page.
4. **Standard format by default.** A package is native only for React admin, Portable Text renderers, auth providers, Astro integrations or private bindings.
5. **A plugin only when needed.** Ship a plugin when there are hooks, storage, routes, cron or admin UI. Otherwise ship a library or Astro components.
6. **Supporter-only content stays unpublished.** Early-access and members-only entries are scheduled or draft entries. Only a trusted, no-store path serves them to entitled readers.
7. **Idempotent everywhere.** Assume at-least-once delivery, 5 s timeouts, retries, repeated `afterPublish` events and after-hook chains that break partway. Provider event IDs and entry IDs serve as CAS keys.
8. **Atomic counters and ledgers.** Use `updateIf` and `compareAndSet`, never read-modify-write.
9. **Feature checks, not version checks.** Plugins look for the fields they need rather than comparing a contract version number.
10. **Small bundles.** No vendor SDKs: `fetch`-based adapters and pure-JS crypto. Stay under the sandbox limits (128 KiB per file, 256 KiB total).
11. **No vertical knowledge.** No package names, settings, docs, fixtures or tests assume a kind of site. This is proven by the neutral fixture site in [§11](#11-repository-layout-tooling-and-releases).
12. **Test where it runs.** CI runs plugins in-process and sandboxed (workerd). Limits and caching are checked on a Cloudflare preview before release, because Node enforces neither the CPU nor the bridge-call limit.

---

## 4. How the packages fit into a site

```mermaid
flowchart TB
  subgraph SITE["Site template (e.g. emdash-webcomic-kit) — composition root"]
    seed["seed.json<br/>(site model + content profiles)"]
    mw["src/middleware.ts<br/>readerGuard() from emdash-readers"]
    pages["Astro pages & endpoints"]
  end

  subgraph P["emdash-plugins (this repo)"]
    series["emdash-series"]
    releases["emdash-releases"]
    payments["emdash-payments"]
    readers["emdash-readers<br/>(native)"]
    bookmarks["emdash-bookmarks"]
    notify["emdash-notify"]
    engagement["emdash-engagement"]
    feeds["emdash-feeds<br/>(library)"]
    toolkit["emdash-plugin-toolkit<br/>(library)"]
  end

  core[("EmDash core")]
  SITE --> P
  P --> core
  series & releases & payments & bookmarks & notify & engagement -. bundle .-> toolkit
```

**How the parts reach each other:**
- **Site → plugins:** in-process route calls, plus each package's `/astro` helpers and components.
- **Plugins → plugins:** nothing direct. Plugins only see each other's effects through **shared content**. For example, `releases` writes `early_access_at` and the site reads it.
- **Browser → plugins:**
  - public routes (subscribe, like);
  - private routes that use the reader's session (bookmarks, checkout, "my access").
- **Admin UI → plugins:** a site kit's React admin pages run in the editor's browser, so they can call any plugin's private routes with the admin session.

---

## 5. Package catalog

**Naming.** All packages are published under npm scope `@matterandmotion` as `emdash-<name>`. Repo folders are `packages/<name>`, and plugin IDs are `mm-<name>` ([§12](#12-conventions)).

| Package | Kind | Owns | Phase | Status (5 December 2026) |
|---|---|---|---|---|
| `emdash-plugin-toolkit` | library | — (helpers, migration engine) | 0 | on npm, 0.1.0 |
| `emdash-series` | standard plugin + `/astro` + content profile | per-series number counters | 1 | on npm, 0.1.1 |
| `emdash-feeds` | library | — | 1 | on npm, 0.1.0 |
| `emdash-notify` | standard plugin + `/astro` | subscribers, send queue, send log, supporter deliveries | 1 | on npm, 0.2.0; 0.3.0 is next |
| `emdash-engagement` | standard plugin + `/astro` | like/view counters, top lists | 1 | on npm, 0.1.1 |
| `emdash-readers` | native: auth provider + Astro integration + middleware | sign-in tokens and rate limits (readers are core users) | 2 | built, not published yet |
| `emdash-bookmarks` | standard plugin + `/astro` | bookmarks, reading progress, follows | 2 | built, not published yet |
| `emdash-releases` | standard plugin + `/astro` + content profile | early-access windows, slot holds | 2 | built, not published yet |
| `emdash-payments` | standard plugin + `/astro` + components | customers, grants, orders, tiers, products, linked emails, feed tokens, webhook log | 2 | built, not published yet |
| `emdash-syndicate` | standard plugin | post log | 3 | planned |
| `emdash-transcripts` | standard plugin | transcript submissions, moderation queue | 3 | planned |
| `emdash-protected-media` | native package | private bucket, signed URLs | 3 (if needed) | planned |
| `emdash-storefront` | standard plugin | product catalog, delivery | 3+ | planned |
| `emdash-activitypub` | native package + Astro integration | followers, outbox | 4 | planned |

The phases line up with the product roadmap of the first consumer ([§13](#13-roadmap)).

### 5.1 `emdash-plugin-toolkit` (library)

**Status:** on npm (0.1.0, 2 December 2026); unchanged in phase 2. Standard plugins bundle it (a devDependency, P16); `emdash-readers` depends on it at run time. The [package README](../packages/plugin-toolkit/README.md) documents what's built. The Block Kit setup-check page and the test helpers below aren't built yet.

A small, tree-shakeable library that's bundled into every plugin. It is also published for anyone writing EmDash plugins. It provides:

- **Contract checks.** `requireCollection`, `requireField(type, indexed)` and `requireTaxonomy`, all using `schema:read`. Includes a ready-made Block Kit **setup check** page.
- **Idempotency helpers.** `once(storage, key)` built on `compareAndSet`, and `updateIf` counters that support *increment* and *bump-to-max*.
- **Crypto.** WebCrypto HMAC-SHA256, **pure-JS MD5/HMAC-MD5** and a **constant-time compare**. They behave the same in workerd, Miniflare and Node, with no `node:*` imports.
- **Hook wrappers.** try/catch, structured logs, and a time-budget guard that stops well before the 5 s timeout.
- **Plugin ID resolution** for `/astro` helpers. Handles both the config slug and registry `r_…` IDs (computed from the publisher DID and slug).
- **Test helpers** built on `@emdash-cms/plugin-test`.
- **Schema-migration engine.** Compares the fields a package declares it needs with a live site's schema, and adds whatever is missing through the REST API. Site kits wrap it in their own CLI ([§6.3](#63-versioning-and-migrations)).

### 5.2 `emdash-series` (standard plugin)

**Status:** on npm (0.1.0 on 2 December 2026, now 0.1.1), used by the demo site and the webcomic template. The [package README](../packages/series/README.md) documents its settings, routes and limits.

**Purpose.** Gives any collection a serial structure. An installment collection holds numbered entries of a series; chapters are just another installment collection. It has no knowledge of early access.

- **Which collections.** The configured list, or, when that's empty, every collection with an indexed series field and an indexed number field.
- **Auto-numbering in `content:beforeSave`.**
  - If an installment has no `number`, the plugin takes the next one from a per-series counter. The counter uses an atomic `updateIf` increment.
  - If a save carries an explicit `number` (an import or a manual edit), the plugin **bumps the counter to at least that value**.
  - Updates that leave the field out, and translations, are left alone (P14). A numbering failure is logged and never blocks the save.
- **Navigation index.** Navigation queries filter on `series` and range-and-sort on `number`, which EmDash's single-field indexes can't serve (P13). The `/profile` export's `navigationIndexSql()` returns the composite `(series, number, id)` index, which a site's CLI `migrate` creates and its `doctor` checks. (A plugin can't run SQL or see indexes.)
- **Structured data via `page:metadata`.** JSON-LD for **published** entries only, naming the entry's number and its series. One schema.org profile per site (a per-collection choice can come later):
  - `CreativeWorkSeries`/`CreativeWork` (default)
  - `Book`/`Chapter`
  - `PodcastSeries`/`PodcastEpisode`
  - `ComicSeries`/`ComicIssue`

  Series titles and paths come from a KV cache that the publish and unpublish hooks keep current. A page whose series isn't cached refills it once, which covers series created by seeds and imports.
- **Routes.**
  - Public `nav`: first, previous, next and latest among **published** entries, as raw JSON with 400/404 for bad input (P15).
  - Admin `health`: setup problems, and per series the count, duplicate and missing numbers, and whether the counter has fallen behind. It also rebuilds the series cache.
- **`/astro` helpers.** `getSeriesNav()`, `getSeriesEntries()`, `getLatestEntry()` and `getRandomEntry()`. These are template-side queries on indexed fields, so they're cacheable and use no bridge calls.
- **`/profile`.** `serialProfile()` returns the collection and field definitions for setup tools, in the toolkit's `CollectionDefinition` shape.
- **Reserved slugs.** A series slug may not match a top-level route name. Publishing or scheduling such a series is refused (save hooks can't see slugs, P14). The site's CLI writes its list to the setting.
- **Settings.** Installment collections, series field, number field, series collection, schema.org profile, reserved slugs.
- **Later.** An admin dashboard widget listing each series with its count, latest entry and health warnings. Missing alt text belongs to the media-aware package of each site kit.

### 5.3 `emdash-releases` (standard plugin)

**Status:** built in phase 2, not on npm yet (version 0.0.0, private; the first release will be 0.1.0). Used by the demo site (`/early`, `/early/[slug]`, the release status on `/episodes`) and the webcomic template. The [package README](../packages/releases/README.md) documents its settings, routes and limits.

**Purpose.** Decides when installments come out and who sees them first: release schedules, early access and members-only content.

**Early access and members-only entries**
- **Unpublished until public.** An early-access entry stays *scheduled* for its public release, and a members-only entry stays a *draft* with its own `members_only` ticked. Neither reaches listings, feeds, search, the REST API or structured data ([§7.1](#71-early-access-and-supporter-only-content)). Only an entry's own flag gates a draft: a series-wide flag would expose every unfinished draft in the series, so the series has none.
- **The window.** In `content:afterSchedule` the plugin sets `early_access_at = scheduledAt − early_access_days`, taking the days from the entry's series. It writes with the flat form `ctx.content.update(collection, id, { early_access_at })` (`{ data: {...} }` throws), which lands in the draft revision that core publishes on schedule (V11). A date an editor typed is kept; a reschedule recomputes only the plugin's own value. Series settings come from a KV cache refreshed when a series is published and on a miss, because `ctx.content.get()` looks entries up by ID only.
- **A `windows` index in plugin storage**, one document per entry, kept current by the content hooks (`afterSchedule`, `afterSave`, `afterUnschedule`, `afterPublish`, `afterUnpublish`, `afterRestore`, `afterDelete`). It's needed because, for unpublished entries, the content table keeps the values the entry was created with, so a field filter on `early_access_at` can't find what is open. Publishing or trashing keeps a dormant record, so an old early-access link redirects to the public page. Each window records `openAt`: its `earlyAccessAt`, or the time it was stored if that was later, and an entry that stays open keeps its first `openAt`.
- **`rebuild`** (admin) stores windows for entries scheduled before the plugin was installed, and recomputes the plugin's dates after a series' `early_access_days` changes, about six entries a call. A window is stored before the entry's `early_access_at` is written and remembers the value it replaces, so a call cut short at any step is safe to repeat.

**Trusted read path.** Hub-only routes (`permission: "plugins:manage"`) that readers can't call. Site code calls them in-process through `locals.emdash.handlePluginApiRoute`, or `withEmDashRuntime()` on anonymous requests, whose `locals.emdash` lacks it (P29):
- **`gated/entry`** re-checks the live row and, once the window is open, returns the entry with its latest data: `draftRevisionId ? (await getRevision(draftRevisionId)).data : item.data` (`content:revisions:read`, V6), because `get()` returns the create-time data of unpublished entries. Before the window opens it answers `not-yet` with no title or slug.
- **`gated/list`** lists what is open now, filtered by collection and series and ordered by `openAt`, newest first, without content.
- **`gated/opened`** lists early-access windows that opened in a time range, for supporter emails ([§7.1](#71-early-access-and-supporter-only-content)).

The hub routes answer with titles, which supporter feeds and emails need. The `/astro` helpers are **safe by default**:
- **`getEarlyEntry()`** calls the site's `canRead(tier)` and returns content only in an `open` result; the types make reading a title in any other state an error. An entry that isn't open yet, one `canRead` refuses and a slug that doesn't exist all give the same empty `locked` answer, so the site renders one page with one status and a guessed slug (slugs are usually made from titles) can't confirm that an unpublished entry exists.
- **`listEarlyAccess()`** takes the same `canRead` and names only the entries it allows; the rest come back `locked`, for a count.

**Schedules, slots and hiatus.** These live on the series entry, so editors change them in the admin.
- **`release_schedule`**, such as "Mon, Thu 09:00 America/New_York". Time zones go through `Intl`, including daylight-saving gaps (moved forward) and repeats (the first one); a schedule without a zone uses the `timeZone` setting.
- **`slots/reserve`** (admin) holds up to 12 free release times, for 30 minutes by default, in a `slots` collection keyed `<collection>:<series>:<time>`. `compareAndSet` creates a hold and `updateIf` takes over an expired one, so concurrent reservations can't collide. Scheduling an entry at a held time ends that hold, and `slots/release` lets go of the rest.
- **Hiatus** (`on_hiatus`, `hiatus_until`, `hiatus_note`). With an end date, reservations start after it; an open-ended hiatus refuses them.
- **Buffer alerts.** An hourly cron task (`buffer-check`) counts each scheduled series' queue. Series below `bufferThreshold` that aren't on hiatus are listed in one email to `alertEmail` (`ctx.email`), at most once a day per series; one KV document records who was alerted. With more series than one run can count, runs take them in turn. The admin `overview` shows the same report.
- **The public `status` route** gives times only (schedule, hiatus, next release), never what is scheduled. It caches answers for a minute and doesn't remember unknown series. A series that isn't published answers `found: false`, and the site-wide next release counts only published series' entries.
- **Scheduled entries are read by series, soonest first.** `slots/reserve`, `status` and the buffer counts filter on the indexed series field (`fieldFilters`) and order by `scheduledAt`, so a long queue elsewhere can't hide a series' entries. Without the index they read every series soonest first and trust only what they read.

**Bridge-call budgets.** Every handler wraps `ctx` in a meter that counts its bridge calls (P26), and loops stop with two calls to spare: `rebuild` returns `next`, `slots/reserve` returns fewer slots with `complete: false` (and the token of every hold it wrote, even after an error), and `status` says `incomplete`. Budget tests run every route, hook and cron task at its worst case against a counting context.

**The plugin never changes an entry's status.** It only writes `early_access_at`; scheduling and publishing stay with editors and core.

### 5.4 `emdash-payments` (standard plugin)

**Status:** built in phase 2, not on npm yet (version 0.0.0, private; the first release will be 0.1.0). Tested against sample Stripe, Patreon and Ko-fi payloads and fake provider APIs in the EmDash test runtime (sandboxed), in the demo site's smoke test and leak suite, and in a browser on the demo site. No real Stripe, Patreon or Ko-fi account has been connected yet. The demo site uses it for `/support`, `/account/membership`, `/account/emails/confirm`, `/feed/supporters.xml` and supporter-only comments. The [package README](../packages/payments/README.md) documents its settings, routes, components and limits, and [§9](#9-payments-design) the design.

**Purpose.** Brings money in and decides access, for any site.

**Providers.** v1 supports Stripe, Patreon and Ko-fi. Polar, Paddle, Memberful and Buy Me a Coffee come later. Lemon Squeezy is skipped because it shuts down on 2027-03-31.

**What it does**
- **Stripe:** subscriptions through Checkout (`checkout/create`), tips (`checkout/tip`) and purchases (`checkout/product`), also for guests (`checkout/guest`); the customer portal; refunds and disputes that revoke access.
- **Patreon:** memberships from webhooks and a nightly reconcile. **Ko-fi:** donations, memberships, shop orders and commissions from webhooks.
- **Access:** one decision for every page (`access/check`, `getAccess()`, `tierCheck()` for `emdash-releases`), by user ID, then by proven and linked emails ([§8](#8-identity-and-access-model)). Tiers map provider prices and tiers to a rank; products map one-off items to a slug.
- **Readers' own data:** linked emails confirmed by email, supporter-email preferences, a private feed token, and the hub-only `account/export` and `account/purge` for `emdash-readers`.
- **Supporters:** the hub-only `supporters/list` for supporter emails, a public `supporters/wall` of Ko-fi donations marked public, and an optional supporter-only comment rule.
- **Admin:** Block Kit pages, a dashboard widget and access granted by hand.

**Routes** (all under `/_emdash/api/plugins/mm-payments/`; the README lists their inputs and answers):

| Access | Routes |
|---|---|
| Public | `webhooks/stripe`, `webhooks/patreon`, `webhooks/kofi` (raw body, signed or token-checked), `checkout/guest` (rate limited, optional Turnstile), `supporters/wall` (cached for 5 minutes) |
| Private (`content:read`), the signed-in reader only | `checkout/create`, `checkout/tip`, `checkout/product` (bound to the reader through `client_reference_id`), `portal`, `access/me`, `emails/link`, `emails/confirm`, `emails/unlink`, `emails/list`, `emails/preferences`, `feeds/token`, `feeds/revoke` |
| Hub-only (`plugins:manage`), called by site code in-process | `access/check`, `feeds/verify`, `supporters/list`, `checkout/options`, `comments/rule`, `account/export`, `account/purge` |
| Administrators (`plugins:manage`) | `tiers/list`, `tiers/save`, `tiers/delete`, `products/list`, `products/save`, `products/delete`, `grants/list`, `grants/revoke`, `grants/manual`, `grants/clear-revocation`, `events`, `patreon/campaigns`, `patreon/sync`, `patreon/renew`, `overview`, `admin` (the Block Kit pages and widget) |

**Other pieces**
- **Hook.** An optional `comment:beforeCreate` rule limits commenting on chosen collections to supporters (P75). It needs the `users:read` capability.
- **Cron.** `sweep` (hourly at :20: expired grants, rate limits and tombstones), `patreon-reconcile` (nightly at 03:15, continued by `patreon-reconcile-next`), `stats` (hourly at :40, continued by `stats-next`), and the one-shot `patreon-connection` after the Patreon connection breaks or works again.
- **Admin.** Block Kit pages: Payments overview and setup, Tiers, Products, Supporters (with grants and a reader view), Orders, Linked emails and the Webhook log, in a `Payments` sidebar group, plus a "Supporters" dashboard widget (memberships per tier and known recurring revenue).
- **`/astro`.** `getAccess()`, `tierCheck()`, `getTiers()`, `getCheckoutOptions()`, `getCommentRule()`, `getSupporterWall()`, `getMyAccess()`, `getLinkedEmails()`, the feed helpers `verifyFeedToken()`, `feedTokenFrom()` and `privateFeedHeaders()`, and `noStore()`. `./astro/ui` exports the components' DOM-free logic (`callRoute`, `startCheckout`, `signInUrl`, …) for sites' own components.
- **Components** (`components/*.astro`, TypeScript source, styled by `--mm-payments-*` custom properties): `SupportButton`, `BuyButton`, `TipJar`, `SupportLinks` and `Locked` hold nothing personal (the click asks the server), so they're safe on cached pages; `Memberships`, `LinkedEmails`, `PrivateFeed` and `EmailConfirm` render the reader's own data and belong on uncached pages.

### 5.5 `emdash-readers` (native: auth provider + Astro integration + middleware)

**Status:** built in phase 2, not on npm yet (version 0.0.0, private; the first release will be 0.1.0). It needs EmDash 1.7.0 or later. The demo site uses all of it. Checked on the demo's dev server by `e2e/readers-e2e.mjs` (108 checks) and `e2e/account-e2e.mjs` (58 checks), by the leak suite, and on the built site by the smoke test. The [package README](../packages/readers/README.md) documents setup, settings, options, pages, routes and limits.

**Purpose.** Public reader accounts that are real EmDash users with the **Subscriber** role. Comments, `Astro.locals.user` and private plugin routes work for them natively.

**Three parts to register.** `readers()` returns:
- **a native settings plugin** (`mm-readers`) with the admin settings: the sign-up policy, allowed domains, invited addresses, Turnstile keys and the site-wide email cap. The sign-in routes read them in-process through two hub-only routes, and the Turnstile secret never leaves the plugin;
- **the auth provider** (`AuthProviderDescriptor`, verified locally in V4) with the `send` and `verify` routes under `/_emdash/api/auth/readers/`;
- **the Astro integration**, which injects the pages. Auth-provider routes never get `locals.user` (P46), so everything that needs the signed-in reader is an injected Astro route.

The package is compiled with `tsc`, not bundled, so the toolkit is a regular dependency (P16 is about plugin-cli builds). The plugin and provider run in-process only.

**Sign-in**
- **Magic links.** The send route answers before it looks the address up, with one message for every address (P20). The email links to `/sign-in?token=`, which shows a confirm button instead of signing in on `GET`, so mail scanners can't use tokens up. The confirm page names the account (the address the link went to) and, when another reader is signed in in that browser, says the link signs them out there, against forwarded links. A used, expired or refused link shows why. Pages whose URL carries a token send `Referrer-Policy: strict-origin`: the token never leaves in a `Referer`, and the browser still sends the page's origin with the confirm button's form post, which EmDash's origin check requires (with `no-referrer`, browsers send `Origin: null` and every confirmation was refused).
- **Sign-up policies:** open, invite-only (existing accounts plus an invite list in the settings, because EmDash's own invites end in passkey registration) or allowed domains. A reader who follows a link has proven they control the address.
- **Tokens** live in auth-provider storage (`getAuthProviderStorage`), not core's token tables, which core's own sign-up verification route would accept. They're 256 random bits stored as a hash, single-use, 15 minutes. Each carries a keyed hash of its address (`emailHash`, with the site's salt) and the account ID, both declared as indexes; only new-account links keep the address. Expired tokens and rate-limit windows are pruned after every sign-in, on 5% of sends and by the plugin's hourly `prune` cron task, which reaches auth-provider storage through `withEmDashRuntime` (the settings route schedules it on sites activated before it existed, P60). EmDash creates no SQL indexes for auth-provider storage (P150), so these queries scan the provider's token rows.
- **Sessions** start with `await session.regenerate()`, then `session.set("user", { id })`, as core's own sign-ins do since 1.7.0 (P19). This is an undocumented convention (core's `startUserSession` is internal), so the tests pin it against each EmDash release.
- **Staff get no reader link.** Contributors and above sign in through the admin. Verify checks the role again after loading or creating the account, so a link doesn't sign in to an account promoted since, nor to a staff account created since for a new-account link's address.
- **Rate limits** are 3 links per address per 15 minutes and 20 per client network per hour (IPv6 by /64), counted under salted hashes in auth-provider storage, plus a site-wide cap on sign-in emails (`signInEmailsPerHour`, default 100). A `+tag` counts as the plain address for the per-address limit. The client IP comes from Cloudflare's headers or EmDash's trusted proxy headers; without either there's no per-client limit, as in core, and the site-wide cap is the backstop. Optional Turnstile on the form. Core's rate limiter is internal, so the package has its own.
- **The settings fail closed.** The sign-in routes never fall back to the `readers()` options, which would drop the invite list, the allowed domains and Turnstile. When `handlePluginApiRoute` answers `NOT_FOUND` (the plugin is disabled or was never registered, P29), reader sign-in is **off**: `/sign-in` says so, and send and verify answer `403 SIGN_IN_OFF`. Any other failure refuses that request with `503 SIGN_IN_UNAVAILABLE`. Verify checks before using the link up, so the link works later. Account pages, export, deletion, sign-out and the guard don't read the settings and keep working for signed-in readers.
- **Email.** It needs an EmDash email provider: the SMTP built-in or an `email:deliver` provider plugin. Without one, the sign-in page says so and the send route answers `503 EMAIL_NOT_CONFIGURED`. Sites whose admin signs in through an external provider such as Cloudflare Access get `400 NOT_SUPPORTED` on auth-provider routes (P20), so reader sign-in only works on sites with EmDash's own sign-in.

**Pages.** `/sign-in`, `/sign-in/check-email`, `/account`, `/account/name`, `/sign-out`, `/account/export`, `/account/delete` and `/account/deleted`, all `private, no-store`. They render in the site's layout when `readers({ layout })` names one. A site page at the same path replaces the injected one (the integration skips paths the site already has); the package's components (`AccountShell`, `SignInForm`, `DeleteAccount`, …) let a site's own page reuse the pieces.

**Display names.** EmDash's `CommentForm` needs a name (P76), so readers created without one couldn't comment. The confirm page of a link that creates the account asks for an optional name (only that page knows the account is new, after the link was followed); the account page's "Display name" section (`POST /account/name`, same-origin, 10 changes an hour) sets, changes or removes it through the auth adapter's `updateUser`. Names are trimmed with whitespace collapsed, 1–50 code points, with no control, line-break or invisible formatting characters and nothing email-shaped. Names copying staff aren't blocked (EmDash marks every account's comment alike; admins rename accounts). `needsDisplayName()` and `DisplayNamePrompt` replace the form for nameless readers, and `/browser` wraps EmDash's `GET /_emdash/api/auth/me` for client-side checks. Staff are left alone.

**`readerGuard()`.** A middleware helper that the site calls from `src/middleware.ts`, which runs after EmDash's auth. It answers `403` to readers (any role below Contributor), by session or bearer token, on `/_emdash/api/media*`, `/_emdash/api/mcp*` and `/_emdash/admin*` (P9, D16). Media files (`/_emdash/api/media/file/*`) stay open: they're public by key for everyone, and pages embed them.

**Account export and deletion.** The site lists the plugins that hold reader data as **purge targets**, in the order deletion runs:

```js
readers({ purgeTargets: ["mm-bookmarks", "mm-notify", "mm-payments"] })
```

Each target implements the hub-only `account/export` and `account/purge` routes in one shared shape (D21).
- **Export** (`POST /account/export`, five an hour) downloads JSON: the account record, the reader's comments (read from `_emdash_comments`, without IP hashes) and each target's `account/export`. A missing or failing target is listed, not fatal.
- **Deletion** is confirmed by an emailed link to `/account/delete?token=` (a deletion token in the sign-in token store under its own `delete:` prefix: hashed, single-use, 15 minutes), with a confirm button that works in any browser. Confirming purges the targets in `purgeTargets` order with `{ userId, email }`, retrying `incomplete` up to 20 times and stopping at the first failure, with no rollback; the failure page offers a retry with a fresh token. Targets whose purge can't be undone outside the site go last: payments cancels Stripe subscriptions. Targets are called in-process, through `withEmDashRuntime` when the confirming browser isn't signed in.
- **The user is deleted** with the auth adapter's `deleteUser()` (P22), only after every purge succeeded, and after the account's other tokens (by account ID and by address hash, so a new-account link sent before the account existed can't create it again). The foreign keys delete passkeys, tokens (bearer tokens stop working), OAuth accounts and edit locks, and unlink comments. The confirming browser's session is destroyed; other sessions stop signing in because the user is gone. Staff can't delete themselves here.
- **What stays:** comments (unlinked, under the name and address given; the pages say so, since comments can't be deleted through the plugin API), Patreon memberships (managed on Patreon; the pages say so when `mm-payments` is a target), and anonymous rate-limit counters.

**Later.** "Sign in with Patreon" (OAuth), which would link a reader's Patreon membership.

### 5.6 `emdash-bookmarks` (standard plugin)

**Status:** built in phase 2, not on npm yet (version 0.0.0, private; the first release will be 0.1.0). Used by the demo site (episode pages, `/library`) and the webcomic template. See the [package README](../packages/bookmarks/README.md).

**Purpose.** Per-reader bookmarks, reading progress ("continue reading") and follows, stored in plugin storage and keyed by user ID.

- **Storage.** `bookmarks` (one per reader and entry), `progress` (one per reader and series, or per entry outside a series; the series comes from the entry's own `series` field), `follows` (a series in a collection, or a whole collection) and `readers` (one per reader, with their counts). Every query filters on `userId` through a composite index (`[userId, createdAt]`, `[userId, collection, createdAt]`, `[userId, updatedAt]`).
- **Published entries only.** Writes check the entry with `ctx.content.get()` and refuse anything not `published` with the same `not-found` as an unknown ID. A series or collection can be followed once it has a published entry (one indexed `ctx.content.list()`). Early-access entries can be bookmarked once they're public.
- **Caps** (500 bookmarks, progress in 100 series and 100 follows by default; settings) are counts in the reader's `readers` document, changed only by guarded `updateIf` deltas. A write stores first (`compareAndSet`) and then counts, deleting again when full, so a half-finished request leaves the count low, never high; reaching a cap recounts the reader's documents and corrects the count.
- **Reader routes are all `POST`** with `permission: "content:read"`, and use `routeCtx.user` only. Components call them with `X-EmDash-Request: 1`. A `state` route answers a page's bookmarks, follows and progress in one call.
- **Guests.** A framework-free browser module (`/browser`, plain JS) asks the server whether the visitor is signed in (a 401 means guest), so entry pages stay cacheable. Guest data is versioned JSON in `localStorage`, capped in the browser, and merged into the account after sign-in six items per request, to stay inside a sandboxed request's 30 bridge calls. The `merge` route checks every item, keeps the newer progress, respects the caps and is idempotent.
- **`/astro` helpers** call the reader routes in-process with `locals.emdash.handlePluginApiRoute(…, locals.user)` (P29) and resolve entries with `getEmDashEntry`, so unpublished entries drop out.
- **`account/export` and `account/purge`** (hub-only) follow the purge-target shape (D21). `email` is ignored, since data is keyed by user ID. A purge that runs out of its call budget answers `{ ok: false, error: "incomplete" }`; calling it again finishes the job.

### 5.7 `emdash-notify` (standard plugin)

**Status:** on npm (0.1.0 on 2 December 2026, 0.2.0 the same day with sending through the site's own email), used by the demo site and the webcomic template (`/subscribe`). See the [package README](../packages/notify/README.md). **0.3.0 is next** (built in phase 2): supporter emails (the hub-only `supporters/queue` and `supporters/task` routes, a `supporters` cron task and scope, `sendSupporterEmails()` in `/astro` and the `supporterEmails()` task plugin; see [§7.1](#71-early-access-and-supporter-only-content)), `account/export` and the purge-target shape for `account/purge` (D21), and the fixes from the phase 2 review.

**Purpose.** "Email me when there's a new entry," for everything, one collection, or one series.

**Routes**
- **Subscription routes (public, token-based):** `subscribe`, `confirm` (double opt-in), `manage`, and `unsubscribe` (RFC 8058 one-click on POST; GET redirects to the site's manage page so link scanners can't unsubscribe anyone). Site pages call them in-process through the `/astro` helpers (`locals.emdash.handlePublicPluginApiRoute`), so they work as plain HTML forms.
- **Email-provider webhooks:** Resend's `email.bounced` (permanent) and `email.complained`, verified with Svix signatures.
- **Hub-only, for site code:** `supporters/queue` (one message to up to 50 supporters, at most once per address and per site user) and `supporters/task` (the supporter-email task's lease and progress).
- **Admin:** `stats`, `export`, `account/export`, `account/purge`. The account routes find a reader's data by the account email and, for supporter records and waiting supporter emails of their other addresses, by a keyed hash of the user ID stored when site code queued them; purging keeps a keyed hash of each address that had opted out, bounced or complained (`suppressions`), so an address that comes back through payments isn't emailed again.

**Tokens.** A link token is `<subscription id>.<HMAC>` under a key the plugin creates once in KV. Nothing secret is stored per subscription, and unsubscribe links never expire.

**Sending a notification**
1. **`content:afterPublish`** runs at a low `priority` number, so it runs early. It queues a notice with `compareAndSet("<collection>:<entryId>")`, so republishing never sends twice, and only when:
   - `publishedAt` is within the last N hours, so importing or republishing a back catalogue doesn't send a mass email;
   - the collection is configured to notify.
2. **A cron job (`drain`, every minute) sends the queue** in batches of 100 through Resend's batch API over `ctx.http`. Without a Resend key it sends through the site's own email (`ctx.email`, capability `email:send`: EmDash's built-in SMTP sender or an email provider plugin), one email at a time with its place saved before each (a run cut off during a send skips that reader rather than emailing them twice), and without `List-Unsubscribe` headers or bounce webhooks (EmDash's messages carry no custom headers). Added in 0.2.0.
   - **Resend** is the default and first adapter (D19). Postmark, Brevo, Amazon SES and Mailgun can follow later behind the same interface.
   - The provider's API carries `List-Unsubscribe` and `List-Unsubscribe-Post`, which `ctx.email` can't set.
   - Each batch has an idempotency key (`notice/<id>/<batch>`), saved with the batch's last reader before the request. A retry sends exactly those readers again under that key, so Resend never double-sends, and a 409 `invalid_idempotent_request` on a retry whose readers changed (someone unsubscribed) counts as sent.
   - Each run counts its bridge calls (a metered `ctx`) and plans for 28 of the 30 (P4), keeping the calls it needs to save its place: up to six Resend batches, or about ten emails through `ctx.email`. Runs that send don't prune.
   - Subscriptions are read ordered by email, so a reader with several matching subscriptions gets one email.
   - Before sending, the drain checks that the entry is still published, and drops a notice older than the recency window.
3. **Later:** a reconciliation cron for entries that were never notified, and optional Discord webhook posts.

### 5.8 `emdash-engagement` (standard plugin)

**Status:** on npm (0.1.0 on 2 December 2026, now 0.1.1), used by the demo site (episode pages) and the webcomic template (comic pages). See the [package README](../packages/engagement/README.md).

**Purpose.** Likes, views and top lists, with a read-through funnel in phase 3.

- **Visitor ID.** `HMAC(ip + user agent, daily salt)`, with the salt replaced each UTC day and the old one discarded. Bots are filtered by user agent.
- **Counters.** Updated with `updateIf`, per entry for all time and for the current ISO week, so "popular this week" is one indexed query. Weekly counters older than eight weeks are deleted.
- **Likes** are deduplicated per visitor, entry and day on the server, and remembered in the browser.
- **Public routes** (`view`, `like`, cacheable `counts` and `top`) are called from client JS by the `Engagement.astro` component, so pages stay cacheable. Server code reads top lists in-process through the `/astro` helpers.
- **"Of the day" picks** (a random entry per day) don't need counters: templates use the series helpers.

### 5.9 `emdash-feeds` (library)

**Status:** on npm (0.1.0, 2 December 2026), used by the demo site (`/episodes/feed.xml`, `/episodes/feed.json`) and the webcomic template (`/feed.xml`, `/<series>/feed.xml`). See the [package README](../packages/feeds/README.md).

**Purpose.** RSS 2.0, Atom and JSON Feed builders for template endpoints. The template queries entries and maps them to feed items; the library renders, escapes and serves them.

- **Feeds.** Site-wide, per series and per chapter: the same builder with a different query.
- **Images.** Includes image enclosures and `media:content` thumbnails.
- **Published entries only.** Templates build feeds from `getEmDashCollection`, which returns published entries.
- **Private supporter feeds** (optional) use a token-bearing URL per reader, built by a site endpoint (the demo's `/feed/supporters.xml?token=…`):
  1. The endpoint is anonymous (feed readers never sign in), so the `/astro` helpers reach the plugins through `withEmDashRuntime`.
  2. `verifyFeedToken()` calls `payments` `feeds/verify`, which checks the token and the reader's access live.
  3. `listEarlyAccess()` (over `releases` `gated/list`) lists the open entries, naming only those the token's reader may read.
  4. It responds with `Cache-Control: private, no-store` (`privateFeedHeaders()`), and the same 404 for every failure.

### 5.10 Later packages

| Package | Kind | Purpose |
|---|---|---|
| `emdash-syndicate` | standard plugin | Posts to Bluesky and Mastodon on release (deduplicated per entry) and resurfaces archive entries. Evaluate the first-party AT Protocol plugin first. |
| `emdash-transcripts` | standard plugin | Community transcripts for any media field. A public submission route uses Turnstile, a moderation queue (Block Kit) reviews them, and approval writes the transcript into the entry and re-publishes it through `content:publish`. |
| `emdash-protected-media` | native package | Private R2/S3 bucket with signed, expiring URLs served through an Astro route. |
| `emdash-storefront` | standard plugin | Product catalog and delivery. Purchases and product grants stay in `payments`, and the site decides access. |
| `emdash-activitypub` | native package + Astro integration | WebFinger, NodeInfo, actor and outbox. These need root paths, so the site wires them. |

---

## 6. Content profiles

A **content profile** is a seed fragment that a package ships: the fields it expects on a site's collections. The site template merges profiles into its `seed/seed.json` at build time, alongside its own fields. Plugin settings then point at those fields.

**Reserved names.** Profile field names must avoid the slugs that EmDash reserves:
- `id`, `slug`, `status`
- `author_id`, `primary_byline_id`
- `created_at`, `updated_at`, `published_at`, `scheduled_at`, `deleted_at`
- `version`, `live_revision_id`, `draft_revision_id`
- `terms`, `bylines`, `byline`

A seed that uses one is rejected at setup. The toolkit's `findReservedSlugs()` catches them earlier, and `planMigration()` refuses them.

### 6.1 Serial profile (`emdash-series`)

**`series` collection.** title, slug, synopsis (Portable Text), square and tall covers, hero image, `series_status` (ongoing, complete or hiatus), and indexed `sort_order`.

**`chapters` collection.** title, slug, indexed `series` (string), indexed `number` (integer), cover, summary, and an optional `part` (string, for book → chapter grouping).

**Installment fields:**

| Field | Type | Notes |
|---|---|---|
| `series` | string, **indexed**, required | Series slug. It's indexed because plugins can't see references or filter on taxonomies. |
| `chapter` | string, **indexed** | Chapter slug. Unique within a series. |
| `number` | integer, **indexed** | Filled in automatically. Navigation and ordering use it. |

### 6.2 Release profile (`emdash-releases`)

`@matterandmotion/emdash-releases/profile` exports `releaseProfile()` (and `SERIES_FIELDS`, `INSTALLMENT_FIELDS`) in the toolkit's `CollectionDefinition` shape.

**Series fields:**

| Field | Type | Notes |
|---|---|---|
| `early_access_days` | integer (0–366) | Days of early access before release; 0 or empty means none. |
| `early_access_tier` | string | The tier needed for the series' early access. |
| `release_schedule` | string | Posting days and time, such as `Mon, Thu 09:00 America/New_York`. Optional. |
| `on_hiatus` | boolean | Pauses slot reservations and buffer alerts. |
| `hiatus_until` | datetime | When the hiatus ends. Optional. |
| `hiatus_note` | string | Shown to readers during the hiatus. Optional. |

A series-wide `members_only` was dropped ([§5.3](#53-emdash-releases-standard-plugin)).

**Installment fields:**

| Field | Type | Notes |
|---|---|---|
| `early_access_at` | datetime, **indexed** | When supporters can read a still-unpublished entry. Filled in when the entry is scheduled; editable. |
| `access_tier` | string | Overrides the series tier. For a members-only entry, it's the tier needed permanently. |
| `members_only` | boolean | The entry never publishes and is always served through the gated path. |

The plugin also reads the installment's series field (setting `seriesField`, default `series`), which `emdash-series`' profile indexes; reading scheduled entries by series needs that index.

### 6.3 Versioning and migrations

- **Seeds only apply once.** The default `onConflict: "skip"` won't add fields to an existing collection.
- **Declared requirements.** Each package declares the fields it requires. The toolkit's migration engine adds whatever is missing through the schema REST API (`schema:manage` token). It never deletes or renames anything automatically.
- **Site kits run the engine** through their own CLI, for example `emdash-webcomic-cli migrate`.
- **Plugins re-check on activation** and list anything missing on their setup page.
- **Breaking profile changes** require a major version and a migration note.

---

## 7. Cooperation flows

### 7.1 Early access and supporter-only content

**The model.** Early-access entries stay **scheduled** for their public release time, and members-only entries stay **drafts**. Because neither is published, they don't appear in:
- the REST API for Subscribers;
- core search;
- sitemaps, feeds, listings or `nav`;
- Open Graph and JSON-LD.

Supporters reach these entries only through a site route that is always `no-store`, by convention `/early/...`. The page asks `releases` first, and asks `payments` only about an entry that is open:

```mermaid
sequenceDiagram
  actor Reader
  participant Page as Site route /early/...
  participant Rel as emdash-releases (hub)
  participant Pay as emdash-payments (hub)

  Reader->>Page: GET /early/<slug>
  Page->>Page: Cache-Control: private, no-store (always)
  Page->>Rel: getEarlyEntry → gated/entry { collection, slug }
  alt released
    Rel-->>Page: released + public URL
    Page-->>Reader: 302 to the public page
  else not open yet, or no such entry
    Rel-->>Page: not-yet / not-found
    Page-->>Reader: one "for supporters" page (locked)
  else open
    Rel-->>Page: entry + latest draft revision, tier
    Page->>Pay: canRead(tier) = tierCheck → access/check { userId, email, tier }
    alt not signed in, or not entitled
      Page-->>Reader: the same locked page, with sign-in or support links
    else entitled
      Page-->>Reader: full page
    end
  end
```

The locked page is the same for every reason, with one status and nothing about the entry (no title, tier, series or dates), so a guessed slug can't confirm that an unpublished entry exists. A signed-out reader costs no `access/check` call: `tierCheck()` answers no straight away.

**Release.** At the scheduled time, core publishes the entry. From then on:
- it appears at its public URL, and the early route redirects there;
- `notify` reacts to the publish;
- public listings show nothing until release.

**Supporters' pages and feeds.** `listEarlyAccess()` (over `gated/list`) gives a supporters' page or private feed the open entries a reader may read, with titles and slugs only for those `canRead` allows. The demo site's `/feed/supporters.xml?token=…` checks the token with `payments`' `feeds/verify` (through `verifyFeedToken()`, whose `canRead` uses the tiers the token's reader holds now), lists the entries with `listEarlyAccess()`, and answers `private, no-store`, with the same 404 for every failure.

**Telling supporters.** When an entry opens to supporters early, the holders of its tier get one email: its title and a link to the early route, nothing of the entry itself. No plugin calls another (P2), so trusted site code joins three hub-only routes in-process, through `sendSupporterEmails()` from `emdash-notify/astro`:

```mermaid
sequenceDiagram
  participant Task as Site task (every 5 min)
  participant Not as emdash-notify (hub)
  participant Rel as emdash-releases (hub)
  participant Pay as emdash-payments (hub)

  Task->>Not: supporters/task take (lease, watermark)
  Task->>Rel: gated/opened { since, until }
  Rel-->>Task: entries opened, with tier (no content)
  loop each entry, 50 memberships a page
    Task->>Pay: supporters/list { tier, cursor }
    Pay-->>Task: addresses and user IDs (opted-out readers left out)
    Task->>Not: supporters/queue { message, recipients }
    Task->>Not: supporters/task save (progress)
  end
  Task->>Not: supporters/task save, release (new watermark)
  Note over Not: the supporters cron task sends the queue each minute
```

- **Opened, not just due.** A window's `openAt` is its `earlyAccessAt`, or the time it was stored if that was later (an entry scheduled with its early access already running), so the time-range read misses neither. `gated/opened` reads up to a minute behind now, so a window being written isn't skipped, and re-checks each entry's row.
- **At most once.** The watermark and the run's progress live in notify under a lease, so runs never overlap and a run cut short continues. Notify keeps one delivery per (entry, address) and per (entry, user), keyed by hashes, so a repeated run or a reader with two payment addresses still gets one email. The first run only records the time, so turning this on never emails about entries that opened before. A Resend batch is keyed by its deliveries, marked with that key before the request, and retried alone under it.
- **Its own scope.** Each supporter address gets a `supporters` subscription record in notify: stopping supporter emails (manage page, `List-Unsubscribe`) is separate from the public announcements, and payments' `emails/preferences` opt-out is honoured before the list reaches notify. Addresses never leave the server except to the email provider, and a delivery forgets its address once sent.
- **Running it.** The `supporterEmails()` plugin (native, from `emdash-notify/supporters`) runs the task on EmDash's own cron, on Node and on Cloudflare. On Cloudflare a site can instead extend `EmDashWorker` and run `sendSupporterEmails()` from its own Cron Trigger (P21), which keeps the work out of EmDash's cron run; the demo site does that, and uses the plugin on Node. Members-only drafts aren't announced (a draft can be marked before it's finished).

### 7.2 Becoming a supporter with Stripe

```mermaid
sequenceDiagram
  actor Reader
  participant Comp as SupportButton (browser)
  participant Pay as emdash-payments
  participant Stripe

  Reader->>Comp: choose tier "Supporter"
  Comp->>Pay: POST checkout/create {tier} (private, session)
  Pay->>Stripe: Checkout Session (client_reference_id = userId; the reader's customer, or customer_email)
  Pay-->>Comp: { url }
  Comp->>Stripe: browser redirect to Checkout
  Stripe->>Pay: webhook (raw bytes) → verify signature → event "received"
  Pay->>Stripe: re-read the subscription (expand customer)
  Pay->>Pay: customer stripe:cus_… (userId, email) → grant stripe:sub_… (prices, period) → event "applied"
  Reader->>Pay: access/me, or the site's getAccess() → grants by userId, then proven and linked emails
```

- **Guests** use `checkout/guest` (public, rate limited, optional Turnstile); they're matched to an account later by email.
- **Tips and purchases** use `checkout/tip` and `checkout/product` (Checkout `mode=payment`); a purchase writes an order and a product grant, a tip an order only.
- **Managing the subscription** goes through Stripe's customer portal (`portal`), opened only for the customer linked to the reader.
- **Refunds and disputes** revoke the grant behind the payment ([§9.2](#92-ledger-plugin-storage)).

### 7.3 Patreon and Ko-fi

**Patreon**
- **Webhooks.** Any `members:*` trigger, verified with HMAC-MD5 through the toolkit's pure-JS MD5, re-reads the member from API v2 (`currently_entitled_tiers`), so a late or repeated delivery can't roll anything back.
- **Nightly reconcile.** A cron task pages through the campaign's members (100 a page, up to five pages a run), keeps its cursor in KV, and continues a minute later through a one-shot task until the pass ends. It creates only grants that give access and closes those of patrons who left or stopped paying. `patreon/sync` (admin) starts a pass at once, for the first import.
- **Matching.** Members are matched by email: the account email or a linked email the reader confirmed. "Sign in with Patreon" comes later.
- **Tokens.** The creator access token expires (about a month). With the client ID and secret and both creator tokens pasted, the plugin renews it: in the nightly check when under 7 days remain, and at most once per request after a 401. The pair lives in one record with a lease and a revision ([§9.2](#92-ledger-plugin-storage), "Patreon token renewal"). With only the access token, it's used as pasted, as before.
- **A broken connection** (Patreon refuses to renew the token, or refuses it for the nightly check's member read after one renewal) emails the creator at most once a day (`alertEmail`), shows on the overview and the Supporters widget, and starts a **hold**: Patreon grants valid when it broke keep giving access for up to 14 days, or until the first full nightly check after the fix. Pasting new values fixes it; the plugin then unpauses the webhook if Patreon paused it.

**Ko-fi**
- **Webhooks.** Form-encoded, with a `verification_token` compared in constant time. They cover donations, commissions, memberships and shop orders.
- **Memberships** give access for a month after each payment plus a grace period. Ko-fi has no read API, cancellations or refund events: memberships lapse, and refunds are revoked by hand.
- **Shop orders** become product grants; **donations** marked public can appear on the supporters wall.

### 7.4 Reader sign-in and library

1. A reader enters their email on `/sign-in`; the page answers the same for every address.
2. The `emdash-readers` provider emails a link. Following it opens a confirm button; confirming signs the reader in, creating a **Subscriber** first if the sign-up policy allows (and asking for an optional display name).
3. `Astro.locals.user` is then set on every page.
4. `emdash-bookmarks` components call private routes that receive `ctx.user`. Guest bookmarks kept in the browser merge into the account.
5. `payments` `access/me` and the site's `getAccess()` resolve grants by **user ID first** ([§8](#8-identity-and-access-model)).

---

## 8. Identity and access model

- **Readers** are core EmDash **users** with the **Subscriber** role, created by the `emdash-readers` auth provider. Comments, `Astro.locals.user` and private plugin routes all work for them natively.

**Reader guard**
- Subscribers hold `content:read` and `media:read` by default. A Subscriber can also approve an OAuth device-flow code and mint a `content:read media:read` **bearer token**.
- Without a guard, a Subscriber's session or token can list the whole media library, including images of unpublished entries, and open the admin (V7, V12).
- The site calls `readerGuard()` from `emdash-readers` in its `src/middleware.ts`. It blocks readers from the media API, MCP and the admin, for both **sessions and bearer tokens**, since bearer auth also sets `locals.user` on the API (P46).
- With the guard on, the leak suite finds **no leaks**: six identities (anonymous, anonymous with the edit-mode cookie, a Subscriber's session and bearer token, a supporter's session and bearer token) each get 0 leaks in about 320 probes on the demo site, in CI (V12).
- `/_emdash/api/content*` stays open to readers, because it only returns **published** entries and supporter-only entries are never published.

**How a payment is linked to a reader**
1. **By user ID.** A checkout started while signed in carries `client_reference_id = userId`, and the customer is stored with that user.
2. **By proven email.** Plugins can't see `emailVerified`, so the site passes the account email in hub calls. It's proven by construction for magic-link readers.
3. **By linked email.** A reader who paid from another address (Patreon, Ko-fi, guest checkout) links it from their account page. `payments` emails a confirmation link to that address; the site's confirm page (`/account/emails/confirm`) has a button that calls `emails/confirm`, which works only for the account that asked. Confirmed addresses count like the account email.
4. **By hand.** An admin can grant a tier or product to a user ID or an address (`grants/manual`).

A customer found only by email counts only when it isn't linked to another user.

**Gating**
- **Content** is gated in site routes (`getAccess()`, `tierCheck()`) or hub-only plugin routes. A **public** plugin route never decides access.
- **Comments** are gated by the optional `payments` rule (`comment:beforeCreate`), which pages can read with `getCommentRule()` to show the right form.
- **Feeds** are gated by a token per reader, which they can rotate or revoke; `feeds/verify` checks access live on every request.

**Caching**
- Every response that varies by reader, or must not be shared, sends `Cache-Control: private, no-store`.
- Public pages are cached. Signed-in readers also get the cached public HTML, which is correct because it's public. Confirmed on Cloudflare (V5): signed-in renders are never stored, but once an anonymous copy is cached, signed-in requests receive that copy (P84). So any page that personalises on `locals.user` must not be cached at all, and must send `no-store`.
- Personal touches load client-side (bookmarks, the comment form's state, the signed-in check through `/_emdash/api/auth/me`).

---

## 9. Payments design

This is `emdash-payments` as built in phase 2. Where it departs from the first design, the reason is given in place.

### 9.1 Why one plugin owns money and access

Plugin storage is private, and cross-plugin calls only happen from trusted site code. If payments and access were separate plugins, the site would have to broker data between them on every access check. So `emdash-payments` owns the whole path from payment to grant.

It stays modular **inside**, at the library level:
- provider adapters: `src/providers/{stripe,patreon,kofi}.ts` (signatures, payload parsing and API calls), with the syncing in `stripe-sync.ts`, `patreon-sync.ts` and `kofi-sync.ts`;
- the ledger: `src/ledger.ts` (customers, grants, guarded writes), `orders.ts`, `tiers.ts`, `products.ts`, `manual.ts`;
- access rules: `src/access.ts` (`decideAccess`, `isActive`) and `context.ts` (`readerLedger`).

Adding Polar or Paddle means adding one adapter and one sync file.

### 9.2 Ledger (plugin storage)

| Collection | Key | Indexes | Contents |
|---|---|---|---|
| `events` | `<provider>:<event id>` | state, receivedAt, (state, receivedAt), (provider, receivedAt), (provider, state, receivedAt) | `state` (`received` → `applied` or `ignored`), type, the object ID and a note; no personal data; deleted after 90 days |
| `customers` | `<provider>:<customer id>` (`stripe:cus_…`, `patreon:<user id>`, `kofi:<email hash>`, `manual:…`) | userId, email, (provider, userId), (provider, email) | email, userId when known |
| `grants` | `<provider>:<id>` (`stripe:sub_…`, `stripe:pi_…`, `patreon:<member id>`, `kofi:…`, `manual:…`) | customer, status, (status, validUntil), revokedAt, (status, createdAt), (provider, status, createdAt) | kind (`membership` / `product`), the provider refs paid for, status, `validUntil`, provider status and period, `sourceUpdatedAt`, optional `revokedReason`/`revokedAt` |
| `orders` | `<provider>:<payment id>` (`stripe:pi_…`, `stripe:cs_…`, `kofi:<transaction id>`) | customer, email, paidAt, (visibility, paidAt), (kind, paidAt), (status, paidAt) | one-off payments: amount, currency, kind, status, amount refunded, refs, customer, user, email, `visibility`; anonymised totals after a purge |
| `tiers` | slug | rank | name, rank, description, refs (`stripe:price_…`, `patreon:<tier id>`, `kofi:<tier name>`), Stripe price amounts |
| `products` | slug | — | name, refs (`stripe:price_…`, `kofi:shop:<code>`) |
| `linked_emails` | SHA-256 of the address | userId, requestedBy, (status, expiresAt) | pending or confirmed link of an extra address to a user |
| `preferences` | user ID | email | supporter-email opt-out |
| `feed_tokens` | user ID | tokenHash | the reader's private feed token |
| `tombstones` | `purged:…` / `revoked:…` | expiresAt | what a purge keeps, with no personal data |
| `connections` | `patreon` | — | the creator's Patreon token pair (encrypted), a keyed hash of the pasted values, the renewal state (`ok` / `refreshing` / `needs_reconnect`, lease, revision, expiry, last error) and a broken connection's hold; no personal data, so purges and exports skip it |
| `limits` | hashed key | expiresAt | rate-limit windows |

**What changed from the first design, and why**
- **Customers are keyed by provider customer ID**, not by an email hash, with indexed `userId` and `email` fields. Provider IDs are stable while emails change, and two webhooks for the same customer still land on the same key. Writes merge field by field (`updateIf` with an existing-document guard, then `compareAndSet`), so an event that doesn't know the user never erases a link another event wrote.
- **One grant per subscription or purchase, and no `subscriptions` collection.** A grant records the provider *refs* paid for (`stripe:price_…`, `patreon:<tier id>`, …), not a tier. Tiers and products map refs to access at check time, so changing a tier's prices applies to existing supporters at once. A ref belongs to one tier or one product, never both (`tiers/save` and `products/save` check each other).
- **Products are their own small collection** (slug → refs), checked with `access/check { product }` and `getAccess(Astro, { product })`, rather than one-time prices in `tiers`: products have no rank, and a page asks for one by slug.
- **`feed_tokens` is keyed by user ID** (one token per reader) and indexed by the token's SHA-256, not keyed by the token.
- **`visibility` is a string** (`public` only for Ko-fi donations marked public), because boolean `where` values aren't safe to rely on across D1 and Postgres.
- Open-ended grants (manual grants without an end) store `validUntil` `9999-12-31T23:59:59.999Z`, because queries for current grants compare `validUntil` with now and a null never matches (P30).

**Write rules**
- **Events are recorded with `compareAndSet`** before anything else, so a redelivery finds its record ([§9.3](#93-webhook-processing)).
- **Grant writes check `sourceUpdatedAt`** with `updateIf`, so events that arrive out of order never overwrite newer state. For Stripe it's the time of the re-read; for Ko-fi the payment's own timestamp.
- **Orders are written insert-if-absent**, so a payment counts once whatever is redelivered.
- **Revocations are sticky.** Provider syncs never write `revokedReason`/`revokedAt` (`grantChanges` strips them); only an admin clears them (`grants/clear-revocation`).

**Access decision** (`readerLedger` + `decideAccess`)
1. Gather the reader's customers: by user ID, then by the proven account email and confirmed linked emails. A customer found by email counts only when it isn't linked to another user.
2. Take their current grants (status `active`, `validUntil > now`, not revoked). Customers are paged 100 a call and grants read by lists of at most 50 customers (P43), newest first, within a budget of 10 reads; the answer says whether everything was read.
3. Map the grants' refs to tiers and products, and compare the highest tier rank with the required rank (`minRank` 1 means any tier; an unknown tier can't be met).

#### Stripe
- **Requests pin** Stripe API version `2025-03-31.basil` (periods per subscription item). Webhook payloads are read only for stable fields, in any version. Signatures are `t=…,v1=…` HMAC-SHA256 over the raw body.
- **Every subscription and invoice event re-reads the subscription** (`GET /v1/subscriptions/:id?expand[0]=customer`), and the grant write is guarded by the time of that read, so late and out-of-order events can't roll state back. A subscription that gives no access and that the ledger doesn't have writes nothing (no customer, no grant).
- **Access windows:** active and trialing subscriptions give access to the period end plus two days for the renewal to arrive (exactly the period end when cancelled at period end); `past_due` gives `graceDays` (default 3) from the start of the unpaid period; any other status ends access.
- **Checkouts** (`checkout/create`, `checkout/tip`, `checkout/product`) set `client_reference_id` to the user and reuse the reader's own customer: the one linked to the user ID, else one with the account email linked to nobody, never one found only through a linked email (a checkout on it would tie it to this user for good). `access/me` adds `managedElsewhere` for memberships paid through another address, and the portal opens only for the reader's own customer.
- **One-off checkouts** use `mode=payment` with `customer_creation=always` (or the reader's customer), so every purchase and tip has a customer the ledger can match. Tips use `price_data` (settings `tipMin`, `tipMax`, `tipPresets`; `submit_type=donate`) and an optional message (500 characters, kept on the order, never public). `checkout.session.completed` and `checkout.session.async_payment_succeeded` re-read the session (`expand[]=line_items&expand[]=payment_intent.latest_charge`); an `unpaid` session waits for the async event. A purchase's grant (`stripe:pi_…`) records the prices bought and has no end date unless every price has `access_days` metadata. Subscription renewals aren't orders.
- **Guest checkout** (`checkout/guest`, public) starts a tier, product or tip checkout with no user. It reads a site-wide counter first (`guestCheckoutsPerHour`, default 30, 0 = off; refusing `busy` without writing), then checks Turnstile when a secret is set, then a per-network limit (5 an hour, keyed by an HMAC of the client's network from `routeCtx.requestMeta.ip`, P44, IPv6 by /64), then counts the request site-wide. Guests are matched later by email.
- **Tier prices.** `tiers/save` reads new Stripe prices (up to 12 a save, in parallel) and stores their amount, currency and interval on the tier, for the widget's revenue figure. Unknown and one-time prices are refused.

#### Refunds and disputes
- `charge.refunded` (full) and `charge.dispute.created` mark the order (partial refunds only mark it) and revoke the grant behind the payment: the product grant keyed by the payment intent, or, for an invoice payment, the subscription's grant. With the pinned API version, Charge and PaymentIntent no longer carry `invoice`, so the path is charge (or dispute) → `payment_intent` → `GET /v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_…&expand[]=data.invoice` → the invoice's subscription. Payloads from endpoints on older versions carry `charge.invoice`.
- A revocation for a subscription not stored yet writes a revoked stub, so the subscription stays revoked when it arrives. The plugin's own one-off checkouts set `payment_intent_data.metadata.kind`, which Stripe copies to the Charge, so a refund or dispute that overtakes its checkout answers 500 and Stripe retries until the order exists. Refunds of payments the plugin didn't make are ignored.
- Revoking access never cancels a Stripe subscription; admins decide that in Stripe.

#### Patreon
- **Webhooks** (`webhooks/patreon`) check `X-Patreon-Signature`, the hex HMAC-MD5 of the raw body keyed with the webhook secret, with the toolkit's pure-JS MD5 and constant-time compare (P11). Patreon sends no event ID, so a delivery is recorded as `patreon:<first 32 hex digits of SHA-256(trigger + "\n" + raw body)>`; Patreon's retries resend the same body and find the same record. Any `members:*` trigger re-reads the member (`GET /api/oauth2/v2/members/{id}` with `currently_entitled_tiers`, `user` and `campaign`); a 404 ends the stored grant. Other triggers are recorded as ignored.
- **Customers** are `patreon:<user id>` with the member's email (which needs `campaigns.members[email]`, which a creator's own token has) and no user ID; they match readers by email only. **Grants** are `patreon:<member id>` with refs `patreon:<tier id>` from `currently_entitled_tiers`. Validity comes from `patron_status`, `last_charge_status`, `next_charge_date` (or the last charge date plus `pledge_cadence` months) and `graceDays`; the README has the table. Undated active memberships (gifts, trials) get 35 days from the read, renewed by the reconcile. Free members leave no records.
- **Nightly reconcile** (`15 3 * * *`): each run reads up to five pages of `GET /campaigns/{id}/members` (100 a page), keeps its cursor and its position within a page in KV, and schedules a one-shot continuation a minute later until the pass ends (15 minutes after a retryable Patreon error; the next night after any other). A run plans for 26 bridge calls, including the token record and a renewal when one is due; writes happen only for grants that change, so the first import writes about 15 new patrons a run. It creates only grants that give access, so a campaign's past patrons aren't copied in, and it closes grants of patrons who left or stopped paying. A member missing from the list entirely keeps access only until the validity computed from its last read.
- **Settings:** `patreonClientId`, `patreonClientSecret`, `patreonAccessToken`, `patreonRefreshToken` and `patreonWebhookSecret` (all but the client ID secrets), `patreonCampaignId`, and `alertEmail`; `patreon/campaigns` lists the token's campaign IDs.

#### Patreon token renewal
Patreon's refresh tokens are single use: each renewal (a form-encoded `POST /api/oauth2/token` with `grant_type=refresh_token`, the refresh token, the client ID and secret) returns a new pair, and the old refresh token stops working. So a renewal must never run twice at once, and the new pair must be saved before anything else (`src/patreon-auth.ts`, `src/patreon-record.ts`).
- **One record**, `connections/patreon`: the pair in use, encrypted with AES-GCM under a key derived (HKDF-SHA256) from the client secret, since settings secrets are encrypted and renewed tokens shouldn't sit in the clear; an HMAC of the four pasted values keyed with the client secret; `revision`, `state` (`ok`, `refreshing`, `needs_reconnect`), a lease (`leaseId`, `leaseUntil`, two minutes), `recovery`, `expiresAt`, the last renewal, attempt and error, and Patreon's `retry_after_seconds`.
- **Pasting wins.** Different pasted values are written as a new revision (clearing `needs_reconnect`) and renewed at once, by whichever run reads the record first (a delivery, the nightly check, the overview, **Renew now**). The same values saved again change nothing.
- **When.** The nightly check renews when under 7 days remain (or the expiry is unknown). After a 401 from the API a request re-reads the record (another run may have renewed), renews at most once (not within 10 minutes of the last attempt), and retries once. **Renew now** (`patreon/renew`) skips the expiry and the cooldown, not the lease.
- **Lease.** A run takes the lease with `updateIf(where revision)`, setting `refreshing`; a run that loses keeps using the current token and reports no failure. A lease that lapsed while `refreshing` gets one recovery attempt; a second lost lease means `needs_reconnect`, since Patreon may have spent the refresh token.
- **Saving.** Straight after Patreon answers, one `updateIf(where revision and leaseId)` writes the new pair, the expiry, `ok` and the cleared error; the write is retried once (and re-read after a failed one), never the exchange. A pair that can't be saved is used for that request only, and logged.
- **Errors.** A 400 or 401 from the token endpoint is terminal: `needs_reconnect`, a break, no renewals until new values are pasted. A 429 (waiting `retry_after_seconds`), a 5xx or a network error keeps the state; the next nightly check (or a 401 after the cooldown) tries again. Token-endpoint bodies and the tokens are never logged or returned; admin responses carry the state only.
- **Breaks and the hold** (`src/patreon-hold.ts`). A break starts at `needs_reconnect` or when the nightly check's member read is refused (401 or 403) after the one renewal allowed (or with no renewal possible); 429s, 5xx and network errors don't start one (the check retries in 15 minutes, and every grant has a renewal margin). It records `brokenAt` and `holdUntil` (14 days later); a new break during an open or fixed one keeps both. It's fixed by a successful renewal (`needs_reconnect`) or member read (refused), which schedules `patreon-connection` (unpause the webhook through `GET`/`PATCH /api/oauth2/v2/webhooks` when this client made it, and start a full pass); the hold ends when a pass that started after the fix finishes, or at `holdUntil`. While broken, `patreon-connection` sends the day's alert (claimed in the record, so once a day).
- **What the hold does.** Access checks (`readerLedger` in `access` mode) give held Patreon grants (active, not revoked, created before the break, valid at the break) the hold's end as `validUntil`; the stored grant is unchanged. They read the record only when a reader has a Patreon grant past its end still marked active, and keep the hold in memory for a minute (refreshed by the plugin's own writes). The sweep reads the record once and closes Patreon grants only if they ended before the break. Lists and counts show stored validity.

#### Ko-fi
- **Webhooks** (`webhooks/kofi`, public raw route): the form field `data` holds the JSON, and `verification_token` is compared in constant time with the `kofiVerificationToken` secret (503 until set, 401 when wrong, nothing stored). Deliveries are recorded once by `message_id`, payments once by `kofi_transaction_id`.
- **Customers** are `kofi:<first 32 hex of SHA-256(email)>`. Donations and commissions become orders; shop orders become orders plus a product grant with refs `kofi:shop:<direct_link_code>`; membership payments write `kofi:member-<email hash>` grants with refs `kofi:<tier name>` (normalised), valid to one month after the payment plus `graceDays`, written with the payment's timestamp as `sourceUpdatedAt`, so a late older payment never rolls a membership back.
- Ko-fi has no read API, no cancellations and no refund events: memberships lapse, and refunds are revoked by hand. Ko-fi resends a delivery that isn't answered 200, so a failure (500, the event left `received`) is applied on a retry.

#### Linked emails and preferences
- A request (`emails/link`, `content:read`) writes a `pending` document and emails a link to the site page `linkConfirmPath` (default `/account/emails/confirm?token=…`) through `ctx.email`. The token is `<email key>.<expiry>.<HMAC over key, expiry and the requesting user ID>` under a random KV key, valid 24 hours, so it names neither the user nor the address and works only for the account that asked. The page confirms with a button calling `emails/confirm` (a private route, so a plain link click can't do it and mail scanners can't confirm).
- An address already confirmed for any account gets the same `{ ok: true }` and no email. Requests are limited to 5 an hour per account (answered before anything that depends on the address) and 3 emails an hour per address (silently).
- `emails/preferences` stores a reader's opt-out of supporter emails (`preferences`, keyed by user ID with the account email).

#### Supporters
- **`supporters/list`** (hub-only) pages through current grants, 50 a page (one `in` query of a page's addresses, P43), keeps those whose refs give the tier or a higher one, resolves each customer's user (directly, through a confirmed linked email, or for manual grants by user ID through `ctx.users.get`, at most 12 a call), and leaves out revoked grants and readers who opted out, by user or by email. The `supporterEmails` setting (default on) can turn it off.
- **`supporters/wall`** (public, cached 5 minutes) lists public Ko-fi donations' names and messages when `supporterWall` is on.

#### Manual grants
- `grants/manual` (and the Supporters admin page) grant a tier or product by hand to a user ID (customer `manual:user-<id>`) or an address (`manual:email-<first 32 hex of SHA-256(email)>`, matched like a patron). The grant `manual:<customer id>.tier-<slug>` or `.product-<slug>` carries the ref `tier:<slug>` or `product:<slug>`, read directly by `tiersOf`/`productsOf` (provider refs never start with those). Granting the same thing again replaces it and clears a revocation. `endsOn` (`YYYY-MM-DD`) gives access to the end of that day, UTC; a note and the granting admin's ID are kept.

#### Supporter-only comments
- Settings `supporterCommentCollections` (collection slugs) and `supporterCommentTier` (a slug; empty means any tier). The `comment:beforeCreate` hook (`errorPolicy: "abort"`, so a listed collection never fails open, P75) refuses anonymous comments there, lets Contributors and above through (role from `ctx.users.get`, hence `users:read`), and checks everyone else like `access/check`. Returning `false` makes EmDash answer `403 COMMENT_REJECTED`, which `CommentForm` shows.
- No settings-change hook exists (P75), so the rule is kept in module memory for 30 s (per process, or per sandbox isolate): a comment on an unlisted collection costs no bridge calls once cached. `getCommentRule()` (hub-only `comments/rule`) gives pages the same rule: `{ supportersOnly, tier, minRank }`, matching `decideAccess`.

#### Private feed tokens
- `feeds/token` creates (or with `rotate`, replaces) a reader's token: 32 random bytes as lowercase base32, stored as is under the user ID so the account page can show the URL again (it guards entries kept in the same database, so a hash would protect nothing against a database reader, and show-once would break every feed reader each time). Lookups go by the SHA-256 index, then a constant-time compare. `feeds/revoke` deletes it.
- `feeds/verify` (hub-only) `{ token, tier?, product? }` → `{ ok, userId, tiers, products, readableTiers }`, with access checked live and the same `{ ok: false }` for every failure.

#### Account export and purge
- **`account/export`** (hub-only) returns the reader's customers, memberships, orders, linked emails, preferences, manual-grant notes and whether a feed token exists, in the purge-target shape (D21). It reads within a budget and adds `truncated: true` when it couldn't read everything.
- **`account/purge`** runs in steps that each finish before the next: cancel live Stripe subscriptions and delete the grants; anonymise orders (found by customer and by proven address, even when the customer is gone) into totals under random `anon:<hex>` keys (amount, currency, kind, status, amount refunded and the day only), deleting before writing so a failure loses totals rather than keeping personal data; delete customers; delete linked emails, preferences and the feed token. Customers and linked emails go late because they're how a retry finds the rest. Each call stays within 26 bridge calls and answers `{ ok: false, error: "incomplete", deleted }` when a step can't finish; the next call carries on (`emdash-readers` retries up to 20 times). A failed cancellation answers `stripe-error`. With live Stripe grants but no Stripe key it answers `not-configured`, so deletion stops rather than leave a subscription running.
- **`tombstones`** is what a purge keeps, with no personal data: `purged:<SHA-256 of stripe:cus_…>` for each deleted Stripe customer (one year), which `saveCustomer` checks, so a later Stripe event for that customer (its own cancellation, a late renewal) writes no user ID or email back; and `revoked:<SHA-256 of the grant key>` → reason and time (three years) for each deleted revoked grant, re-applied when a provider creates that grant again. Manual grants leave none. The hourly sweep prunes expired tombstones.
- Patreon memberships aren't cancelled: a patron's Patreon records come back on the next webhook or reconcile while they're still a patron, unlinked from any account.

#### Admin pages
- **Block Kit**, no React (D30): seven `admin.pages` (`/overview`, `/tiers`, `/products`, `/supporters`, `/orders`, `/linked-emails`, `/webhooks`, in a `Payments` sidebar group) and one widget (`supporters`), all answered by the private `admin` route (`src/admin-ui.ts`, pages in `src/pages/`). Pages are stateless: each answer is the whole page, rebuilt from what the interaction carries (filter values, a button's `value`, a table cursor that also carries the filters). Forms get a fresh `block_id` per render; no repeaters in forms (P25). Block Kit types are written out in `src/ui.ts`; the sandboxed test host validates every response (§12).
- **The widget** counts current grants per tier (active and renewing memberships, and Stripe list prices per month by currency) in passes of ten pages of 100 a run, kept in KV, from the `stats` cron task, continued a minute later until done; it counts inline the first time and on **Count again**. Patreon, Ko-fi, manual and unread prices are counted as unpriced. EmDash doesn't filter plugin pages or dashboard widgets by role (P167), so Editors see the Payments folder and the card but get "Plugin error (403)" inside them. Accepted for now: the `admin` route keeps `plugins:manage` rather than moving the role check into the plugin, and we plan to ask EmDash for a `minRole` on plugin pages and widgets.

#### Bridge calls
Every route, webhook, cron task and admin action is counted at its worst case in `tests/routes-budget.test.ts`, `tests/admin-budget.test.ts` and `tests/review-fixes.test.ts`, normally and with every first conditional write lost to a concurrent writer. The largest: the nightly Patreon check 29 (with a token renewal, 28; counted in `tests/budget.test.ts` against a limit of 30), the sweep 25, one `account/purge` call 23 (150 orders, 60 customers and 120 grants), saving a tier with 20 new prices 17, a Stripe purchase webhook 15, a Patreon delivery that renews the token after a 401 and retries 15 (13 with the token as pasted), `checkout/guest` 13, `feeds/verify` 8 and a supporter-only comment up to 7. A renewal costs at most 6 calls (lease, exchange, two saves and a re-read, then a log line or the follow-up task), and a request makes at most one.

### 9.3 Webhook processing

1. **Verify** the signature (Stripe, Patreon) or token (Ko-fi) over the raw bytes. A failure answers 400 or 401 and stores nothing; a plugin that isn't set up answers 503.
2. **Record the event** with `compareAndSet(<provider>:<event id>, { state: "received" })` (Patreon: a hash of the trigger and body; Ko-fi: `message_id`). If it already exists:
   - with state **applied** or **ignored**, return 200;
   - with state **received**, it's a retry after a failure, so continue.
3. **Apply the event.** Re-read from the provider where there is an API (Stripe subscriptions and sessions, Patreon members), then write the customer, the order and the grant.
4. **Mark it** `applied` (or `ignored`) with `updateIf(state == "received")`, then return 200.

**Failures** return 5xx, with the event left `received`, so the provider retries. A 503 `STORAGE_INDEXES_NOT_READY` (P23) comes before the plugin runs and records nothing. Events are deleted after 90 days by the sweep.

**Cost.** Measured on Workers Paid (V2): a sandboxed Stripe-style webhook used 8 bridge calls (9 with a re-fetch), a median of about 1 ms CPU, and a median of about 0.55 s wall time. Each bridge call is a ~60 ms D1 round trip. Stripe allows 20 s. The heaviest built webhook, a Stripe purchase, uses 15 calls at its worst case.

### 9.4 Secrets and configuration

- **Secrets.** These are all `type: "secret"` settings, AES-GCM encrypted and shown only as "set" or "not set" (P18):
  - the Stripe **restricted** key (write on Checkout Sessions, Customer portal and Subscriptions; read on Customers, Prices, PaymentIntents, Charges and Invoices; the README lists them) and the webhook signing secret;
  - the Patreon client secret, creator access and refresh tokens, and webhook secret (the renewed pair is kept encrypted in plugin storage, under a key derived from the client secret; the client ID is a plain setting);
  - the Ko-fi verification token;
  - the Turnstile secret key for guest checkout.
- **`allowedHosts`:** `api.stripe.com`, `www.patreon.com` and `challenges.cloudflare.com` (Turnstile). Ko-fi needs no API calls.
- **Capabilities:** `network:request`, `email:send` (linked-email confirmations and the broken-Patreon alert) and `users:read` (the comment rule's role check and supporter emails for manual grants).
- **Tiers and products** are set up in the admin, mapping each provider's price, tier or shop item IDs.
- **Page addresses** `patreonPageUrl` and `kofiPageUrl` (`https://` only, checked in code, P130) are public through `checkout/options` for the `SupportLinks` component.

### 9.5 Lifecycle

| Event | Handling |
|---|---|
| **Stripe**: subscription created, renewed or updated | Re-read the subscription, then write the grant (guarded by the read time) |
| **Stripe**: cancellation | Valid until the end of the paid period |
| **Stripe**: refund or chargeback | Mark the order and revoke the grant behind the payment (sticky until an admin clears it) |
| **Stripe**: failed payment | `past_due`: `graceDays` from the start of the unpaid period, then no access |
| **Stripe**: one-off checkout completed | Order, plus a product grant for a purchase |
| **Patreon**: any `members:*` trigger | Re-read the member, then write or end the grant; confirmed by the nightly reconcile |
| **Ko-fi**: donation or commission | Order, plus an optional supporters-wall entry for a public donation |
| **Ko-fi**: membership payment | Grant for one month plus grace |
| **Ko-fi**: shop order | Order plus product grant |
| `account/purge` | Cancel live Stripe subscriptions, delete grants, anonymise orders, delete customers, linked emails, preferences and the feed token; keep tombstones without personal data |

---

## 10. Deployment targets

| | **Cloudflare Workers Paid** (primary) | **Node, self-hosted** |
|---|---|---|
| Database | D1 | SQLite / libSQL (Postgres untested) |
| Standard plugins | in-process by default (D6); sandbox supported | in-process by default; workerd sandbox supported |
| Native packages | in-process | in-process |
| Cron | `* * * * *` Cron Trigger | in-process timer |
| Email | provider over HTTP for bulk; SMTP or Cloudflare Email for transactional | SMTP or provider |
| Caching | `cacheCloudflare()` route cache | none, or a CDN in front |
| Workers Free | best-effort, unsupported (V1); no sandbox | — |
| Site URL | set `EMDASH_SITE_URL` (or `siteUrl`) as a Worker var; without it there are no image transforms or srcsets (V3) | set `EMDASH_SITE_URL` |
| Secrets | set `EMDASH_ENCRYPTION_KEY` as a Worker secret before saving any secret setting (P18) | set `EMDASH_ENCRYPTION_KEY` |

**D6: why in-process by default.** In-process plugins have no 50 ms CPU or 30-call limits and need no `LOADER` binding, and they behave the same on Node and Cloudflare. The 5 s hook timeout still applies.

**Sandboxed mode is still covered.** Every standard plugin is also **tested sandboxed** in CI and **published to the registry**, so it behaves the same when someone installs a single plugin from the admin.

---

## 11. Repository layout, tooling and releases

```
emdash-plugins/
├─ packages/
│  ├─ plugin-toolkit/     @matterandmotion/emdash-plugin-toolkit
│  ├─ series/             @matterandmotion/emdash-series
│  ├─ releases/           @matterandmotion/emdash-releases
│  ├─ payments/           @matterandmotion/emdash-payments
│  ├─ readers/            @matterandmotion/emdash-readers
│  ├─ bookmarks/          @matterandmotion/emdash-bookmarks
│  ├─ notify/             @matterandmotion/emdash-notify
│  ├─ engagement/         @matterandmotion/emdash-engagement
│  └─ feeds/              @matterandmotion/emdash-feeds
├─ fixtures/
│  └─ demo-site/          neutral EmDash site (blog + serial) that installs the packages with no site kit
├─ tools/
│  └─ astro-check/        astro check for every .astro file, with its own TypeScript 6 (not published)
├─ e2e/                   Playwright tests against the fixture site
├─ docs/                  architecture.md, package guides
├─ .changeset/            independent versioning
└─ .github/workflows/     CI
```

**Tooling**
- pnpm 11 workspaces, TypeScript 7 (strict, `exactOptionalPropertyTypes`), Node ≥ 22.16.
- Biome formats and lints code and JSON. Markdown is left as written.
- `.astro` files (the demo site, and the components and pages packages ship as source) are type-checked by `@astrojs/check` in `tools/astro-check`, which `pnpm typecheck` runs. It installs TypeScript 6 for that check alone: Astro's language server is built on TypeScript's JavaScript API, which TypeScript 7's native compiler doesn't ship yet.
- Builds use `@emdash-cms/plugin-cli` for standard plugins and plain `tsc` for libraries. Native packages get a bundler only if one turns out to be needed.
- Tests use vitest with `@emdash-cms/plugin-test` (runtime tests run the plugin sandboxed in workerd), plus Node scripts against the demo site in `e2e/` (no browser driver).

**CI**
Built (`.github/workflows/ci.yml`, on every push to `main` and every pull request):
1. Lint (Biome) and the **neutrality check** (no package depends on, or mentions, a site kit or a vertical).
2. Build, typecheck (`astro check` included) and tests, one package at a time (`pnpm test`); runtime tests run each plugin **sandboxed** under workerd.
3. **Smoke test** of the demo site's Node build (`pnpm smoke`): setup seed and public pages on a fresh SQLite database, with every plugin **in-process**.
4. **Leak suite** (`pnpm leaks`, `e2e/leak-suite.mjs`) on the same build: six identities, anonymous to supporter, confirm that no scheduled or members-only entry, image or field is reachable through REST, search, taxonomies, menus, feeds, sitemaps, pages and their JSON-LD, the media API, MCP or the `/early` pages without access (V12).
5. **Preview builds** through pkg.pr.new for pull requests (when the repository variable `PKG_PR_NEW` is `true`).

Run by hand: `e2e/readers-e2e.mjs`, `e2e/account-e2e.mjs` and `e2e/supporter-emails-e2e.mjs` against the demo's dev server (they read emails from the dev console, P24). Not built yet: a compatibility run against the latest EmDash minor (Renovate opens the upgrade pull requests, and CI runs on them), and a **Cloudflare preview** run, on demand and nightly once an account token is configured.

**Releases**
- Changesets versions each package independently. On every push to `main`, `.github/workflows/release.yml` opens or updates a "Version packages" pull request, or, once that is merged, publishes the new versions to npm with **trusted publishing** (OIDC) and provenance. Trusted publishing only works for a package that already exists on npm, so a package's first release is published by hand (a short-lived token or `npm stage publish`), and its trusted publisher is added just before its next release.
- Packages that aren't ready stay `"private": true` at version 0.0.0, because the release workflow publishes every non-private package whose version isn't on npm yet (a new one fails with `E404`, since it has no trusted publisher).
- Standard plugins will also go to the EmDash registry once the publisher identity (a DID) exists; `emdash-plugin.jsonc` holds a placeholder until then.
- Every PR publishes **preview builds** through pkg.pr.new, so site kits can test unreleased changes before they ship.

**Working with site kits**
- `emdash-webcomic-kit` depends on **published** versions and moves forward with Renovate.
- **Unpublished packages.** While a package isn't on npm, the kit's work branch installs it from `pnpm pack` tarballs vendored into the template (`pnpm vendor:plugins` in the kit), and switches to the npm version once it's published. Pull requests here also get pkg.pr.new preview builds.
- **Local development.** Check out both repos side by side (`~/…/emdash-plugins`, `~/…/emdash-webcomic-kit`).
- **Breaking changes** ship with a changeset and a migration note, and the kit picks them up in a dedicated PR.

---

## 12. Conventions

**Naming**
- Packages: `@matterandmotion/emdash-<name>`.
- Plugin IDs for config installs: `mm-<name>`, for example `/_emdash/api/plugins/mm-payments/webhooks/stripe`.
- Registry installs get an `r_…` ID, which the `/astro` helpers resolve. Use **one install path per site**.

**Compatibility.** Each package declares `peerDependencies: { emdash: "^1.6.0" }` and manifest `requires: { "env:emdash": ">=1.6.0" }`; `emdash-readers`, which relies on 1.7.0 behaviour (P19, P20), declares `^1.7.0` (and `@emdash-cms/auth` `^1.7.0`). The range is widened only after CI passes, and its floor is raised only when a package starts to need a newer EmDash.

**Settings.** camelCase keys. Defaults also live in code, because EmDash returns nothing for a setting until the form is saved. Secrets always use `type: "secret"`. Every collection, field or taxonomy reference is a setting whose default matches the content profile.

**Hooks**
- Each hook does small, bounded work, and sets `timeout` when it should give up before the 5 s default.
- A `content:beforeSave` hook that can reject saves keeps `errorPolicy: "abort"` and catches its own other errors (P14).
- After-hooks use `errorPolicy: "continue"`.
- Publish reactions are deduplicated by entry ID.
- Status changes only go through `content:publish`.
- `ctx.content.update(collection, id, { field: value })` takes fields at the top level; `{ data: {...} }` throws. On collections with revisions, `update()` and later reads of unpublished entries go through the draft revision.

**Installs.** One install path per plugin per site. EmDash silently accepts the same plugin in both `plugins: []` and `sandboxed: []`.

**Routes**
- Public routes validate their input. Public routes that write rate-limit by hashed IP; read-only ones are made cacheable instead.
- Routes that answer 400 or 404 use `response: "raw"` (P15).
- Private routes ask for the least permission they need.
- Hub-only routes require `plugins:manage`.
- Webhook routes declare `request: { body: "bytes", headers: [...] }`.

**Block Kit admin pages** (standard plugins; first built in `emdash-payments`)
- Declare `admin.pages` (`path` like `/tiers`, `label`, optional `icon` and `group`) and `admin.widgets` (`id`, `title`, `size`) in `emdash-plugin.jsonc`, and add a private `admin` route (POST, JSON in and out; plugin-cli refuses a public or raw one). Pages are served at `/_emdash/admin/plugins/<id><path>`; a shared `group` makes a sidebar folder. The admin falls back to Block Kit for any plugin page without a React component, in-process or sandboxed.
- The admin posts `{ type: "page_load", page }`, `{ type: "block_action", page, action_id, block_id?, value? }` or `{ type: "form_submit", page, action_id, block_id?, values }` (widgets use `page: "widget:<id>"`) and replaces the whole page with the answer `{ blocks, toast? }`. A table's "Load more" sends only `{ cursor, sort }`, so cursors carry any filters; a button's `value` can be any JSON.
- Sandboxed responses are validated by the host (`INVALID_BLOCK_RESPONSE` on any error: unknown types, a `select` without options or with an `initial_value` that isn't one, links to undeclared pages, more than 256 KiB, 2,000 nodes or 1,000 items in an array); in-process ones are not, so test through the sandboxed test host (`host.admin.loadPage`, `act`, `submit`, `loadWidget`).
- Forms keep their own state per `block_id`: give a form a new `block_id` to reset it. Inputs other than in forms fire a `block_action` on change or blur. Texts are plain (no markdown or links); use `link` elements. The widget ignores `toast`.

**Packaging.** Plugin packages list the toolkit and other shared libraries as devDependencies, so the plugin build bundles them (P16).

**Crypto.** Always use the toolkit: WebCrypto HMAC-SHA256, pure-JS MD5 and constant-time compare. Never `node:*`, and never `subtle.timingSafeEqual`.

**Data**
- Plugins that store per-reader data have hub-only `account/export` and `account/purge` routes in the shared shape (D21).
- An admin JSON export of everything (`emdash-notify` and `emdash-engagement` have one) and an optional uninstall cleanup are goals, not built in every plugin yet.

**Accessibility and i18n.** Components meet WCAG 2.2 AA. Strings are translatable.

**Docs.** Each package README covers:
- what it does and how to install it;
- settings, routes (with access level) and hooks;
- data stored, purge behaviour and limits.

READMEs stay neutral and don't mention any particular kind of site.

---

## 13. Roadmap

The phases follow the product roadmap of the first site kit, [`emdash-webcomic-kit`](https://github.com/matterandmotion/emdash-webcomic-kit/blob/main/docs/architecture.md#8-roadmap).

| Phase | Packages | Done when |
|---|---|---|
| **0. Foundations** | Repo, CI (including the neutrality check), `emdash-plugin-toolkit`, the fixture site, the leak-suite harness, preview releases, and the verification spikes in §14 | Spikes answered; fixture site runs on Node and Workers Paid |
| **1** (done, 4 December 2026) | `emdash-series` (built), `emdash-feeds` (built), `emdash-notify` (Resend or the site's own email, built), `emdash-engagement` (built) | Published and used by the webcomic kit's phase 1 |
| **2** (built 5 December 2026) | `emdash-readers`, `emdash-bookmarks`, `emdash-releases`, `emdash-payments` (built, not published yet), supporter emails in `emdash-notify` | Early access works end to end with Stripe and Patreon on Cloudflare, and the leak suite passes. The leak suite passes in CI (V12); the Stripe, Patreon and Cloudflare checks need the site owner's accounts (V16–V18) |
| **3** | `emdash-syndicate`, `emdash-transcripts`, the engagement funnel, `emdash-protected-media` if needed, `emdash-storefront` | 1.0 of the shared packages |
| **4** | `emdash-activitypub` | — |

---

## 14. Verification backlog

| # | Question | How |
|---|---|---|
| V1 | ~~Does stock EmDash run on Workers Free?~~ **Done 2026-11-30.** Yes, at low volume. All 95 invocations succeeded. Page views had a median of 12 ms CPU (max 59 ms), setup seed requests took 169–313 ms and cron took 29 ms. All of this is outside the documented 10 ms limit. | Stock template on a Free test account |
| V2 | ~~Sandbox headroom on Workers Paid~~ **Done.** The 30-call limit is exact. The CPU kill came at about 2 s, not 50 ms. A webhook took 8–9 calls, about 1 ms CPU and about 0.55 s wall. A hub call gets a fresh 30-call budget, so 3 × 29 calls in one request worked. A cron tick took 15–40 ms CPU. | Preview deploy + wrangler tail |
| V4 | ~~Reader auth provider~~ **Done (local).** Open-signup magic links create Subscribers, `Astro.locals.user` is set on public pages, and integration-injected `/sign-in` and `/account` pages work in dev and prod. Notes are in §5.5. The `emdash-readers` package repeats this on 1.7.0 (2026-12-04), with `session.regenerate()` tested against a planted session ID. | Local spike |
| V5 | ~~Route cache~~ **Done (workers.dev; custom-domain run not needed).** Public pages go MISS then HIT. `no-store` always bypasses the cache, and signed-in renders are never stored, but signed-in requests receive a cached anonymous copy. Purge after a scheduled publish and `swr` were not tested. | Preview deploy |
| V6 | ~~Gated read path~~ **Done (local).** `get()` returns the create-time data for scheduled and draft entries, so the latest edits come from `getRevision(draftRevisionId)`. Core publishes the latest draft revision on schedule. Same in-process and sandboxed. | Local spike |
| V7 | ~~Reader guard~~ **Done (local).** `src/middleware.ts` runs after EmDash auth, with `locals.user` set for sessions and bearer tokens, and its 403 stops the route. Anonymous callers get 401/302 from core first. Same on 1.7.0 with the package's `readerGuard()` (2026-12-04). | Local spike |
| V8 | ~~D1 query performance~~ **Done.** At 5,005 entries in one series, pages stayed fast (14 ms CPU, about 0.4 s wall), but the field indexes went unused (P13). A composite `(series, number, id)` index reads 1 row per query. The sitemap took 200–379 ms CPU. | Preview deploy with generated data |
| V9 | ~~`./astro` export~~ **Done (local; registry install not tested).** plugin-cli 0.13.7 ignores the extra export, and a site imports the component from the packed tarball. `bundle` writes its tarball into `dist/`, so `files` must exclude `dist/*.tar.gz`. | Local + registry dry run |
| V10 | ~~Native purge calls on D1~~ **Done.** It works from a native route and from a template endpoint, at about 120–240 ms per target. | Preview deploy |
| V11 | ~~Scheduling hooks~~ **Done (local).** `content:afterSchedule` fires for REST scheduling and for `ctx.content.schedule()`. A flat-input `update()` of `early_access_at` survives publish. | Local spike |
| V12 | ~~Leak baseline~~ **Done (local + Cloudflare).** Anonymous visitors got 0 leaks. A Subscriber reached unpublished images only through the media API (plus MCP with a bearer token), and no text leaked. With `readerGuard()`, 0 leaks. MCP with a Subscriber token and behaviour after the scheduled publish fires are still untested on Cloudflare. **Re-run 2026-12-04 on 1.7.0 with the `emdash-readers` package** (`e2e/leak-suite.mjs`, local dev server): a reader who signed up by magic link, as a session and as a device-flow bearer token, and an anonymous visitor each got 0 leaks in 187 probes; an admin token found the canaries in 51. **Leak suite in CI (2026-12-05, P2-11):** `e2e/leak-suite.mjs` runs on the demo site's Node build after the smoke test, and `emdash-webcomic-kit` runs the same suite on its template. Six identities (anonymous, anonymous with the edit-mode cookie, a Subscriber's session and bearer token, a supporter's session and bearer token) each got 0 leaks in about 320 probes (demo) and 390 (template), across REST, search, taxonomies, menus, feeds, sitemaps, pages and their JSON-LD, the media API, MCP and the `/early` pages; the route cache never served a supporter's render to an anonymous visitor, and preview links stayed uncached. Controls: the admin finds canaries of every group, the supporter's session reads the open early-access and members-only entries, and a Subscriber sees the published entry. Supporter feeds are skipped until they exist. A remote mode takes the identities from environment variables for the Cloudflare run, which is still to do (MCP with a Subscriber token there, and the Workers cache). | Local + preview |
| V14 | ~~Bridge-call budgets of the phase 2 plugins~~ **Done (tests).** Every route, hook, cron task and admin action of `emdash-releases`, `emdash-payments`, `emdash-bookmarks` and `emdash-notify` runs at its worst case against a counting context, sandboxed in workerd; none goes past 28 calls (payments' largest is the sweep at 25). Not yet measured on Cloudflare. | plugin-test runtime host |
| V15 | ~~Reader accounts end to end~~ **Done (local).** `e2e/readers-e2e.mjs` (108 checks: sign-in, policies, rate limits, display names, the guard, fail-closed settings) and `e2e/account-e2e.mjs` (58 checks: export, deletion with purge targets, retries) on the demo's dev server; sign-in pages and their caching in the smoke test. | Local dev server |
| V16 | **Open.** Stripe in test mode on Cloudflare: checkout, the webhook endpoint and its events, the portal, a cancellation, a refund. Needs a Stripe test-mode account (the site owner enters the keys). | Demo redeploy |
| V17 | **Open.** Patreon with a real pledge (Patreon has no sandbox): webhook, reconcile and matching by email or linked email. Ko-fi's test webhook. | Demo redeploy |
| V18 | **Open.** On Workers: supporter emails from EmDash's cron (`supporterEmails()`), the route cache's purge after a scheduled publish (`cache.purge`, which local wrangler lacks), and the leak suite in remote mode (MCP with a Subscriber token, the Workers cache). | Demo redeploy |

V3 (animated GIF and large-image transforms on Cloudflare) and V13 (the comics field widget) are tracked in `emdash-webcomic-kit`.

---

## 15. Open questions

1. ~~**Patron-only early-access emails.**~~ **Done (phase 2).** A site-side task joins `releases` (`gated/opened`), `payments` (`supporters/list`) and `notify` (`supporters/queue`, `supporters/task`) in-process; it runs from EmDash's cron through the `supporterEmails()` plugin, or from a Worker's own Cron Trigger on Cloudflare. See [§7.1](#71-early-access-and-supporter-only-content). Members-only drafts aren't announced (a draft can be marked before it's finished).

---

## 16. Decision log

| ID | Decision | Rationale | Alternatives considered |
|---|---|---|---|
| D1 | MIT licence, fully FOSS, no paid tiers | Built for the community; matches EmDash | AGPL/GPL, open-core |
| D2 | Two repos: `emdash-plugins` (general-purpose packages) and `emdash-webcomic-kit` (webcomic template, comics package, CLI) | Clear separation of concerns between the general-purpose layer and site kits | One monorepo holding both |
| D3 | Cloudflare Workers Paid first, Node supported, Workers Free best-effort only | V1: stock EmDash regularly exceeds Free's 10 ms CPU limit and is only tolerated at low volume. Free has no sandbox. | Designing for Free |
| D4 | The site template is the composition root, and plugins never call each other on their own | P2: there is no inter-plugin channel | A site-side signed bus from day one (kept for later) |
| D5 | Standard format by default; native only for React admin, PT renderers, auth providers and Astro integrations | One build runs everywhere and can be listed in the registry | All-native |
| D6 | Sites run standard plugins in-process; CI also tests them sandboxed | No 50 ms/30-call limits and no LOADER binding; same behaviour on Node and Cloudflare | Sandboxed by default |
| D7 | Readers are EmDash Subscriber users created by our auth provider | Comments, sessions and private routes work natively | A separate identity system |
| D8 | Payments link to readers by **user ID first**, then by proven or linked emails | Plugins can't see `emailVerified`, and checkout emails often differ from account emails | Matching by email only |
| D9 | `emdash-payments` owns both money **and** access | Grants live in private storage, so splitting would mean the site brokering every check | Separate payments and access plugins |
| D10 | Supporter-only content is **never published early**. It stays scheduled or draft and is served by a hub-only gated read path behind a `no-store` site route | Subscribers can read all published content over REST, so "published plus a gate" leaks | A published entry plus a `public_at` gate |
| D11 | Series and chapters are collections plus indexed string fields on installments; `number` is an indexed integer | Taxonomy terms can't carry metadata; plugins can't filter on taxonomies or see references | Taxonomies with term data; reference fields |
| D12 | Feeds are a library used by template endpoints | Root paths and autodiscovery need the template | A feed plugin route |
| D14 | Payment providers for v1 are Stripe, Patreon and Ko-fi | The common providers for creators; Lemon Squeezy shuts down 2027-03-31 | Polar, Paddle, Memberful, BMaC later |
| D16 | `emdash-readers` ships `readerGuard()`, which blocks the media API, MCP and admin for readers | Subscribers hold `media:read`, and readers don't belong in the admin | Leaving core defaults |
| D17 | Pure-JS MD5 and constant-time compare in the toolkit are the main crypto | Node's WebCrypto lacks MD5 and `timingSafeEqual`; plugin-cli rejects `node:*` | Feature detection with a `node:crypto` fallback |
| D19 | Resend is the default and first email provider for `emdash-notify` | Easiest to set up; others can follow behind the same adapter | Brevo, Amazon SES |
| D21 | Plugins that keep reader data implement two hub-only routes in one shape: `account/export` and `account/purge`, `{ userId, email? }` → `{ ok: true, data }` / `{ ok: true, deleted }` or `{ ok: false, error }` (`incomplete` means "call again"), idempotent | One account-deletion path for bookmarks, payments, notify and readers, with no plugin calling another (P2) | Each plugin deleting on its own schedule; a shared bus |
| D22 | Account deletion is confirmed by an emailed link and a button; `emdash-readers` purges the site's targets in the site's order (targets with effects outside the site, such as cancelling Stripe subscriptions, last), stops at the first failure, and deletes the user only after every purge succeeded | Never orphan personal data or cancel a membership for an account that then stays; EmDash has no user-deletion API (P22) | Disabling the account first; deleting the user first |
| D23 | Payments keys customers by provider customer ID, keeps one grant per subscription or purchase with the provider refs paid for, and maps refs to tiers and products at check time | Provider IDs are stable while emails change; changing a tier's prices applies to existing supporters at once | Email-hash customers and a grant per tier (the first design, §9.2) |
| D24 | Revocations (refunds, disputes, an admin's) are sticky: provider syncs never clear them, only an admin does | A later sync of the same subscription must not hand access back | Recomputing access from provider state alone |
| D25 | A purge keeps tombstones without personal data: hashed Stripe customer IDs (a year) and hashed revoked-grant keys (three years) in payments, hashed opted-out addresses in notify | A late provider event or a returning patron must not bring back personal data or undo an opt-out or revocation | Deleting everything and accepting the reappearance |
| D26 | Readers' sign-in settings live in a small native settings plugin, and sign-in fails closed when it can't be read (off when the plugin is disabled, `503` on other failures) | Change policy without redeploying, keep the Turnstile secret encrypted, and never fall back to a more open policy | `readers()` options only; falling back to them |
| D27 | A magic link opens a confirm page with a button (`POST`) that names the account, instead of signing in on `GET` | Mail scanners can't use tokens up, and a forwarded link can't silently sign someone in to another account | Signing in on `GET` |
| D28 | The early-access helpers are safe by default: `getEarlyEntry()` returns one empty `locked` answer for an entry not open yet, one the site's `canRead` refuses and a slug that doesn't exist; `listEarlyAccess()` names only what `canRead` allows | A guessed slug (made from a title) must not confirm that an unpublished entry exists | Distinct `not-found` and `not-yet` answers |
| D29 | Supporter emails are composed by trusted site code (`sendSupporterEmails()`), joining releases `gated/opened`, payments `supporters/list` and notify `supporters/queue`, with their own subscription scope and at-most-once deliveries | No plugin-to-plugin calls (P2); supporters must be able to stop these emails without leaving the public announcements | A digest; announcing through notify's public scope |
| D30 | Standard plugins build admin screens with Block Kit (pages and widgets answered by an `admin` route), not React | Works sandboxed and from the registry; the host validates responses | A native React admin |
| D31 | Every sandboxed handler counts its own bridge calls and stops before 30, and budget tests pin each route, hook and cron task at its worst case | Cloudflare kills the 31st call (P4, P26), and the test host doesn't enforce the limit | Relying on in-process installs (D6) |
| D32 | Private supporter feed tokens are stored as they are (keyed by user ID, looked up by hash, compared in constant time), and access is checked live on every request | The account page can show the URL again, and a hash protects nothing the same database doesn't already hold | Show-once hashed tokens |

D21–D32 were taken while building phase 2. Site-kit decisions (D13, D15, D18, D20) are in the `emdash-webcomic-kit` architecture document.
