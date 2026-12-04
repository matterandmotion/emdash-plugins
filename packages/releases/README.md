# @matterandmotion/emdash-releases

Early access and members-only entries for any [EmDash CMS](https://github.com/emdash-cms/emdash) collection. Supporters read a scheduled entry a few days before it goes public, and members-only entries are never published at all. Works for chapters of a story, podcast episodes, newsletters, course lessons, and anything else released on a schedule.

> **Status: pre-release (0.x).** Settings and routes may change between minor versions. Release schedules (posting slots, hiatus mode and low-buffer alerts) come next.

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

`result.state` is one of:

| State | Meaning |
|---|---|
| `open` | The reader may read it; `result.data` has the entry's latest fields. |
| `locked` | Open, but `canRead` said no: show a sign-in or support prompt. |
| `not-yet` | Scheduled, but early access starts at `result.earlyAccessAt`. |
| `released` | Already public, at `result.url`. |
| `not-found` | No early-access or members-only entry by that slug. |
| `unavailable` | The plugin couldn't be reached. |

`listEarlyAccess(Astro, { collection?, series?, limit?, membersOnly? })` lists what readers with access can open now, without content, for a supporters' page.

A page that varies by reader must not have a route cache rule: once an anonymous copy is cached, signed-in requests get that copy.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `collections` | (auto) | Comma-separated. Empty means every collection with an `early_access_at` date field. |
| `seriesField` | `series` | The entry field naming its series. |
| `seriesCollection` | `series` | One entry per series, matched by slug. |
| `defaultTier` | (none) | The tier when neither the entry nor its series names one. Empty lets the site decide. |

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST gated/entry` | Hub-only | `{ collection, slug }` or `{ collection, id }`: the entry's state, and its latest fields once open. |
| `POST gated/list` | Hub-only | What readers with access can open now. |
| `POST overview` | Administrators | Setup problems, counts and upcoming early access. |
| `POST rebuild` | Administrators | Re-reads scheduled entries, five per call; repeat with the returned `next` until it is null. Run it after installing the plugin on a site with scheduled entries, or after changing a series' early-access days. |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process.

## Hooks

| Hook | Does |
|---|---|
| `content:afterSchedule` | Sets `early_access_at` and opens the window. |
| `content:afterSave`, `afterUnschedule`, `afterUnpublish`, `afterRestore` | Refreshes the window (members-only drafts, tier and date edits). |
| `content:afterPublish` | Closes the window; on the series collection, refreshes the cached series settings. |
| `content:afterDelete` | Closes the window (trash) or removes it (permanent delete). |

## Data and limits

- **Storage:** one `windows` document per entry that is or was in early access or members-only.
- **KV:** the published series' early-access settings, refilled on a miss.
- Capabilities: `content:read`, `content:revisions:read`, `content:write` (to set `early_access_at`) and `schema:read`.
- Members-only drafts that existed before the plugin was installed are picked up the next time they are saved.

## License

MIT
