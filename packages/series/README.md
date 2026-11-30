# @matterandmotion/emdash-series

Numbered series for any [EmDash CMS](https://github.com/emdash-cms/emdash) collection: automatic numbering, previous/next navigation, structured data, and a health report. Works with stories told in parts, podcast seasons, course lessons, newsletters, and any other content published in order.

> **Status: pre-release (0.x).** Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-series
```

```js
// astro.config.mjs
import series from "@matterandmotion/emdash-series";

emdash({ database, storage, plugins: [series] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [series]`). Use one install path per site.

## Content model

Plugins can't create fields, so your site's schema (seed or admin) provides them. The plugin needs:

| Where | Field | Type | Notes |
|---|---|---|---|
| Each installment collection | `series` | string (or select or slug), **indexed** | The slug of the series the entry belongs to. |
| Each installment collection | `number` | integer (or number), **indexed** | Leave empty: the plugin fills it in. |
| Series collection (default `series`) | `title` | string | Named in structured data. |

Field and collection names are settings. A chapters collection is just another installment collection (each chapter has a series and a number).

`@matterandmotion/emdash-series/profile` exports these definitions for setup tools:

```js
import { navigationIndexSql, serialProfile } from "@matterandmotion/emdash-series/profile";

serialProfile({ installmentCollections: ["episodes"], chaptersCollection: "chapters" });
// → collection definitions for EmDash's schema API
navigationIndexSql("episodes");
// → CREATE INDEX IF NOT EXISTS mm_series_nav_episodes ON ec_episodes (series, number, id) WHERE deleted_at IS NULL
```

**Add the navigation index on large sites.** EmDash indexes each field on its own, which can't serve "the next entry in this series" without reading the whole series. The composite index answers it in one row. Apply the SQL once per installment collection with your database tool (`wrangler d1 execute`, `sqlite3`); it's safe to run twice.

## What it does

### Automatic numbering

When an entry is saved in an installment collection:

- **No number:** it gets the next number in its series. Each series has its own counter, updated atomically, so concurrent saves never share a number.
- **An explicit number** (an import or a manual edit): it's kept, and the counter moves up to at least that number so later entries continue after it.
- **An update that leaves the number out** is left alone. Clearing the field asks for a new number.
- **Translations** keep their source entry's number.

Counters never go down, so a deleted entry's number isn't reused. Numbering never blocks a save: if it fails, the entry is saved as submitted and the error is logged.

### Navigation

Templates use the `/astro` helpers, which run in the site and read only published entries:

```astro
---
import { getSeriesNav } from "@matterandmotion/emdash-series/astro";

const nav = await getSeriesNav({ collection: "episodes", series, number });
Astro.cache?.set(nav.cacheHint);
---
{nav.previous && <a rel="prev" href={`/episodes/${nav.previous.data.slug}`}>Previous</a>}
{nav.next && <a rel="next" href={`/episodes/${nav.next.data.slug}`}>Next</a>}
```

| Helper | Returns |
|---|---|
| `getSeriesNav({ collection, series, number })` | `first`, `previous`, `next`, `latest` and a merged `cacheHint` |
| `getSeriesEntries({ collection, series, limit?, cursor?, direction? })` | One page of a series in number order |
| `getLatestEntry({ collection, series? })` | The highest number in a series, or the newest published entry |
| `getRandomEntry({ collection, series })` | A random published entry (don't cache the page) |

Every helper takes `seriesField` and `numberField` when your fields use other names.

### Structured data

On published installment pages, the plugin adds JSON-LD naming the entry's number and series. Pages must pass their content reference to EmDash's page context (`content: { collection, id, slug }`). The type depends on the `schemaProfile` setting:

| Setting | Series type | Entry type | Number property |
|---|---|---|---|
| `creative-work` (default) | `CreativeWorkSeries` | `CreativeWork` | `position` |
| `book` | `Book` | `Chapter` | `position` |
| `podcast` | `PodcastSeries` | `PodcastEpisode` | `episodeNumber` |
| `periodical-art` | `ComicSeries` | `ComicIssue` | `issueNumber` |

Series titles and URLs come from a small cache that publishing and unpublishing a series keep current. Series added another way (a seed or an import) are picked up the first time one of their pages renders.

### Reserved series slugs

Series often live at `/<slug>`, so a series named after one of the site's own routes would hide that route. List those paths in **Reserved series slugs**; publishing or scheduling a series with one of them is refused with a message to the editor.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `collections` | *(empty)* | Comma-separated installment collections. Empty means every collection with an indexed series field and an indexed number field. |
| `seriesField` | `series` | Field holding the series slug. |
| `numberField` | `number` | Field holding the number. |
| `seriesCollection` | `series` | Collection with one entry per series; its slugs match the series field. |
| `schemaProfile` | `creative-work` | Structured data types (see above). |
| `reservedSlugs` | *(empty)* | Comma-separated slugs a series may not use. |

## Routes

Under `/_emdash/api/plugins/mm-series/` (`r_…` for registry installs):

| Route | Access | Purpose |
|---|---|---|
| `GET nav?collection=&series=&number=` | Public, cached 60 s | `{ first, previous, next, latest }` for headless or client-side use. Each item is `{ id, slug, title, number }`. Without `number`, only `first` and `latest`. Returns 400 for bad input and 404 for collections it doesn't manage. |
| `POST health` | Administrators | Setup problems, and per series: count, entries without a number, duplicate and missing numbers, and whether the counter is behind the highest number. Also rebuilds the series cache. Reads up to 1,500 entries per call. |

## Hooks

| Hook | Does |
|---|---|
| `content:beforeSave` | Numbers installments (timeout 4 s). |
| `content:beforePublish`, `content:beforeSchedule` | Refuse reserved series slugs. |
| `content:afterPublish`, `content:afterUnpublish` | Keep the series cache current. |
| `page:metadata` | Adds JSON-LD to published installment pages. |
| `plugin:activate` | Logs setup problems and rebuilds the series cache. |

Capabilities: `content:read`, `content:write`, `schema:read`, `hooks.content-policy:register`.

## Data and limits

- **Storage:** `counters`, one document per series (`<collection>::<series>` → `{ value }`).
- **KV:** `state:series-index`, a map of series slug → `{ title, path }`.
- No personal data. Uninstalling leaves counters behind; they only matter if the plugin is reinstalled.
- The series cache reads up to 300 series at a time. Bigger sites still work, with structured data naming a series by slug until it's republished.

## License

MIT © Matter & Motion
