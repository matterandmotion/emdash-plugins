# Architecture plan

**Status:** draft v0.2 · **Date:** 2026-12-01 · **Targets:** EmDash ≥ 1.6.0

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

Facts P1–P18 were found on EmDash 1.6.0. For 1.7.0 (4 December 2026) the source behind each was compared with 1.6.0 and the packages' tests and smoke checks were run again; the rows say what changed. P19–P25 are new in 1.7.0 or were found during that upgrade. The kit's `docs/emdash-upgrades.md` lists what changed in each release.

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

| Package | Kind | Owns | Phase |
|---|---|---|---|
| `emdash-plugin-toolkit` | library | — (helpers, migration engine) | 0 |
| `emdash-series` | standard plugin + `/astro` + content profile | per-series number counters | 1 |
| `emdash-feeds` | library | — | 1 |
| `emdash-notify` | standard plugin + `/astro` | subscribers, send queue, send log | 1 |
| `emdash-engagement` | standard plugin + `/astro` | like/view counters, top lists | 1 |
| `emdash-readers` | native: auth provider + Astro integration + middleware | — (readers are core users) | 2 |
| `emdash-bookmarks` | standard plugin + `/astro` | bookmarks, reading progress, follows | 2 |
| `emdash-releases` | standard plugin + `/astro` + content profile | cadence rules, slot reservations, hiatus state | 2 |
| `emdash-payments` | standard plugin + `/astro` | customers, orders, subscriptions, grants, tiers, feed tokens, webhook log | 2 |
| `emdash-syndicate` | standard plugin | post log | 3 |
| `emdash-transcripts` | standard plugin | transcript submissions, moderation queue | 3 |
| `emdash-protected-media` | native package | private bucket, signed URLs | 3 (if needed) |
| `emdash-storefront` | standard plugin | product catalog, delivery | 3+ |
| `emdash-activitypub` | native package + Astro integration | followers, outbox | 4 |

