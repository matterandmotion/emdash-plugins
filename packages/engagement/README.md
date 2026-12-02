# @matterandmotion/emdash-engagement

Likes, view counts and "most popular" lists for [EmDash CMS](https://github.com/emdash-cms/emdash) entries. Counting happens in the browser after the page loads, so pages stay fully cacheable. No cookies, and no IP addresses stored.

> **Status: pre-release (0.x).** Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-engagement
```

```js
// astro.config.mjs
import engagement from "@matterandmotion/emdash-engagement";

emdash({ database, storage, plugins: [engagement] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [engagement]`). Use one install path per site.

## The component

```astro
---
import Engagement from "@matterandmotion/emdash-engagement/astro/Engagement.astro";
---
<Engagement collection="posts" id={entry.data.id} />
```

It shows a like button and the view count. After the page loads it:
- fetches the counts (cached for 30 seconds);
- sends one view per entry per day from each browser;
- sends a like on click, and remembers it in the browser's local storage so the button stays pressed;
- remembers the highest counts it has shown, so a reload within the 30-second cache never shows fewer views than the visitor just saw.

Props: `collection`, `id` (the entry's ID, not its slug), `countView` (default `true`), `showViews` (default `true`), `likeLabel`, `viewLabel` and `viewsLabel` (the words after a count of one and any other count, chosen by the page language's plural rules), and `pluginId` for registry installs. Style it through the `mm-engagement` classes, `--mm-engagement-font-size` and `--mm-engagement-liked`. Without JavaScript it stays hidden.

## Popular lists

Server code reads top lists and counts in-process:

```astro
---
import { getTopEntries } from "@matterandmotion/emdash-engagement/astro";
import { getEmDashEntry } from "emdash";

const top = await getTopEntries(Astro, { collection: "posts", by: "views", period: "week", limit: 5 });
const entries = (await Promise.all(top.map(({ id }) => getEmDashEntry("posts", id)))).flatMap(
	({ entry }) => (entry ? [entry] : []),
);
---
```

Look each ID up before showing it: an entry may have been unpublished since it was counted, and `getEmDashEntry` returns only published entries.

| Helper | Returns |
|---|---|
| `getTopEntries(Astro, { collection, by?, period?, limit? })` | `[{ id, likes, views }]`, by `"views"` (default) or `"likes"`, for `"all"` time (default) or this `"week"` (ISO week, UTC) |
| `getCounts(Astro, { collection, ids })` | `{ [id]: { likes, views } }` for up to 50 entries |
| `engagementEndpoint({ pluginId? })` | The routes' base path, for your own browser code |

## How counting works

- **Visitors** are a hash of IP address and user agent under a salt that changes every day (UTC) and is then discarded. A hash can't be reversed into an address or linked across days.
- **Bots** (crawlers, link previews, scripts, requests without a user agent) aren't counted.
- **Only published entries** are counted, in the collections you choose.
- **Likes:** one per visitor, entry and day on the server; the browser remembers a like for good. Think of them as applause rather than a vote: a visitor on a new device or a new day can like again.
- **Views:** the component sends at most one a day per browser. The server also caps each visitor at 300 views and 60 likes an hour.
- **Periods:** each like and view updates an all-time counter and one for the current ISO week. Weekly counters older than eight weeks are deleted.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `collections` | *(empty)* | Comma-separated collections to count. Empty counts every collection. |

## Routes

Under `/_emdash/api/plugins/mm-engagement/` (`r_…` for registry installs):

| Route | Access | Purpose |
|---|---|---|
| `POST view` | Public | `{ collection, id }` → `{ ok, counted, views? }` |
| `POST like` | Public | `{ collection, id }` → `{ ok, liked, likes }` |
| `GET counts?collection=&ids=` | Public, cached 30 s | `{ counts: { [id]: { likes, views } } }` |
| `GET top?collection=&by=&period=&limit=` | Public, cached 5 min | `{ entries: [{ id, likes, views }] }` |
| `POST export` | Administrators | `{ cursor? }` → all-time counts, 100 per page |

## Hooks

| Hook | Does |
|---|---|
| `cron` (`cleanup`, hourly) | Deletes expired like marks, rate-limit windows and old weekly counters. |
| `plugin:activate` | Schedules the task. |

Capability: `content:read`.

## Data and limits

- **Storage:** `counters` (per entry: all-time and weekly likes and views), `marks` (one per like, kept two days), `limits` (hourly per-visitor windows).
- **KV:** `state:salt`, today's salt.
- **Personal data:** none kept. Visitor hashes use a salt discarded daily.

## License

MIT © Matter & Motion
