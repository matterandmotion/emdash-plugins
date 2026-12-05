# @matterandmotion/emdash-releases

Release schedules, early access and members-only entries for any [EmDash CMS](https://github.com/emdash-cms/emdash) collection. Supporters read a scheduled entry a few days before it goes public, members-only entries are never published at all, and each series can have a posting schedule, a hiatus and an alert when its queue runs low. Works for chapters of a story, podcast episodes, newsletters, course lessons, and anything else released on a schedule.

> **Status: pre-release (0.x).** Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-releases
```

```js
// astro.config.mjs
import releases from "@matterandmotion/emdash-releases";

emdash({ database, storage, plugins: [releases] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [releases]`). Use one install path per site.

## How it works

- **Unreleased entries stay unpublished.** An early-access entry is *scheduled* for its public release, and a members-only entry stays a *draft*. Neither shows up in listings, feeds, search, the sitemap, the REST API or structured data, because EmDash only serves published entries.
- **Supporters read them through a site route** that is never cached, by convention `/early/<slug>`. The route asks the plugin for the entry (a hub-only route that readers can't call), checks the reader's access itself, and only then renders the content.
- **When an entry is scheduled**, the plugin sets its `early_access_at` to the release time minus the series' `early_access_days`, unless an editor already typed a date. Rescheduling recomputes a date the plugin set, and keeps one an editor set.
- **At release**, EmDash publishes the entry on schedule, its early-access window closes, and an old early-access link redirects to the public page.
- **Members-only entries** are drafts with `members_only` ticked. Only the entry's own box counts, so an unfinished draft is never shown to supporters.
- **Pages show the latest edits.** Unpublished entries keep their edits in a draft revision, and the plugin reads that, not the text the entry was created with.

The plugin decides *what* is open and *when*. Whether a reader may read it (their tier) is the site's call, for example through `emdash-payments`.

## Release schedules

A series can have a posting schedule in `release_schedule`: days and a 24-hour time, with an optional time zone (the `timeZone` setting otherwise).

| Schedule | Means |
|---|---|
| `Mon, Thu 09:00` | Mondays and Thursdays at 09:00 |
| `weekdays 07:30 Europe/London` | Monday to Friday at 07:30 London time |
| `daily 18:00 UTC` | Every day at 18:00 UTC |
| `Sat` | Saturdays at 09:00 |

Times follow the zone's daylight saving: a time skipped when clocks go forward moves to the hour after.

- **Slots.** `slots/reserve` holds the series' next free release times for a while (30 minutes by default), for a bulk upload to schedule into. A slot is free when no scheduled entry of the series and no other live hold uses it, so two uploads can't take the same time. Scheduling an entry at a held time ends that hold; `slots/release` lets go of the rest.
- **Hiatus.** Tick `on_hiatus` to pause a series. With `hiatus_until`, the hiatus ends by itself and slots start after that date; without it, slots can't be reserved. `hiatus_note` is shown to readers.
- **Low-buffer alerts.** Every hour the plugin counts each scheduled series' queued entries. When a series that isn't on hiatus has fewer than `bufferThreshold`, it emails `alertEmail` (through the site's own email settings), at most once a day per series. The admin overview shows the same report.
- **Status.** The public `status` route and `getReleaseStatus()` give a series' schedule, hiatus and next release time, for a banner or countdown. They never say what is scheduled.

```astro
---
import { getReleaseStatus } from "@matterandmotion/emdash-releases/astro";
const status = await getReleaseStatus(Astro, { series: "the-long-road" });
---
{status?.onHiatus ? <p>On hiatus. {status.hiatusNote}</p> : <p>New chapters {status?.schedule}</p>}
```

## Content model

Plugins can't create fields, so your site's schema (seed or admin) provides them. `@matterandmotion/emdash-releases/profile` exports `releaseProfile()`, which setup tools can apply.

| Where | Field | Type | Notes |
|---|---|---|---|
| Each installment collection | `early_access_at` | datetime | When supporters can read it. Filled in on scheduling; editable. |
| | `access_tier` | string | The tier needed, overriding the series. Optional. |
| | `members_only` | boolean | A draft supporters can read and that never goes public. |
| | `series` (setting `seriesField`) | string | The series whose settings apply. |
| The series collection | `early_access_days` | integer | Days of early access before release; 0 or empty means none. |
| | `early_access_tier` | string | The tier needed for the series' early access. |
| | `release_schedule` | string | Posting days and time, such as `Mon, Thu 09:00`. Optional. |
| | `on_hiatus` | boolean | Pauses the series. |
| | `hiatus_until` | datetime | When the hiatus ends. Optional. |
| | `hiatus_note` | string | Shown to readers during the hiatus. Optional. |

Without a series field, an entry still gets early access from a date typed into `early_access_at`.

## Site pages

The `/astro` helpers call the plugin in-process, so readers never reach its routes:

```astro
---
// src/pages/early/[slug].astro
import { getEarlyEntry, noStore } from "@matterandmotion/emdash-releases/astro";

noStore(Astro); // Cache-Control: private, no-store
const result = await getEarlyEntry(Astro, {
	collection: "chapters",
	slug: Astro.params.slug,
	// Your access check; it only runs when the entry is open.
	canRead: async (tier) => userHasTier(Astro.locals.user, tier),
});
if (result.state === "released" && result.url) return Astro.redirect(result.url);
if (result.state === "not-found" || result.state === "released") return Astro.rewrite("/404");
---
```

**Safe by default.** Only an `open` result says what the entry is. In every other state the result holds no title, slug or content, so a page that renders whatever it gets back can't show an entry to a reader without access, and reading `result.title` before checking `result.state === "open"` is a type error.

`result.state` is one of:

| State | Meaning | Fields |
|---|---|---|
| `open` | The reader may read it. | The summary, plus `slug`, `title` and `data` (the entry's latest fields). |
| `locked` | Open, but `canRead` said no: show a sign-in or support prompt. | The summary only. |
| `not-yet` | Scheduled, but early access starts at `result.earlyAccessAt`. | The summary only. |
| `released` | Already public. | `url`, for a redirect. |
| `not-found` | No early-access or members-only entry by that slug. | None. |
| `unavailable` | The plugin couldn't be reached. | None. |

The summary (`GatedSummary`) is what a locked page legitimately needs: `kind` (`early` or `members`), `collection`, `id`, `series`, `tier`, `earlyAccessAt` and `releaseAt`. It has no slug, because slugs are usually made from the title. `canRead(tier, summary)` gets the same summary, and only runs once the entry is open.

`listEarlyAccess()` lists what readers with access can open now (early access that has started, and members-only entries), without content, for a supporters' page. It takes the same access check, run once per entry. Entries it allows come back `open`, with `slug` and `title` for a link; the rest come back `locked`, with the summary only, so the page can say "3 more for supporters" without naming them. Pass `canRead: () => false` for counts only.

```astro
---
// src/pages/early/index.astro
const items = await listEarlyAccess(Astro, {
	collection: "chapters", // also series?, limit? (20, at most 100), membersOnly?
	canRead: tierCheck(Astro),
});
const open = items.filter((item) => item.state === "open");
const locked = items.length - open.length;
---
{open.map((item) => <a href={`/early/${item.slug}`}>{item.title}</a>)}
```

A page that varies by reader must not have a route cache rule: once an anonymous copy is cached, signed-in requests get that copy.

## Emailing supporters

Plugins can't call each other, so telling supporters that an entry has opened to them is site code: `sendSupporterEmails()` from `@matterandmotion/emdash-notify/astro` (or its `supporterEmails()` plugin) reads the hub-only `gated/opened` route, lists the supporters of each entry's tier through `emdash-payments`, and queues one email per entry through `emdash-notify`. See the notify README.

`gated/opened` `{ since, until?, cursor?, limit? }` lists early-access entries that opened in `(since, until]`, oldest first, up to 20 a page: `{ ok, items, cursor, since, until }`, each item with `collection`, `id`, `slug`, `series`, `title`, `tier`, `earlyAccessAt`, `releaseAt` and `openAt`, and no content. The titles are there for emails to the entry's supporters; never hand the items to a page. An entry "opens" at its `earlyAccessAt`, or when it was scheduled if its early access had already started by then (an entry scheduled for tomorrow with three days of early access), so neither kind is missed. `until` defaults to a minute ago, so a window being saved while the route reads isn't skipped; it can't be later than now. Each entry's row is checked again, so one that was released, unscheduled or trashed since is left out.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `collections` | (auto) | Comma-separated. Empty means every collection with an `early_access_at` date field. |
| `seriesField` | `series` | The entry field naming its series. |
| `seriesCollection` | `series` | One entry per series, matched by slug. |
| `defaultTier` | (none) | The tier when neither the entry nor its series names one. Empty lets the site decide. |
| `timeZone` | `UTC` | For schedules that don't name a zone. |
| `bufferThreshold` | `2` | Alert below this many scheduled entries; `0` turns alerts off. |
| `alertEmail` | (none) | Where alerts go. Needs the site's email set up (EmDash's email settings). |

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST gated/entry` | Hub-only | `{ collection, slug }` or `{ collection, id }`: the entry's state; once open, its title, slug and latest fields, whatever the reader's tier. Before then, the summary only. |
| `POST gated/list` | Hub-only | `{ collection?, series?, limit?, membersOnly? }`: what readers with access can open now, with titles and slugs, without content. |
| `POST gated/opened` | Hub-only | `{ since, until?, cursor?, limit? }`: early-access entries that opened in `(since, until]`, with titles, without content, for emailing supporters. Errors: `invalid-since`, `invalid-until`, `invalid-cursor`. |
| `GET status?series=` | Public | Schedule, hiatus and next release time. Cached for a minute. |
| `POST slots/reserve` | Administrators | `{ collection, series, count?, after?, minutes? }`: holds up to 12 free release times. Returns `{ ok, slots, token, expiresAt }`, or `{ ok: false, error }` with `no-schedule`, `invalid-schedule`, `hiatus` or `not-managed`. |
| `POST slots/release` | Administrators | `{ token }`: lets go of a hold's unused slots. |
| `POST overview` | Administrators | Setup problems, counts, upcoming early access and the buffer report. |
| `POST rebuild` | Administrators | Re-reads scheduled entries, five per call; repeat with the returned `next` until it is null. Run it after installing the plugin on a site with scheduled entries, or after changing a series' early-access days. |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process. They answer with titles (supporter feeds and emails need them), and the plugin can't know who the page is for, so site code shows an entry only after its own access check. The `/astro` helpers do that for you; call the routes directly only for things like a supporters' email or private feed, and check each entry's tier there.

## Hooks

| Hook | Does |
|---|---|
| `content:afterSchedule` | Sets `early_access_at` and opens the window. |
| `content:afterSave`, `afterUnschedule`, `afterUnpublish`, `afterRestore` | Refreshes the window (members-only drafts, tier and date edits). |
| `content:afterPublish` | Closes the window; on the series collection, refreshes the cached series settings. |
| `content:afterDelete` | Closes the window (trash) or removes it (permanent delete). |
| `cron` (`buffer-check`, hourly) | Drops expired slot holds and sends low-buffer alerts. |

## Data and limits

- **Storage:** one `windows` document per entry that is or was in early access or members-only, and one `slots` document per held release time.
- **KV:** the published series' release settings (refilled on a miss and every hour), one-minute status answers, and the day each series was last alerted about.
- Counting scheduled entries reads up to 500 per run; on a larger queue the counts stop there.
- Capabilities: `content:read`, `content:revisions:read`, `content:write` (to set `early_access_at`), `schema:read` and `email:send` (alerts).
- Members-only drafts that existed before the plugin was installed are picked up the next time they are saved.

## Upgrading from an earlier pre-release

- **Run `rebuild` once.** Early-access windows stored before `openAt` existed get it the next time their entry is saved, or from `rebuild` (repeat with `next` until it is null). Until then `gated/opened` doesn't list them, so supporter emails skip them. An entry whose early access has already started gets the time its window was last stored; one still waiting gets its `earlyAccessAt`.
- **`getEarlyEntry()` results.** `locked` and `not-yet` no longer carry `title` or `slug`; read them only from an `open` result. The exported `GatedSummary` type lost both fields; `GatedEntry` has them.
- **`listEarlyAccess()` needs `canRead`**, and returns `{ state: "open" | "locked", … }` items: replace a page's own per-item tier check with `canRead: tierCheck(Astro)`, and filter on `item.state === "open"`.

## License

MIT