The phases line up with the product roadmap of the first consumer ([§13](#13-roadmap)).

### 5.1 `emdash-plugin-toolkit` (library)

A small, tree-shakeable library that's bundled into every plugin. It is also published for anyone writing EmDash plugins. It provides:

- **Contract checks.** `requireCollection`, `requireField(type, indexed)` and `requireTaxonomy`, all using `schema:read`. Includes a ready-made Block Kit **setup check** page.
- **Idempotency helpers.** `once(storage, key)` built on `compareAndSet`, and `updateIf` counters that support *increment* and *bump-to-max*.
- **Crypto.** WebCrypto HMAC-SHA256, **pure-JS MD5/HMAC-MD5** and a **constant-time compare**. They behave the same in workerd, Miniflare and Node, with no `node:*` imports.
- **Hook wrappers.** try/catch, structured logs, and a time-budget guard that stops well before the 5 s timeout.
- **Plugin ID resolution** for `/astro` helpers. Handles both the config slug and registry `r_…` IDs (computed from the publisher DID and slug).
- **Test helpers** built on `@emdash-cms/plugin-test`.
- **Schema-migration engine.** Compares the fields a package declares it needs with a live site's schema, and adds whatever is missing through the REST API. Site kits wrap it in their own CLI ([§6.3](#63-versioning-and-migrations)).

### 5.2 `emdash-series` (standard plugin)

**Status:** released as 0.1.0 on npm (2 December 2026), used by the demo site and the webcomic template. The [package README](../packages/series/README.md) documents its settings, routes and limits.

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

**Purpose.** Decides when installments come out and who sees them first: release schedules, early access and members-only content.

**Status (phase 2, built):** the early-access window, members-only drafts, the hub-only `gated/entry` and `gated/list` routes, release schedules with `slots/reserve` and `slots/release`, hiatus mode, the public `status` route, hourly buffer alerts, the `/astro` helpers (`getEarlyEntry`, `listEarlyAccess`, `getReleaseStatus`, `noStore`) and the profile. Checked end to end on the demo site's dev server: a scheduled episode and a members-only draft stayed out of listings, feeds, search and the REST API, opened only for a signed-in reader, and the early link redirected after release. The demo's production smoke test shows a series schedule and a hiatus through the status route. What changed from the design below:
- **A `windows` index in plugin storage.** For unpublished entries the content table keeps the create-time values, so a field filter on `early_access_at` can't find what is open. The hooks keep one document per entry instead, and `gated/entry` re-checks the live row before serving anything.
- **Closed records stay.** Publishing or trashing keeps a dormant record, so an old early-access link redirects to the public page, and a reschedule can tell the `early_access_at` the plugin wrote from one an editor typed (only the plugin's own value is recomputed).
- **Members-only is per entry.** Only an entry's own `members_only` gates a draft. A series-wide flag would expose every unfinished draft in the series, so the series has no `members_only` field.
- **Series settings come from a KV cache** (`ctx.content.get()` looks entries up by ID only), refreshed when a series is published.
- **The site calls the hub routes** through `locals.emdash.handlePluginApiRoute`, or `withEmDashRuntime()` on anonymous requests, whose `locals.emdash` lacks it. `getEarlyEntry()` calls the site's `canRead(tier)` and returns content only when it says yes.
- **Safe by default (fixes F1, F5).** Only an `open` result of `getEarlyEntry()` says anything about the entry (title, slug, content, series, tier, dates); the types make reading them in any other state an error. Since F5, an entry not open yet, one `canRead` refuses and a slug that doesn't exist all give one empty `locked` answer, and the site renders one page for it with one status, so a guessed slug (made from a title) can't confirm an unpublished entry (review R-22). `listEarlyAccess()` takes the same `canRead` and names only the entries it allows, newest first; the rest come back `locked`, for a count. The hub routes still answer with titles (supporter feeds and emails need them), except `gated/entry` before an entry opens.
- **`gated/opened` and `openAt`** (supporter emails, [§7.1](#71-early-access-and-supporter-only-content)): early windows record when they opened, and the hub-only route lists those that opened in a time range, without content.
- **A `rebuild` route** stores windows for entries scheduled before the plugin was installed, and recomputes the plugin's own dates after a series' `early_access_days` changes, as many per call as its bridge calls allow (about six). Each window is stored before the entry's `early_access_at` is written, and remembers the value being replaced (`replaced`), so a call cut short at any step is safe to repeat (review R-8).
- **Schedules and hiatus live on the series entry** (`release_schedule` such as "Mon, Thu 09:00 America/New_York", `on_hiatus`, `hiatus_until`, `hiatus_note`), so editors change them in the admin. Time zones go through `Intl`, including daylight-saving gaps and repeats.
- **Slot holds expire** (30 minutes by default) and live in a `slots` storage collection keyed `<collection>:<series>:<time>`: `compareAndSet` creates one, `updateIf` takes over an expired one. A hiatus with an end date moves reservations past it; an open-ended one refuses them.
- **Buffer alerts** go to an `alertEmail` setting through `ctx.email`, at most once a day per series, from an hourly cron task: one email per run lists every series due, and one KV document records who was alerted; with more series than one run can count, runs take them in turn (review R-9).
- **The `status` route** gives times only (schedule, hiatus, next release), never what is scheduled; it caches answers for a minute and doesn't remember unknown series. A series that isn't published answers `found: false`, and the site-wide next release counts only published series' entries (review R-21).
- **Bridge-call budgets (fix F5).** Every handler wraps `ctx` in a meter that counts its bridge calls (P4), and loops stop with two calls to spare: `rebuild` returns `next`, `slots/reserve` returns fewer slots with `complete: false` (and the token for every hold written, even after an error), `status` says `incomplete`. Budget tests run every route, hook and cron task at its worst case against a counting context (review R-23).
- **Scheduled entries are read by series, soonest first (fix F5).** `slots/reserve`, `status` and the buffer counts filter on the indexed series field (`fieldFilters`) and order by `scheduledAt`, so a long queue elsewhere can't hide a series' entries; without the index they read every series soonest first and only trust what they read (review R-11). `gated/list` filters by collection and series in the query and orders by `openAt`, which members-only windows now record too (reviews R-20, R-24).

- **Cadence.** Rules per series, such as "Mon & Thu 09:00 America/New_York". The private route `slots/reserve?n=` **reserves** the next free slots, using `compareAndSet` on slot keys so concurrent reservations can't collide.
- **Buffer alerts.** It counts the scheduled entries still waiting. Below a threshold it sends an admin alert (one `ctx.email`) and shows a dashboard warning.
- **Hiatus mode.** Pauses slot reservations. A public `status` route feeds the template's banner and countdown.
- **Early-access window.** In `content:afterSchedule`, it sets `early_access_at = scheduledAt − early_access_days`, taking the days from the entry's series entry. It only does this when the field is empty, checking the **draft revision**, not `get()`. The write uses the flat input form `ctx.content.update(collection, id, { early_access_at })`; `{ data: {...} }` throws. The write lands in the draft revision, and core publishes that revision on schedule (V11).
- **Trusted read path.** Hub-only routes with `permission: "plugins:manage"`, which readers can't call directly:
  - `gated/entry`: returns a scheduled or members-only entry with its latest data, but only once `early_access_at <= now`. For unpublished entries `ctx.content.get()` returns the **create-time** data, so the route returns `draftRevisionId ? (await getRevision(draftRevisionId)).data : item.data` (`content:revisions:read`, V6);
  - `gated/list`: lists what is currently in early access.

  The site calls these only after `payments` has said yes ([§7.1](#71-early-access-and-supporter-only-content)).
- **Scheduling.** It only schedules through `ctx.content.schedule()` and never changes status through `update()`.

### 5.4 `emdash-payments` (standard plugin)

**Purpose.** Brings money in and decides access, for any site. The full design is in [§9](#9-payments-design).

**Status (phase 2, core built; not released):** the ledger, Stripe webhooks, the access decision, `checkout/create`, `portal`, `access/me`, the hub-only `access/check` and `account/purge`, tier routes, the webhook log and overview, an hourly sweep, and the `/astro` helpers (`getAccess`, `tierCheck` for `emdash-releases`, `getTiers`, `noStore`). Tested against sample Stripe events and a fake Stripe API in the EmDash test runtime; no Stripe account is connected yet. The demo site's `/support` page lists tiers through the hub route. **Patreon and linked emails (phase 2, built; not released):** `webhooks/patreon`, the nightly reconcile, Patreon tiers in `tiers/save`, the `patreon/campaigns` and `patreon/sync` admin routes, the `emails/*` routes, and the hub-only `account/export`; tested against sample Patreon payloads and a fake Patreon API, with no Patreon account connected yet. **One-off payments, refunds, Ko-fi and supporters (phase 2, built; not released):** `orders` and `products`, `checkout/tip`, `checkout/product`, the public `checkout/guest` (rate limited per network and site-wide, optional Turnstile), refunds and disputes with sticky revocations (`grants/list`, `grants/revoke`, `grants/clear-revocation`), `webhooks/kofi` (donations, memberships, shop orders), the public `supporters/wall`, the hub-only `supporters/list` and `checkout/options`, `emails/preferences`, product checks in `access/check`, and orders in `account/export` and `account/purge`; tested against sample Stripe and Ko-fi payloads and fakes, with no account connected. **Admin pages and manual grants (phase 2, built; not released):** Block Kit pages (overview and setup, tiers, products, supporters with a reader view, orders, linked emails, the webhook log) and a dashboard widget (memberships per tier and known recurring revenue), served by the `admin` route; access granted by hand (`grants/manual`, and on the Supporters page); Stripe prices read when a tier is saved; tested in the sandboxed test host (which validates every Block Kit response) and in a browser on the demo site. **Comment rule, feed tokens and components (phase 2, built; not released):** the optional `comment:beforeCreate` rule (supporter-only comments on listed collections, `users:read`), private feed tokens (`feeds/token`, `feeds/revoke`, the hub-only `feeds/verify`, purge and export), tip messages, the `/astro` feed helpers (`verifyFeedToken`, `feedTokenFrom`, `privateFeedHeaders`) and account helpers (`getMyAccess`, `getLinkedEmails`), and seven `.astro` components (`SupportButton`, `TipJar`, `Locked`, `Memberships`, `LinkedEmails`, `PrivateFeed`, `EmailConfirm`); used on the demo site (`/support`, `/account/membership`, `/account/emails/confirm`, `/feed/supporters.xml`, supporter-only comments on episodes), checked in the sandboxed test host, the smoke test, the leak suite and a browser. What changed from the design in [§9](#9-payments-design) is listed under [§9.2](#92-ledger-plugin-storage).

**Providers.** v1 supports Stripe, Patreon and Ko-fi. Polar, Paddle, Memberful and Buy Me a Coffee come later. Lemon Squeezy is skipped because it shuts down on 2027-03-31.

**Routes:**

| Route | Access | Notes |
|---|---|---|
| `webhooks/stripe`, `webhooks/patreon`, `webhooks/kofi` | public | raw-body routes |
| `checkout/create` | private (`content:read`) | binds the checkout to the signed-in reader via `client_reference_id` |
| `checkout/guest` | public | for guests; they're matched later by email |
| `access/me`, `portal` | private | use `ctx.user` only |
| `access/check`, `account/purge`, `feeds/verify` | hub-only (`plugins:manage`) | called by the site |
| `admin` | private (`plugins:manage`) | the Block Kit admin pages and dashboard widget |

**Other pieces:**
- **Hook.** An optional `comment:beforeCreate` rule limits commenting on chosen collections to tier holders. It needs `users:read`.
- **Cron.** Sweeps expired grants and reconciles Patreon in chunks.
- **Admin.** Block Kit pages for Providers, Tiers, Supporters, Grants, Linked emails and the Webhook log, plus a dashboard widget for supporters and recurring revenue. (As built: Payments overview, Tiers, Products, Supporters with grants and a reader view, Orders, Linked emails and Webhook log; see §9.2.)
- **`/astro` helpers.** `getAccess(Astro, { tier })`, plus `<SupportButton>`, `<TipJar>` and `<Locked>`.

### 5.5 `emdash-readers` (native: auth provider + Astro integration + middleware)

**Purpose.** Public reader accounts that are real EmDash users with the **Subscriber** role.

**As built (phase 2, core; not released):** magic-link sign-in with the three sign-up policies, rate limits and optional Turnstile, the `/sign-in`, `/sign-in/check-email`, `/account` and `/sign-out` pages, display names, and `readerGuard()`. The demo site uses all of it. Checked on the demo's dev server by `e2e/readers-e2e.mjs` (108 checks) and `e2e/leak-suite.mjs` (0 leaks in 187 probes each for an anonymous visitor, a Subscriber session and a Subscriber bearer token), and on the built site by the smoke test. Account export and deletion (`purgeTargets`) are built too, checked by `e2e/account-e2e.mjs` (58 checks) and the smoke test. What changed from the design below:
- **Three parts to register.** `readers()` returns a native settings plugin (`mm-readers`), the auth provider and the Astro integration. The plugin holds the admin settings (policy, allowed domains, invited addresses, Turnstile keys, the hourly email cap); the sign-in routes read them in-process through two hub-only routes, and the Turnstile secret never leaves the plugin.
- **The settings fail closed** (fix chunk F7, review S-2). The sign-in routes never fall back to the `readers()` options, which would drop the invite list, the allowed domains and Turnstile. When `handlePluginApiRoute` answers `NOT_FOUND` (the plugin is disabled, or was never registered; P123), reader sign-in is **off**: `/sign-in` says so and send and verify answer `403 SIGN_IN_OFF`. Any other failure refuses that request with `503 SIGN_IN_UNAVAILABLE`. Verify checks before using the link up, so the link works again later. Account pages, export, deletion, sign-out and the guard don't read the settings and keep working for signed-in readers.
- **Invite-only** means existing accounts plus an invite list in the settings, because EmDash's own invites end in passkey registration.
- **Staff accounts get no reader link.** Contributors and above sign in through the admin. Verify checks the role again after loading the account (F7, S-5), so a link doesn't sign in to an account promoted since, nor to a staff account created since for a new-account link's address.
- **The link opens a confirm button** (`/sign-in?token=`) instead of signing in on `GET`, so mail scanners can't use tokens up. The send route answers before it looks the address up, with one message for every address (P20). The confirm page names the account (the address the link went to) and, when another reader is signed in in that browser, says the link signs them out there (F7, S-6, against forwarded links); a used, expired or refused link shows why instead. Pages whose URL carries a token send `Referrer-Policy: no-referrer`.
- **Pages** render in the site's layout when `readers({ layout })` names one, and a site page at the same path replaces the injected one.
- **The guard leaves media files open** (`/_emdash/api/media/file/*`): they're public by key for everyone, and pages embed them.
- **Rate limits** are 3 links per address per 15 minutes and 20 per client network per hour (IPv6 by /64), counted under salted hashes in auth-provider storage, plus a site-wide cap on sign-in emails (the `signInEmailsPerHour` setting, default 100; F7, S-8). A `+tag` counts as the plain address for the per-address limit. The client IP comes from Cloudflare's headers or EmDash's trusted proxy headers; without either, there's no per-client limit, as in core, and the site-wide cap is the backstop. The cap is read before the response (the same for every address) and counted only when an email is actually sent.
- **Tokens** (F7, S-7) carry a keyed hash of their address (`emailHash`, with the site's salt) and the account ID, both declared as indexes; only new-account links keep the address. Deleting an account deletes its tokens by both, before the user row, so no new-account link sent before the account existed can create it again. Expired tokens and windows are pruned after every sign-in, on 5% of sends and by the plugin's hourly `prune` cron task (which reaches the auth-provider storage through `withEmDashRuntime`; the settings route schedules it on sites activated before it existed). EmDash 1.7.0 doesn't create SQL indexes for auth-provider storage, so these queries scan the provider's token rows.
- **The toolkit is a regular dependency.** The package is compiled with `tsc`, which doesn't bundle (P16 is about plugin-cli builds).
- **Account export** (`POST /account/export`) is a JSON download: the account record, the reader's comments (read from `_emdash_comments`, no IP hashes) and each purge target's `account/export`, where a missing or failing target is listed, not fatal. Five an hour per account.
- **Account deletion** is confirmed by an emailed link to `/account/delete?token=` (a deletion token in the sign-in token store under its own `delete:` prefix: hashed, single-use, 15 minutes), with a confirm button that works in any browser. Confirming purges the targets in `purgeTargets` order with `{ userId, email }`, retrying `incomplete` up to 20 times and stopping at the first failure, with no rollback; the failure page offers a retry with a fresh token. The order is the site's choice, with targets whose purge can't be undone outside the site last (F7, S-9): the demo uses bookmarks, notify, payments, since payments cancels Stripe subscriptions. Targets are called in-process with `handlePluginApiRoute`, through `withEmDashRuntime` when the confirming browser isn't signed in.
- **The user is deleted** with the auth adapter's `deleteUser()` (P22), only after every purge succeeded; the foreign keys delete passkeys, tokens (bearer tokens stop working), OAuth accounts and edit locks, and unlink comments. The confirming browser's session is destroyed; other sessions stop signing in because the user is gone. Staff (Contributor and above) can't delete themselves here.
- **Display names** (fix chunk F2). EmDash 1.7's `CommentForm` posts a signed-in user's `name` and has no name field, and the API refuses an empty one (P76), so readers created with `name: null` couldn't comment. The confirm page of a link that creates the account asks for an optional name (only that page knows the account is new, after the link was followed); the account page's "Display name" section (`POST /account/name`, same-origin, 10 changes an hour) sets, changes or removes it, through the auth adapter's `updateUser`. Names are trimmed, whitespace collapsed, 1–50 code points, no control, line-break or invisible format characters, nothing email-shaped. Names copying staff aren't blocked (EmDash marks every account's comment alike; admins rename accounts). `needsDisplayName()` plus `DisplayNamePrompt` replace the form for nameless readers; `/browser` wraps EmDash's `GET /_emdash/api/auth/me` for client-side checks. Staff are untouched.
- **What stays:** comments (unlinked, under the name and address given; the pages say so), Patreon memberships (managed on Patreon; the pages say so when `mm-payments` is a target), and anonymous rate-limit counters. `emdash-notify` 0.3 adds `account/export` and answers `account/purge` in the contract shape; its finished notices no longer keep the last address emailed.

- **Sign-in.** An `AuthProviderDescriptor` for magic-link sign-in (verified locally, V4).
  - The sign-up policy is configurable: open, invite-only or allowed domains.
  - Includes its own rate limits and optional Turnstile, because core's rate limiter is internal.
  - A reader who signs in with a magic link has proven they control that email.
  - **Tokens.** Sign-in tokens live in auth-provider storage (`getAuthProviderStorage`), not core's token tables. Core's own sign-up verification route would otherwise accept them.
  - **Sessions.** A session starts with `await session.regenerate()`, then `session.set("user", { id })`, as core's own sign-ins do since 1.7.0 (P19). This is an undocumented convention (core's `startUserSession` is internal), so CI pins it against each EmDash release.
  - **Email.** It needs an EmDash email provider: the SMTP built-in or an `email:deliver` provider plugin. Without one, production sends fail with `EMAIL_NOT_CONFIGURED`.
- **Pages.** `/sign-in`, `/account` and `/sign-out`, injected through the **Astro integration**. Sites can override them. Auth-provider `routes` are only for `/_emdash/api/auth/<id>/*` endpoints: routes outside `/_emdash` get no `locals` (no user, no runtime).
- **`readerGuard()`.** A middleware helper that the site calls from `src/middleware.ts`, which runs after EmDash's auth. It blocks readers (any role below Contributor) from `/_emdash/api/media*`, `/_emdash/api/mcp*` and `/_emdash/admin*` (P9, D16).
- **Account export and deletion.** The site passes **purge targets** in config:

  ```js
  readers({ purgeTargets: ["mm-bookmarks", "mm-notify", "mm-payments"] })
  ```

  `readers` then calls each target's hub-only `account/purge` route through `withEmDashRuntime` and deletes the user afterwards. Two caveats:
  - `payments` cancels any active Stripe subscriptions before it purges.
  - Comments can't be deleted through the plugin API, and the account page says so.
- **Later.** "Sign in with Patreon" (OAuth), which links a reader's Patreon membership.

### 5.6 `emdash-bookmarks` (standard plugin)

**Purpose.** Per-reader bookmarks, reading progress ("continue reading") and follows, stored in plugin storage and keyed by user ID.

- **Signed-in readers.** Private routes (`permission: "content:read"`) receive `ctx.user`. Components call them with `X-EmDash-Request: 1`.
- **Guests.** Guest data lives in `localStorage` and is merged into the account on sign-in.
- **Purge.** Provides an `account/purge` route (hub-only).

**As built (phase 2; not released).** See the [package README](../packages/bookmarks/README.md). What the design above didn't spell out:
- **Storage.** `bookmarks` (one per reader and entry), `progress` (one per reader and series, or per entry outside a series; the series comes from the entry's own `series` field), `follows` (a series in a collection, or a whole collection) and `readers` (one per reader with their counts). Every query filters on `userId` through a composite index (`[userId, createdAt]`, `[userId, collection, createdAt]`, `[userId, updatedAt]`).
- **Published only.** Writes check the entry with `ctx.content.get()` and refuse anything not `published` with the same `not-found` as an unknown ID. A series or collection can be followed once it has a published entry (one indexed `ctx.content.list()`). Early-access entries can be bookmarked once they're public.
- **Caps** (500 bookmarks, progress in 100 series and 100 follows by default; settings) are counts in the reader's `readers` document, changed only by guarded `updateIf` deltas. A write stores first (`compareAndSet`) and then counts, deleting again when full, so a half-finished request leaves the count low, never high; reaching a cap recounts the reader's documents and corrects the count.
- **Reader routes are all `POST`** with `permission: "content:read"`, and use `routeCtx.user` only. A `state` route answers a page's bookmarks, follows and progress in one call.
- **Guests.** A framework-free browser module (`/browser`, plain JS) asks the server whether the visitor is signed in (a 401 means guest), so entry pages stay cacheable. Guest data is versioned JSON in `localStorage`, capped in the browser, and merged six items per request, to stay inside a sandboxed request's 30 bridge calls. The `merge` route checks every item, keeps the newer progress, respects the caps and is idempotent.
- **`/astro` helpers** call the reader routes in-process with `locals.emdash.handlePluginApiRoute(…, locals.user)` (the fifth argument becomes `routeCtx.user`) and resolve entries with `getEmDashEntry`, so unpublished entries drop out.
- **`account/export` and `account/purge`** follow the shared purge-target shape. `email` is ignored, since data is keyed by user ID. A purge that runs out of its call budget answers `{ ok: false, error: "incomplete" }`; calling it again finishes the job.

### 5.7 `emdash-notify` (standard plugin)

**Status:** released as 0.1.0 on npm (2 December 2026), used by the demo site and the webcomic template (`/subscribe`). See the [package README](../packages/notify/README.md). **Supporter emails (phase 2, built; in the next minor release):** the hub-only `supporters/queue` and `supporters/task` routes, a `supporters` cron task and scope, `sendSupporterEmails()` in `/astro` and the `supporterEmails()` task plugin; see [§7.1](#71-early-access-and-supporter-only-content).

**Purpose.** "Email me when there's a new entry," for everything, one collection, or one series.

**Routes**
- **Subscription routes (public, token-based):** `subscribe`, `confirm` (double opt-in), `manage`, and `unsubscribe` (RFC 8058 one-click on POST; GET redirects to the site's manage page so link scanners can't unsubscribe anyone). Site pages call them in-process through the `/astro` helpers (`locals.emdash.handlePublicPluginApiRoute`), so they work as plain HTML forms.
- **Email-provider webhooks:** Resend's `email.bounced` (permanent) and `email.complained`, verified with Svix signatures.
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

**Status:** released as 0.1.0 on npm (2 December 2026), used by the demo site (episode pages) and the webcomic template (comic pages). See the [package README](../packages/engagement/README.md).

**Purpose.** Likes, views and top lists, with a read-through funnel in phase 3.

- **Visitor ID.** `HMAC(ip + user agent, daily salt)`, with the salt replaced each UTC day and the old one discarded. Bots are filtered by user agent.
- **Counters.** Updated with `updateIf`, per entry for all time and for the current ISO week, so "popular this week" is one indexed query. Weekly counters older than eight weeks are deleted.
- **Likes** are deduplicated per visitor, entry and day on the server, and remembered in the browser.
- **Public routes** (`view`, `like`, cacheable `counts` and `top`) are called from client JS by the `Engagement.astro` component, so pages stay cacheable. Server code reads top lists in-process through the `/astro` helpers.
- **"Of the day" picks** (a random entry per day) don't need counters: templates use the series helpers.

### 5.9 `emdash-feeds` (library)

**Status:** released as 0.1.0 on npm (2 December 2026), used by the demo site (`/episodes/feed.xml`, `/episodes/feed.json`) and the webcomic template (`/feed.xml`, `/<series>/feed.xml`). See the [package README](../packages/feeds/README.md).

**Purpose.** RSS 2.0, Atom and JSON Feed builders for template endpoints. The template queries entries and maps them to feed items; the library renders, escapes and serves them.

- **Feeds.** Site-wide, per series and per chapter: the same builder with a different query.
- **Images.** Includes image enclosures and `media:content` thumbnails.
- **Published entries only.** Templates build feeds from `getEmDashCollection`, which returns published entries.
- **Private supporter feeds** (optional) use a token-bearing URL per reader:
  1. The site endpoint uses `withEmDashRuntime`, because feed readers are anonymous.
  2. It calls `payments` `feeds/verify`.
  3. If access is granted, it fetches early-access entries from `releases` `gated/list`.
  4. It responds with `Cache-Control: private, no-store`.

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

**Series fields:** `early_access_days` (integer), `early_access_tier` (string). (A series-wide `members_only` was dropped; see §5.3.)

**Installment fields:**

| Field | Type | Notes |
|---|---|---|
| `early_access_at` | datetime, **indexed** | When supporters can read a still-unpublished entry. |
| `access_tier` | string | Overrides the series tier. For a members-only entry, it's the tier needed permanently. |
| `members_only` | boolean | The entry never publishes and is always served through the gated path. |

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

Supporters reach these entries only through a site route that is always `no-store`, by convention `/early/...`:

```mermaid
sequenceDiagram
  actor Reader
  participant Page as Site route /early/...
  participant Pay as emdash-payments (hub)
  participant Rel as emdash-releases (hub)

  Reader->>Page: GET /early/<series>/<slug>
  Page->>Page: response is Cache-Control: private, no-store (always)
  alt no signed-in user
    Page-->>Reader: "Supporters read this early" + sign-in / support CTA
  else signed in
    Page->>Pay: handlePluginApiRoute(access/check, user, tier)
    alt not entitled
      Page-->>Reader: locked page + support CTA
    else entitled
      Page->>Rel: handlePluginApiRoute(gated/entry, series, slug)
      Rel-->>Page: entry + latest draft revision (only if early_access_at <= now)
      Page-->>Reader: full page
    end
  end
```

**Release.** At the scheduled time, core publishes the entry. From then on:
- it appears at its public URL, and the early route redirects there;
- `notify` reacts to the publish;
- public listings show nothing until release.

**Telling supporters (phase 2, built).** When an entry opens to supporters early, the holders of its tier get one email: its title and a link to the early route, nothing of the entry itself. No plugin calls another (P2), so trusted site code joins three hub-only routes in-process, through `sendSupporterEmails()` from `emdash-notify/astro`:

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
- **At most once.** The watermark and the run's progress live in notify under a lease, so runs never overlap and a run cut short continues. Notify keeps one delivery per (entry, address) and per (entry, user), keyed by hashes, so a repeated run or a reader with two payment addresses still gets one email. The first run only records the time. A Resend batch is keyed by its deliveries, marked with that key before the request, and retried alone under it.
- **Its own scope.** Each supporter address gets a `supporters` subscription record in notify: stopping supporter emails (manage page, `List-Unsubscribe`) is separate from the public announcements; payments' `emails/preferences` opt-out is honoured before the list reaches notify. Addresses never leave the server except to the email provider, and a delivery forgets its address once sent.
- **Running it.** The `supporterEmails()` plugin (native, from `emdash-notify/supporters`) runs the task on EmDash's own cron on both Node and Cloudflare. On Cloudflare a site can instead extend `EmDashWorker` and run `sendSupporterEmails()` from its own Cron Trigger (P21), which keeps the work out of EmDash's cron run; the demo site does that, and uses the plugin on Node.

### 7.2 Becoming a supporter with Stripe

```mermaid
sequenceDiagram
  actor Reader
  participant Comp as SupportButton (browser)
  participant Pay as emdash-payments
  participant Stripe

  Reader->>Comp: choose tier "Supporter"
  Comp->>Pay: POST checkout/create {tier} (private, session)
  Pay->>Stripe: Checkout Session (client_reference_id = userId, customer_email)
  Pay-->>Comp: { url }
  Comp->>Stripe: browser redirect to Checkout
  Stripe->>Pay: webhook (raw bytes) → verify → event "received"
  Pay->>Stripe: re-fetch subscription (authoritative state)
  Pay->>Pay: customer (CAS on email hash, userId) → subscription → grant → event "applied"
  Reader->>Pay: GET access/me (private) → grants by userId, then verified email
```

### 7.3 Patreon and Ko-fi

**Patreon**
- **Webhooks.** Handles `members:pledge:*` webhooks, verified with HMAC-MD5 through the toolkit's pure-JS MD5.
- **Nightly reconcile.** Uses API v2 (`currently_entitled_tiers`).
  - Each cron one-shot handles about 4–6 pages when sandboxed. Each page costs a secret read, a fetch and some writes, all within the 30-call budget. In-process, each one-shot handles more.
  - A cursor in storage keeps track of progress.
- **Matching.** Members are matched by email. Linking by "Sign in with Patreon" comes later.

**Ko-fi**
- **Webhooks.** Form-encoded, verified by `verification_token`. They cover donations, subscriptions and shop orders.
- **Subscription grants** expire after the billing month plus a grace period, unless they're renewed.

### 7.4 Reader sign-in and library

1. A reader enters their email on `/sign-in`.
2. The `emdash-readers` provider sends a magic link. On first use it creates a **Subscriber**, if the sign-up policy allows.
3. `Astro.locals.user` is then set on every page.
4. `emdash-bookmarks` components call private routes that receive `ctx.user`.
5. `payments` `access/me` resolves grants by **user ID first** ([§8](#8-identity-and-access-model)).

---

## 8. Identity and access model

- **Readers** are core EmDash **users** with the **Subscriber** role, created by the `emdash-readers` auth provider. Comments, `Astro.locals.user` and private plugin routes all work for them natively.

**Reader guard**
- Subscribers hold `content:read` and `media:read` by default. A Subscriber can also approve an OAuth device-flow code and mint a `content:read media:read` **bearer token**.
- Without a guard, a Subscriber's session or token can list the whole media library, including images of unpublished entries, and open the admin (V7, V12).
- The site calls `readerGuard()` from `emdash-readers` in its `src/middleware.ts`. It blocks readers from the media API, MCP and the admin, for both **sessions and bearer tokens**, since bearer auth also sets `locals.user`.
- With the guard on, the leak probe found **no leaks** for anonymous visitors, Subscriber sessions or Subscriber tokens, across 118 probes each (V12, local).
- `/_emdash/api/content*` stays open to readers, because it only returns **published** entries and supporter-only entries are never published.

**How a payment is linked to a reader**
1. **By user ID.** A checkout started while signed in carries `client_reference_id = userId`.
2. **By proven email.** Plugins can't see `emailVerified`, so the site passes it in hub calls. It's true by construction for magic-link readers.
3. **By linked email.** A reader who paid from another address (Patreon, Ko-fi, guest checkout) links it from `/account`. `payments` emails a confirmation link to that address and records it in `linked_emails` once it's confirmed.

**Gating**
- **Content** is gated in site routes (`getAccess()`) or hub-only plugin routes. A **public** plugin route never decides access.
- **Comments** are gated by the `payments` rule.
- **Feeds** are gated by per-reader tokens, which can be rotated.

**Caching**
- Every response that varies by reader, or must not be shared, sends `Cache-Control: private, no-store`.
- Public pages are cached. Signed-in readers also get the cached public HTML, which is correct because it's public. Confirmed on Cloudflare (V5): signed-in renders are never stored, but once an anonymous copy is cached, signed-in requests receive that copy. So any page that personalises on `locals.user` must not have a cache route rule at all, and must send `no-store`.
- Personal touches load client-side.

---

## 9. Payments design

### 9.1 Why one plugin owns money and access

Plugin storage is private, and cross-plugin calls only happen from trusted site code. If payments and access were separate plugins, the site would have to broker data between them on every access check. So `emdash-payments` owns the whole path from payment to grant.

It stays modular **inside**, at the library level. Each part sits behind an interface:
- provider adapters: `src/providers/{stripe,patreon,kofi}.ts`;
- the ledger: `src/ledger/*`;
- access rules: `src/access/*`.

Adding Polar or Paddle means adding one adapter file.

### 9.2 Ledger (plugin storage)

| Collection | Key | Indexes | Contents |
|---|---|---|---|
| `events` | `<provider>_<eventId>` | provider, state, receivedAt | `state`: `received` → `applied`, plus a payload summary |
| `customers` | `sha256(normalized email)` | **unique** userId, **unique** stripeCustomerId, **unique** patreonUserId | email, userId?, provider IDs |
| `linked_emails` | `sha256(email)` | userId | the user an extra email belongs to, and when it was confirmed |
| `subscriptions` | `<provider>_<id>` | customer, status, currentPeriodEnd | provider, tierId, status, period, `sourceUpdatedAt` |
| `orders` | `<provider>_<id>` | customer, createdAt | one-off payments (tips, product purchases) |
| `grants` | `<source>_<sourceId>_<tierOrProduct>` | customer, status, validUntil | kind (`tier` / `product`), validFrom, validUntil, `sourceUpdatedAt` |
| `tiers` | slug | rank | name, rank, provider mappings (Stripe price IDs, Patreon tier IDs, Ko-fi tier names) |
| `feed_tokens` | random token | userId | rotated on demand |

**Write rules**
- **Customers are keyed by an email hash** and written with `compareAndSet`, so two simultaneous webhooks for a new customer can't collide.
- **Grant and subscription writes check `sourceUpdatedAt`** with `updateIf`, so events that arrive out of order never overwrite newer state.
- **Stripe events trigger a re-fetch** of the authoritative object.

**Access decision**
1. Gather the reader's customers: by user ID, then by proven and linked emails.
2. Take their active grants (status active, `validUntil > now`).
3. Compare the highest tier rank against the required rank.

**As built (Stripe core, phase 2).** What changed from the table above:
- **Customers are keyed by provider customer ID** (`stripe:cus_…`), with indexed `userId` and `email` fields, not by an email hash. Provider IDs are stable while emails change, and two webhooks for the same customer still land on the same key. Writes merge field by field (`updateIf` with an existing-document guard, then `compareAndSet`), so an event that doesn't know the user never erases a link another event wrote. A customer matched by email counts only when it isn't linked to another user.
- **One grant per subscription, no separate `subscriptions` collection.** The grant (`stripe:sub_…`) carries the provider status, the period end and whether it renews, and records the provider *prices* paid for (`refs`, such as `stripe:price_…`), not a tier. Tiers map prices to access at check time, so changing a tier's prices applies to existing supporters at once. A price can belong to one tier only.
- **Every subscription event re-reads the subscription** (`expand[]=customer`), and the grant write is guarded by the time of that read (`sourceUpdatedAt`), so late and out-of-order events can't roll state back. Requests pin Stripe API version `2025-03-31.basil` (periods per subscription item); webhook payloads are read only for stable fields, in any version.
- **Access windows:** active and trialing subscriptions give access to the period end plus two days for the renewal to arrive (exactly the period end when cancelled at period end); `past_due` gives `graceDays` (default 3) from the start of the unpaid period; any other status ends access. Refunds and disputes don't revoke by themselves yet: cancelling the subscription immediately in Stripe does.
- **`orders` and `feed_tokens` aren't declared yet**; they come with one-off payments and gated feeds (`linked_emails` came with Patreon, below).
- **Events keep no personal data** (event ID, type, state, the object ID and a note) and are deleted after 90 days.

**As built (Patreon and linked emails, phase 2).**
- **Patreon webhooks** (`webhooks/patreon`) check `X-Patreon-Signature`, the hex HMAC-MD5 of the raw body keyed with the webhook secret, with the toolkit's pure-JS MD5 and constant-time compare (P11). Patreon sends no event ID, so a delivery is recorded as `patreon:<first 32 hex digits of SHA-256(trigger + "\n" + raw body)>`; Patreon's retries resend the same body and find the same record. Any `members:*` trigger (the six `members:` and `members:pledge:` ones) re-reads the member (`GET /api/oauth2/v2/members/{id}` with `currently_entitled_tiers`, `user` and `campaign`), so a late or repeated delivery can't roll anything back; a 404 ends the stored grant (Patreon deletes only memberships that never paid). Other triggers are recorded as ignored. A 503 from the route (not set up, or `STORAGE_INDEXES_NOT_READY`, P23) records nothing, and a failure to apply answers 500 with the event left `received`, so Patreon's retries (30 s up to a week) apply it.
- **Customers** are `patreon:<user id>` with the member's email (needs `campaigns.members[email]`, which a creator's own token has) and no user ID; they match readers by email only. **Grants** are `patreon:<member id>`, `kind: "membership"`, with refs `patreon:<tier id>` from `currently_entitled_tiers`. Validity comes from `patron_status`, `last_charge_status`, `next_charge_date` (or the last charge date plus `pledge_cadence` months) and `graceDays`; the plugin README has the table. Undated active memberships (gifts, trials) get 35 days from the read, renewed by the reconcile once they end within 14 days. Free members (no patron status) leave no records.
- **Nightly reconcile:** a recurring cron task (`15 3 * * *`) starts a pass over `GET /campaigns/{id}/members` (100 a page); each run reads up to five pages, keeps its cursor and the position within a page in KV (`state:patreon-reconcile`), and schedules a one-shot continuation a minute later until the pass ends (15 minutes after a retryable Patreon error; the next night after any other). A run plans for 24 bridge calls (P4): a page costs a fetch and one `getMany` of its grants; writes happen only for grants that change (customers in one `getMany` plus one `putMany`, grants one guarded write each), so the first import writes about 16 new patrons a run. It creates only grants that give access, so a campaign's past patrons aren't copied in, and it closes grants of patrons who left (`former_patron`) or stopped paying. A member missing from the list entirely keeps access only until the validity computed from its last read. `patreon/sync` (admin) starts a pass at once.
- **Tiers** take `patreonTiers` (tier IDs) next to `stripePrices`; a Patreon tier gives one site tier. Settings `patreonAccessToken` and `patreonWebhookSecret` are secrets; `patreonCampaignId` is plain. Stripe setup problems are listed unless only Patreon is set up; Patreon's only once one of its settings is filled in.
- **`linked_emails`** is declared, keyed by the SHA-256 (hex) of the normalised address, with indexed `userId`, `requestedBy` and `(status, expiresAt)`. A request (`emails/link`, `content:read`) writes a `pending` document and emails a link to the site page `linkConfirmPath` (default `/account/emails/confirm?token=…`) through `ctx.email` (capability `email:send`). The token is `<email key>.<expiry>.<HMAC over key, expiry and the requesting user ID>` under a random KV key, valid 24 hours, so it names neither the user nor the address and works only for the account that asked. The page confirms with a button calling `emails/confirm` (a private route; a plain link click can't send `X-EmDash-Request`, and a button keeps mail scanners from confirming), not a raw GET route with a 303 redirect. An address already confirmed for any account gets the same `{ ok: true }` and no email; requests are limited to 5 an hour per account and 3 emails an hour per address (silently). Confirmed addresses join the account email in `readerLedger`, so `access/check`, `access/me` and `getAccess` count them.
- **`account/export`** (hub-only) returns the reader's customers, memberships and linked emails in the purge-target shape; **`account/purge`** also deletes linked emails (`deleted.linked_emails`) and cancels nothing on Patreon. A patron's Patreon records come back on the next webhook or reconcile while they're still a patron, unlinked from any account.

**As built (one-off payments, refunds, Ko-fi and supporters, phase 2).**
- **`orders`** is declared, keyed `<provider>:<payment id>` (`stripe:pi_…`, or `stripe:cs_…` for a fully discounted checkout; `kofi:<kofi_transaction_id>`), with indexed `customer`, `email`, `paidAt` and `(visibility, paidAt)`. An order holds the amount (smallest unit), currency, kind (`tip`, `product`, `donation`, `shop`, `commission`), status (`paid`, `partially_refunded`, `refunded`, `disputed`), the amount refunded, the refs bought, the customer, user and email when known, and `visibility` (`public` only for Ko-fi donations marked public, the only orders that keep a name and message). No card or address data. Orders are written with an insert-if-absent, so a payment counts once whatever is redelivered. Subscription renewals (Stripe invoices, Ko-fi membership payments) aren't orders. The table's `customer`, `createdAt` index became these, and `public` became the string `visibility`, because boolean `where` values aren't safe to rely on across D1 and Postgres.
- **Grants gained `kind: "product"`** (no separate grant per tier or product, unlike the table above) and an optional sticky **`revokedReason`/`revokedAt`**. `isActive` treats a revoked grant as no access. Provider syncs (`writeGrant`, the Patreon reconcile) never write those two fields (`grantChanges` strips them), so only an admin clears them (`grants/clear-revocation`); `grants/revoke` sets one by hand.
- **Products** are a small `products` collection (slug → refs `stripe:price_…` and `kofi:shop:<direct link code>`), checked with `access/check { product }` and `getAccess(Astro, { product })`, rather than one-time prices in `tiers`: products have no rank, and a page asks for one by slug. A price or shop item belongs to one tier or one product, never both (`tiers/save` and `products/save` check each other). A purchase's grant (`stripe:pi_…`, `kofi:<transaction id>`) records the refs bought, so changing a product's items applies to earlier buyers, as for tiers. No end date, unless every Stripe price bought has `access_days` metadata.
- **One-off checkouts** use Checkout `mode=payment` with `customer_creation=always` (or the reader's customer), so every purchase and tip has a customer the ledger matches by user or email like a subscription. Tips use `price_data` (currency, `tipMin`/`tipMax`/`tipPresets` settings, `submit_type=donate`). `checkout.session.completed` and `checkout.session.async_payment_succeeded` in payment mode re-read the session (`expand[]=line_items&expand[]=payment_intent.latest_charge`); an `unpaid` session waits for the async event; the latest charge's refunds and disputes are applied at once, so a refund delivered before the checkout event still ends access.
- **Guest checkout** (`checkout/guest`, public) starts a tier, product or tip checkout with no user. Per-network limit: 5 an hour, keyed by an HMAC (under the plugin's KV link key) of the client's network from `routeCtx.requestMeta.ip` (IPv6 by /64, as in `emdash-readers`; skipped when EmDash resolves no IP); then optional Turnstile (`turnstileSecretKey`, siteverify on `challenges.cloudflare.com`); then a site-wide cap (`guestCheckoutsPerHour`, default 30, 0 = off), checked after Turnstile so failed checks can't use it up. Guests are matched later by email (account email or linked emails), as before.
- **Refunds and disputes.** `charge.refunded` (full: `refunded: true`) and `charge.dispute.created` mark the order (partial refunds only mark it; the refunded amount only grows; a disputed order stays disputed) and revoke the grant behind the payment: the product grant keyed by the payment intent, or for an invoice payment the subscription's grant. Path for the pinned `2025-03-31.basil`, where Charge and PaymentIntent lost `invoice`: charge (or dispute) → `payment_intent` → `GET /v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_…&expand[]=data.invoice` → the invoice's `parent.subscription_details.subscription`. Payloads from endpoints on older versions carry `charge.invoice`, read with `GET /v1/invoices/:id`. A dispute without `payment_intent` reads the charge first. A revocation for a subscription not yet stored writes a revoked stub (status ended, `sourceUpdatedAt` 0), so the subscription stays revoked when it arrives. Refunds of payments the plugin didn't make are ignored.
- **Ko-fi** (`webhooks/kofi`, public raw route): the form field `data` holds the JSON; `verification_token` is compared in constant time with the `kofiVerificationToken` secret (503 until set, 401 when wrong, nothing stored). Deliveries are recorded once by `message_id` (`kofi:<message_id>` events), payments once by `kofi_transaction_id`. Customers are `kofi:<first 32 hex of SHA-256(email)>`. Donations and commissions become orders; shop orders become orders plus a product grant with refs `kofi:shop:<direct_link_code>` (lowercased); membership payments write `kofi:member-<email hash>` grants with refs `kofi:<tier name>` (trimmed, spaces collapsed, lowercased; `tiers/save` takes `kofiTiers` names) valid to one month after the payment plus `graceDays`, written with the payment's `timestamp` as `sourceUpdatedAt`, so a late older payment never rolls a membership back. Ko-fi has no read API, no cancellations and no refunds: memberships lapse, and refunds are revoked by hand. Ko-fi resends a delivery that isn't answered 200 "a reasonable number of times with the same message_id" (its help centre), so a failure (500, left `received`) or a 503 before the plugin runs (P23) is applied on a retry.
- **Supporters.** `supporters/list` (hub-only) pages through active grants (50 a page: D1 allows about 100 bound parameters, and a page's addresses go into one `in` query), keeps those whose refs give the tier or a higher one, resolves each customer's user (directly, or through a confirmed linked email), and leaves out revoked grants and readers who opted out (`preferences`, keyed by user ID with the account email, set by `emails/preferences`), by user or by email; the `supporterEmails` setting (default on) can turn the route off. `supporters/wall` (public, cached 5 minutes) lists public Ko-fi donations' names and messages when `supporterWall` is on. `/astro` adds `getCheckoutOptions` and `getSupporterWall`.
- **`account/export`** adds orders and preferences; **`account/purge`** deletes the reader's orders and writes anonymised totals under random `anon:<hex>` keys (amount, currency, kind, status, amount refunded, and the day only; no payment ID, customer, user, email, name or message), deleting before writing so a failure loses totals rather than keeping personal data. It reports `deleted.orders`, `deleted.preferences` and `anonymised.orders`.
- **Bridge calls** of every new route and webhook are counted in `tests/routes-budget.test.ts`, normally and with every first conditional write lost to a concurrent writer; the largest is `account/purge` at 16 (one live subscription, 20 orders), then `checkout/guest` at 12 and a Stripe purchase webhook at 13.

**As built (admin pages and manual grants, phase 2).**
- **Block Kit admin.** The manifest declares seven `admin.pages` (`/overview`, `/tiers`, `/products`, `/supporters`, `/orders`, `/linked-emails`, `/webhooks`, all in a `Payments` sidebar group) and one widget (`supporters`), and the `admin` route (POST JSON, `plugins:manage`) answers every interaction (`src/admin-ui.ts`, pages in `src/pages/`). Pages are stateless: each answer is the whole page, rebuilt from what the interaction carries (filter forms' values, a button's `value`, a table cursor that also carries the filters). Forms get a fresh `block_id` per render (the admin keeps a form's state per `block_id`), and the edit form's `block_id` names what it edits. No repeaters in forms (P25): one field per kind of reference. Block Kit types are written out in `src/ui.ts` instead of a dependency on `@emdash-cms/blocks`; the sandboxed test host validates every response.
- **Manual grants** (`src/manual.ts`): customer `manual:user-<user id>` (matched by user ID) or `manual:email-<first 32 hex of SHA-256(email)>` (matched by proven addresses, like a patron); grant `manual:<customer id>.tier-<slug>` or `.product-<slug>`, `kind` `membership` or `product`, with the ref `tier:<slug>` or `product:<slug>`, which `tiersOf` and `productsOf` read directly (provider refs never start with those). Deterministic keys, so granting the same thing again replaces it (`put`, revocation cleared). `endsOn` (`YYYY-MM-DD`) gives access to the end of that day, UTC; no end date stores `validUntil` `9999-12-31T23:59:59.999Z`, because queries for current grants compare `validUntil` with now and a null never passes (exports and `access/me` show it as null). `note` and `grantedBy` (the admin's user ID) are kept; the note is in `account/export`. `parseGrantKey` accepts `manual:`. Purge, export, the sweep and `supporters/list` need no changes.
- **Tier prices.** `tiers/save` reads new Stripe prices (`GET /v1/prices/:id`, up to 12 a save, in parallel; prices already read stay, as a price's amount never changes) and stores `prices: { <price id>: { amount, currency, interval, intervalCount } }` on the tier. Unknown prices (404) and one-time prices are refused; other failures save the tier without the amount and say so. The restricted key needs Read for Prices.
- **Widget figures** (`src/stats.ts`): a pass over current grants (`status: active`, `validUntil > start`), ten pages of 100 a run, kept in KV (`state:supporter-stats`); cron task `stats` hourly at :40 starts one, `stats-next` continues a minute later until it ends; the widget counts inline the first time and on **Count again**. Per tier: active memberships, renewing ones (not cancelled at the period end, not manual), and Stripe list prices per month by currency; Patreon (whose tier amounts the plugin doesn't keep), Ko-fi and unread prices are counted as unpriced.
- **New indexes.** `grants`: `revokedAt`, `(status, createdAt)`, `(provider, status, createdAt)` (Supporters filters, newest first; revoked = `revokedAt > ""`); `events`: `(provider, receivedAt)`, `(provider, state, receivedAt)` (`events` takes `provider`); `orders`: `(kind, paidAt)`, `(status, paidAt)`.
- **Bridge calls** of every page load and action are counted in `tests/admin-budget.test.ts` on a busy site (1,200 current memberships, 1,100 orders); the largest are saving a tier with 20 new prices (17), granting by hand from a reader's page and the widget's **Count again** (15), and a counting run (14).

**As built (comment rule, feed tokens and components, phase 2).**
- **Supporter-only comments.** Settings `supporterCommentCollections` (collection slugs, comma separated) and `supporterCommentTier` (a slug; empty is any tier). The `comment:beforeCreate` hook (`errorPolicy: "abort"`, so a listed collection never fails open) refuses anonymous comments there, lets Contributors and above through (role from `ctx.users.get`, hence the new `users:read` capability), and checks everyone else with `readerLedger` + `decideAccess` (user ID, account email, confirmed linked emails), like `access/check`. Returning `false` makes EmDash answer `403 COMMENT_REJECTED` ("Comment was rejected"), which EmDash's `CommentForm` shows; the hook runs for every comment, staff included. No settings-change hook exists, so the rule is kept in module memory for 30 s (per process, or per sandbox isolate), refreshed by every `loadSettings`: a comment on an unlisted collection costs 0 bridge calls once cached, 1 otherwise; listed ones up to 7. A changed setting applies within 30 s.
- **`feed_tokens`** is keyed by **user ID** (one token per reader, insert-if-absent), not by the token as in the table above, and indexed by `tokenHash` (SHA-256 hex). The token (32 random bytes, lowercase base32) is stored as is, so the account page can show the URL again: it guards entries kept in the same database, so a hash would protect nothing against a database reader, and show-once would break every feed reader each time. Lookups go by the hash, then a constant-time compare. `feeds/token` (create or `rotate`), `feeds/revoke` (private), `feeds/verify` (hub-only; `{ token, tier?, product? }` → `{ ok, userId, tiers, products, readableTiers }`, access checked live, the same `{ ok: false }` for every failure). `account/purge` deletes it (`deleted.feed_tokens`), `account/export` says only whether it exists.
- **Tips** take an optional `message` (500 characters, Stripe metadata's limit), kept on the order, never public.
- **`/astro`** adds `verifyFeedToken`/`feedTokenFrom`/`privateFeedHeaders`, `getMyAccess`/`getLinkedEmails` (a reader's own route run in-process with the user as `handlePluginApiRoute`'s fifth argument, P29), and `prices` on `getTiers`. **Components** ship as `components/*.astro` (export `./components/*`, like `emdash-readers`), styled by `--mm-payments-*` custom properties; their logic is in `astro/ui.ts` (unit tested). `SupportButton`, `TipJar` and `Locked` hold nothing personal (the click asks the server), the account components render server-side and belong on uncached pages.
- **Bridge calls** (`tests/routes-budget.test.ts`): `feeds/verify` 8, `feeds/token` 3, the comment hook 0 / 1 / up to 7, `account/purge` now 17.

**As built (review fixes, phase 2, fix chunk F3).** From the P2-12a review (R-2, R-3, R-5, R-6, R-12 to R-16):
- **`tombstones`** (new collection, indexed `expiresAt`, pruned by the sweep) is what `account/purge` keeps, with no personal data: `purged:<SHA-256 of stripe:cus_…>` for each deleted Stripe customer (a year), which `saveCustomer` checks, so a Stripe event after a purge (its own cancellation, a late renewal or payment) is recorded as ignored instead of writing the user ID and email back (a payment becomes an order without customer, user, email or message); and `revoked:<SHA-256 of the grant key>` → reason (`refunded`, `disputed`, or `revoked by an admin` for an admin's own wording) and time (three years) for each deleted revoked grant, re-applied when a provider creates that grant again: `writeGrant`'s create path (Stripe, Ko-fi, the Patreon webhook) looks it up, and the reconcile reads a page's in one `getMany`. `grants/clear-revocation` deletes it. Manual grants leave none.
- **No records for subscriptions that give no access and that the ledger doesn't have** (`syncSubscription`, as the Patreon reconcile already did): an ended subscription seen for the first time writes no customer and no grant. A subscription checkout's customer is written by the subscription's sync (one `saveCustomer`, not two).
- **`readerLedger`** pages customers (100 a call) and reads grants by lists of at most 50 customers (D1's ~100 parameters, P43), newest first (`orderBy createdAt desc`), within a call budget (default 10 reads), and says whether it read everything (`complete`). Access checks read only grants that can give access (`status: "active"`); `account/purge`, `account/export` and the admin read every grant; `access/me` adds the newest 20 ended ones for its list.
- **`account/purge`** runs in steps that each finish before the next (grants, after cancelling live Stripe subscriptions; orders, found by customer and by proven address even when the customer is gone, anonymised in one `deleteMany` + `putMany`; customers; linked emails, preferences and the feed token), within 26 bridge calls, and answers `{ ok: false, error: "incomplete", deleted }` when a step can't finish; the next call carries on (readers retries `incomplete` up to 20 times and adds up the counts). Customers go after their grants and orders and linked emails last, because they're how a retry finds the rest. A failed cancellation deletes only the grants of subscriptions already cancelled (so a retry doesn't cancel them twice) and answers `stripe-error`. `account/export` reads within a budget and adds `truncated: true` when it couldn't read everything.
- **`stripeCustomerOf`** (checkouts and the portal) takes the customer linked to the user ID, else one with the account email linked to nobody, never one found only through a linked email: a checkout on it would set its `userId` (`client_reference_id`) for good. `access/me` adds `managedElsewhere` when a current Stripe membership is on such a customer; the portal doesn't open for it.
- **Refunds and disputes that overtake their checkout:** the plugin's one-off checkouts set `payment_intent_data.metadata.kind`, which Stripe copies to the Charge; a refund or dispute of such a charge whose order isn't recorded answers 500 so Stripe retries (a dispute reads the charge to see it), unless its customer was purged. Chosen over a revoked stub because the retry, once the order exists, corrects both the order's status and the access, and touches nothing for charges the plugin didn't make.
- **`checkout/guest`** reads the site-wide counter first (refusing `busy` without writing), then Turnstile, then the per-network limit, then counts the request site-wide. The hourly sweep runs within 26 calls and prunes expired limits (and tombstones) 100 a round until its budget is spent.
- **`emails/link`** answers `too-many` before anything that depends on the address. **`supporters/list`** resolves the account email of memberships linked to a user but no address (manual grants by user ID) with `ctx.users.get`, at most 12 a call, continuing on the same page with a `s<skip>.<cursor>` cursor. Setup problems are listed per provider once one of its settings is filled in; a site with none gets one problem naming all three.
- **Bridge calls** (`tests/review-fixes.test.ts`): the sweep 25 at most, one `account/purge` call 23 for 150 orders, 60 customers and 120 grants, `webhooks/patreon` 12; `account/purge` 18 and a Stripe purchase webhook 15 in `tests/routes-budget.test.ts`.

**As built (helpers for site templates, phase 2, fix chunk F6).** What the first site kit's template had worked around:
- **`BuyButton`** (one product: `checkout/product`, else `checkout/guest` or the sign-in page, like `SupportButton`) and **`SupportLinks`** (the creator's Patreon and Ko-fi pages). The components offer guest checkout only when it can work (`guestOffer`: off when the site needs Turnstile and the page has no site key).
- **Settings `patreonPageUrl` and `kofiPageUrl`** (`https://` only, parsed in code, type `url` in the admin form), public through `checkout/options`' `links`.
- **`getCommentRule(Astro, collection)`** in `/astro`, over the new hub-only `comments/rule` (0 to 2 bridge calls): `{ supportersOnly, tier, minRank }` from the hook's own cached rule; `minRank` is 0 (open), 1 (any tier), the tier's rank, or `Infinity` when the setting names no existing tier, matching `decideAccess` (tested against it).
- **`./astro/ui` is exported**, the components' DOM-free logic (`callRoute`, `startCheckout`, `signInUrl`, …), for sites' own components.

### 9.3 Webhook processing

1. **Verify the signature** over the raw bytes.
2. **Record the event** with `compareAndSet(eventKey, null, {state: "received"})`. If the event already exists:
   - with state **applied**, return 200;
   - with state **received**, it's a retry after a failure, so continue.
3. **Apply the event.** Re-fetch from the provider if needed, then write the customer, the subscription or order, and the grants.
4. **Mark it applied** with `updateIf(state == "received")`, then return 200.

**Failures** return 5xx, so the provider retries.

**Cost.** Measured on Workers Paid (V2): a sandboxed Stripe-style webhook used 8 bridge calls (9 with a re-fetch), a median of about 1 ms CPU, and a median of about 0.55 s wall time. Each bridge call is a ~60 ms D1 round trip. Stripe allows 20 s, so there's plenty of room, but anything heavier goes to cron.

### 9.4 Secrets and configuration

- **Secrets.** These are all `type: "secret"` settings, AES-GCM encrypted and shown only as "set" or "not set":
  - the Stripe **restricted** key;
  - webhook signing secrets;
  - Patreon tokens and webhook secret;
  - the Ko-fi verification token.
- **`allowedHosts`.** `api.stripe.com`, `www.patreon.com` and `ko-fi.com`. (As built: Ko-fi needs no API calls, so `ko-fi.com` isn't listed; `challenges.cloudflare.com` is, for Turnstile on guest checkouts.)
- **Tiers.** Set up in the admin, mapping each provider's price, tier or product IDs.

### 9.5 Lifecycle

| Event | Handling |
|---|---|
| **Stripe**: subscription created, renewed or updated | Re-fetch, then extend or update the grant |
| **Stripe**: cancellation | Valid until the end of the paid period |
| **Stripe**: refund or chargeback | Revoke |
| **Stripe**: failed payment | Grace period, then revoke |
| **Patreon**: pledge create, update or delete | Update the grant; confirmed by the nightly reconcile (as built: any `members:*` trigger re-reads the member) |
| **Ko-fi**: donation | Order, plus an optional "supporter wall" entry |
| **Ko-fi**: subscription payment | Grant for 1 month plus grace |
| **Ko-fi**: shop order | Product grant |
| `account/purge` | Cancel active Stripe subscriptions, then delete customers, linked emails, grants and feed tokens. Keep anonymised order totals. |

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
├─ e2e/                   Playwright tests against the fixture site
├─ docs/                  architecture.md, package guides
├─ .changeset/            independent versioning
└─ .github/workflows/     CI
```

**Tooling**
- pnpm 11 workspaces, TypeScript 7 (strict, `exactOptionalPropertyTypes`), Node ≥ 22.16.
- Biome formats and lints code and JSON. Markdown is left as written.
- Builds use `@emdash-cms/plugin-cli` for standard plugins and plain `tsc` for libraries. Native packages get a bundler only if one turns out to be needed.
- Tests use vitest with `@emdash-cms/plugin-test`, plus Playwright.

**CI**
1. Lint and typecheck.
2. **Neutrality check.** No package depends on, or mentions, a site kit or a vertical.
3. Unit tests.
4. Fixture-site e2e with plugins **in-process**, then again with plugins **sandboxed** under workerd.
5. **Leak suite** (`e2e/leak-probe.mjs`). As a Subscriber and as an anonymous visitor, confirm that no scheduled or members-only entry, image or field is reachable through REST, search, feeds, sitemap, OG, `nav` or the media API. The probe exists now; it joins CI once `emdash-readers` can create reader sessions on the demo site.
6. A compatibility run against the latest EmDash minor, driven by Renovate.
7. **Cloudflare preview.** Runs on demand and nightly once an account token is configured.

**Releases**
- changesets publish each package independently to npm. Standard plugins also go to the EmDash registry.
- Every PR publishes **preview builds** through pkg.pr.new, so site kits can test unreleased changes before they ship.

**Working with site kits**
- `emdash-webcomic-kit` depends on **published** versions and moves forward with Renovate.
- **Local development.** Check out both repos side by side (`~/…/emdash-plugins`, `~/…/emdash-webcomic-kit`). The kit's opt-in `dev:link` script links local builds.
- **Breaking changes** ship with a changeset and a migration note, and the kit picks them up in a dedicated PR.

---

## 12. Conventions

**Naming**
- Packages: `@matterandmotion/emdash-<name>`.
- Plugin IDs for config installs: `mm-<name>`, for example `/_emdash/api/plugins/mm-payments/webhooks/stripe`.
- Registry installs get an `r_…` ID, which the `/astro` helpers resolve. Use **one install path per site**.

**Compatibility.** Each package declares `peerDependencies: { emdash: "^1.6.0" }` and manifest `requires: { "env:emdash": ">=1.6.0" }`. The range is widened only after CI passes.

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
- Every plugin has an admin JSON export route.
- Plugins that store per-reader data have a hub-only `account/purge` route.
- Every plugin offers an optional uninstall cleanup.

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
| **2** (next) | `emdash-readers`, `emdash-bookmarks`, `emdash-releases`, `emdash-payments` | Early access works end to end with Stripe and Patreon on Cloudflare, and the leak suite passes |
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

V3 (animated GIF and large-image transforms on Cloudflare) is tracked in `emdash-webcomic-kit`.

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

Site-kit decisions (D13, D15, D18, D20) are in the `emdash-webcomic-kit` architecture document.
