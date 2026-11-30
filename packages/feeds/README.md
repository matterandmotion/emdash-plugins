# @matterandmotion/emdash-feeds

RSS 2.0, Atom and JSON Feed builders for [EmDash CMS](https://github.com/emdash-cms/emdash) sites. You describe a feed once and serve it in any format from an Astro endpoint. Item images become enclosures and Media RSS thumbnails, so feed readers show them.

> **Status: pre-release (0.x).** The API may change between minor versions.

```
pnpm add @matterandmotion/emdash-feeds
```

No dependencies and no `node:*` imports: it runs on Node and Cloudflare Workers.

## Why a library and not a plugin

Plugin routes live under `/_emdash/api/plugins/…`, but feeds belong at paths like `/feed.xml`, with `<link rel="alternate">` tags in every page's `<head>`. Only the site can do that, so the site owns the endpoint and this package does the rest.

## Usage

```ts
// src/pages/feed.xml.ts
import type { APIRoute } from "astro";
import { feedResponse } from "@matterandmotion/emdash-feeds";
import { getEmDashCollection } from "emdash";

export const GET: APIRoute = async ({ site }) => {
	const { entries } = await getEmDashCollection("posts", {
		orderBy: { published_at: "desc" },
		limit: 20,
	});
	return feedResponse(
		{
			title: "My site",
			siteUrl: site!.href,
			feedUrl: "/feed.xml",
			items: entries.map(({ data }) => ({
				url: `/posts/${data.slug}`,
				title: data.title,
				published: data.publishedAt,
				summary: data.excerpt,
			})),
		},
		"rss",
	);
};
```

`getEmDashCollection` returns published entries only, so drafts and scheduled entries never reach a feed. A feed per series or per category is the same code with a `where` filter.

Serve the same `Feed` as `"atom"` or `"json"` from other endpoints, and advertise them in your layout:

```astro
---
import { feedLinks } from "@matterandmotion/emdash-feeds";
const links = feedLinks([
	{ format: "rss", href: "/feed.xml", title: "RSS" },
	{ format: "json", href: "/feed.json", title: "JSON Feed" },
]);
---
{links.map((link) => <link {...link} />)}
```

## API

| Export | Does |
|---|---|
| `feedResponse(feed, format, options?)` | A `Response` with the right content type and `Cache-Control: public, max-age=300` (override with `cacheControl`). |
| `renderFeed(feed, format)` | The feed as a string. |
| `toRss(feed)`, `toAtom(feed)`, `toJsonFeed(feed)` | One format each. `toJsonFeedObject(feed)` returns the JSON Feed as an object. |
| `feedLinks(links)` | Autodiscovery `<link>` attributes. |
| `FEED_MIME_TYPES` | `application/rss+xml`, `application/atom+xml`, `application/feed+json`. |
| `escapeXml(text)`, `stripInvalidXmlChars(text)` | The escaping the builders use. |

### `Feed`

| Field | Required | Notes |
|---|---|---|
| `title` | yes | |
| `siteUrl` | yes | Absolute. Relative URLs elsewhere resolve against it. |
| `feedUrl` | yes | This format's own URL. |
| `items` | yes | Newest first. |
| `description`, `language`, `copyright`, `generator` | | `generator` defaults to "EmDash". RSS uses the title when there's no description. |
| `updated` | | Defaults to the newest item's date. |
| `image` | | Channel image (RSS), icon (Atom and JSON Feed). |
| `authors` | | Atom falls back to the feed title, since it requires an author. |

### `FeedItem`

| Field | Required | Notes |
|---|---|---|
| `url`, `title`, `published` | yes | Dates are `Date`s or ISO strings. |
| `id` | | Defaults to the URL. Atom needs a URI, so a non-URI ID falls back to the URL there. |
| `updated` | | |
| `summary` | | Plain text. |
| `contentHtml` | | Full HTML, escaped (never CDATA), so `]]>` in content is safe. |
| `image` | | `{ url, type, width, height, alt, length }`. RSS: an enclosure (unless the item has other files) plus `media:content` and `media:thumbnail`. Atom: an enclosure link. JSON Feed: `image`. |
| `enclosures` | | Audio, video and other files. RSS carries only the first, as the spec allows one. |
| `authors`, `categories` | | |

## Private feeds

A feed that differs per reader (for example one that includes supporter-only entries) must not be cached by the CDN. Pass `{ cacheControl: "private, no-store" }`, and put the reader's token in the URL, since feed readers can't sign in.

## License

MIT © Matter & Motion
