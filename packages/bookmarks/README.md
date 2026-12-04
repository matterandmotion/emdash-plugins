# @matterandmotion/emdash-bookmarks

Bookmarks, reading progress ("continue reading") and follows for readers of any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Signed-in readers keep them in their account; visitors who aren't signed in keep them in their browser, and they move to the account the first time the reader loads a page signed in. Works for chapters of a story, podcast episodes, course lessons, articles, and anything else people come back to.

> **Status: pre-release (0.x).** Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-bookmarks
```

```js
// astro.config.mjs
import bookmarks from "@matterandmotion/emdash-bookmarks";

emdash({ database, storage, plugins: [bookmarks] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [bookmarks]`). Use one install path per site.

Readers are EmDash users: any signed-in role can use it, including Subscribers (for example from `emdash-readers`' magic-link sign-in).

## How it works

- **Three things per reader**, keyed by their EmDash user ID:
  - **bookmarks** of entries;
  - **reading progress**: the last entry read in each series, with a position (a page index, a scroll fraction, or any number the site chooses). Entries without a series keep their own progress;
  - **follows** of a series, or of a whole collection.
- **Only published entries.** Before storing anything about an entry, the plugin checks that it exists and is published. Drafts, scheduled entries, trashed entries and unknown IDs all get the same `not-found`, so the routes can't be used to find out what is unpublished. A series or collection can be followed once it has a published entry. Entries readers can open early (`emdash-releases`) can be bookmarked once they're public.
- **Readers only see their own.** Every reader route works on the signed-in user's data; none takes a user ID from the request.
- **Caps.** Each reader can keep up to 500 bookmarks, progress in 100 series and 100 follows (settings). The counts change only through guarded atomic writes, so parallel requests can't go past a cap. If a count ever drifts (a request that stopped halfway), it's recounted when the reader reaches the cap, so nobody is locked out.
- **Guests.** The browser script keeps a signed-out visitor's choices in `localStorage` (up to 50 bookmarks, 20 progress entries and 20 follows) and merges them into the account after sign-in. See [Guest mode](#guest-mode).

## Buttons on cached pages

The browser script sets up bookmark and follow buttons and records reading progress. It loads the reader's state after the page, so entry pages stay cacheable. It's a plain ES module with no dependencies and no build step:

```astro
---
// On an entry page
const { id, series } = entry.data;
---
<button type="button" data-mm-bookmark data-collection="chapters" data-id={id}>Bookmark</button>
<button type="button" data-mm-follow data-collection="chapters" data-series={series}>Follow</button>
<span data-mm-progress data-collection="chapters" data-id={id} data-series={series} data-track="scroll" hidden></span>

<script>
	import { initBookmarks } from "@matterandmotion/emdash-bookmarks/browser";
	initBookmarks();
</script>
```

| Attribute | On | Means |
|---|---|---|
| `data-mm-bookmark` | a button | Toggles a bookmark of `data-collection` / `data-id` (the entry's ID, not its slug). |
| `data-mm-follow` | a button | Toggles a follow of `data-series` in `data-collection`, or of the whole collection without `data-series`. |
| `data-mm-progress` | any element | Records the reader is at `data-id`. `data-position="3"` stores a number you choose; `data-track="scroll"` stores how far down the page they scrolled (0 to 1), when they leave. Give `data-series` for entries in a series. |

Buttons get `aria-pressed`, and `<html>` gets `data-mm-bookmarks="account"` or `"guest"`. The script sends events on `document`:

| Event | `detail` |
|---|---|
| `mm-bookmarks:ready` | `{ signedIn }` |
| `mm-bookmarks:change` | `{ kind, collection, id?, series?, on }` |
| `mm-bookmarks:merged` | `{ merged, skipped }` after guest data moved to the account |
| `mm-bookmarks:error` | `{ kind, error, limit? }`: `limit` (the account is full), `guest-limit`, `not-found`, `sign-in` or `network` |

`initBookmarks({ endpoint, root, signedIn })` takes the route base for registry installs (`/_emdash/api/plugins/r_…`), an element to search instead of the whole document, and `signedIn: false` on uncached pages that know the visitor is signed out. Otherwise the script asks the server, so a signed-out visitor's browser logs one 401 per page that has buttons.

## Guest mode

Signed-out visitors' choices go to `localStorage["mm-bookmarks:guest"]`:

```json
{
	"v": 1,
	"bookmarks": [{ "collection": "chapters", "id": "01JD…", "at": "2026-12-04T10:00:00.000Z" }],
	"progress": [
		{ "collection": "chapters", "id": "01JD…", "series": "the-long-road", "position": 0.4, "at": "…" }
	],
	"follows": [
		{ "collection": "chapters", "series": "the-long-road", "at": "…" },
		{ "collection": "posts", "series": null, "at": "…" }
	]
}
```

The browser keeps at most 50 bookmarks, 20 progress entries (one per series, the oldest dropped first) and 20 follows; more bookmarks or follows are refused with `guest-limit`.

**Merging.** On the first page load where the reader is signed in, the script sends the guest data to the `merge` route, six items per request, and removes what was sent from the browser. The route:
- checks every item like a normal write (valid IDs, entry published, series or collection followable) and reports the rest as skipped (`invalid`, `not-found`);
- adds bookmarks and follows the account doesn't have yet, keeping the guest's time;
- replaces the account's progress in a series only with newer guest progress, and keeps the newest when several guest items fall in one series;
- stays within the caps: items beyond them are skipped as `limit` (the account keeps what it had);
- is idempotent: items the account already has count as `unchanged`, so a repeated or interrupted merge changes nothing twice.

Items skipped as `busy` (the account's counts kept changing under parallel requests) stay in the browser for the next page load; everything else is removed. `mergeGuest()`, `readGuest()` and `clearGuest()` are exported for sites that want their own flow.

## Server-side helpers

For pages that are personal anyway (a library or account page), the `/astro` helpers read the signed-in reader's data in-process and resolve entries through EmDash's own queries, so only published entries come back:

```astro
---
// src/pages/library.astro
import { getBookmarks, getContinueReading, getFollows, noStore } from "@matterandmotion/emdash-bookmarks/astro";

noStore(Astro); // Cache-Control: private, no-store
const reading = await getContinueReading(Astro, { limit: 6 });
const { items: bookmarks, cursor } = await getBookmarks(Astro, { limit: 20 });
---
{reading.map((item) => <a href={`/chapters/${item.entry.data.slug}`}>{item.entry.data.title}</a>)}
```

| Helper | Returns |
|---|---|
| `getContinueReading(Astro, { limit? })` | The reader's latest progress per series, newest first, each with `entry`. |
| `getBookmarks(Astro, { collection?, limit?, cursor? })` | `{ items, cursor }`: bookmarks newest first, each with `entry`. |
| `getFollows(Astro, { limit?, cursor? })` | `{ items, cursor }`: followed series and collections. |
| `getBookmarkState(Astro, { collection, id?, series? })` | `{ signedIn, available, bookmarked, followsSeries, followsCollection, progress }` for one entry. |
| `bookmarksEndpoint({ pluginId? })` | The route base, for the browser script. |
| `noStore(Astro)` | Marks the response `private, no-store`. |

They return empty results for signed-out visitors. A page that uses them must not have a route cache rule: once an anonymous copy is cached, signed-in requests get that copy.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `collections` | (all) | Comma-separated collections readers may bookmark and follow. Empty allows every collection. |
| `seriesField` | `series` | The entry field naming its series. It must be indexed for series follows. |
| `maxBookmarks` | `500` | Per reader, 1 to 1000. |
| `maxProgress` | `100` | Series (or entries) per reader, 1 to 500. |
| `maxFollows` | `100` | Per reader, 1 to 500. |

## Routes

All reader routes are `POST`, need a signed-in user (`content:read`, which Subscribers hold) and the `X-EmDash-Request: 1` header, and answer `401` otherwise. They return `{ ok: true, … }` or `{ ok: false, error }`, with `error` one of `invalid`, `not-found`, `limit` (with `limit`), `invalid-cursor` or `too-many`.

| Route | Body | Returns |
|---|---|---|
| `bookmarks/add` | `{ collection, id }` | `{ bookmarked, created }` |
| `bookmarks/remove` | `{ collection, id }` | `{ bookmarked: false, removed }` |
| `bookmarks/list` | `{ collection?, cursor?, limit? }` | `{ items, cursor }`, newest first, up to 50 per page |
| `progress/set` | `{ collection, id, position? }` | `{ progress }` |
| `progress/get` | `{ collection, series }` or `{ collection, id }` | `{ progress }` or `{ progress: null }` |
| `progress/remove` | `{ collection, series }`, or `{ collection, id }` outside a series | `{ removed }` |
| `progress/list` | `{ cursor?, limit? }` | `{ items, cursor }`, most recent first |
| `follows/add` | `{ collection, series? }` | `{ following, created }` |
| `follows/remove` | `{ collection, series? }` | `{ following: false, removed }` |
| `follows/list` | `{ cursor?, limit? }` | `{ items, cursor }`, newest first |
| `state` | `{ collection, id?, ids?, series? }` | `{ bookmarked: [ids], followsCollection, followsSeries, progress }` for a page (up to 50 IDs) |
| `merge` | `{ bookmarks?, progress?, follows? }`, at most 6 items | `{ merged, unchanged, skipped }` |
| `account/export` | `{ userId, email? }` (hub-only) | `{ ok: true, data: { bookmarks, progress, follows } }` |
| `account/purge` | `{ userId, email? }` (hub-only) | `{ ok: true, deleted: { bookmarks, progress, follows } }` |
| `overview` | (admins) | Settings in effect and totals. |

## Account export and deletion

`account/export` and `account/purge` are hub-only (`plugins:manage`): site code, such as `emdash-readers`' account deletion, calls them in-process. Data is keyed by user ID, so `email` is accepted and ignored. A second purge succeeds with zero counts. A purge deletes up to about a thousand documents per call (more than the default caps allow); a reader with more gets `{ ok: false, error: "incomplete", deleted }`, and calling it again finishes the job.

```js
readers({ purgeTargets: ["mm-payments", "mm-bookmarks", "mm-notify"] });
```

## Data and limits

- **Storage:** one `bookmarks` document per reader and entry, one `progress` document per reader and series, one `follows` document per followed series or collection, and one `readers` document per reader with their counts. Every query filters on the reader's ID through a composite index.
- **Requests:** a write takes about four storage and content reads and writes, and a merge of six items about twenty, within a sandboxed request's 30. An account purge stops after 24 and answers `incomplete` (see above).
- Capabilities: `content:read`.

## License

MIT
