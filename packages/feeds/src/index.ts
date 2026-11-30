import { toAtom } from "./atom.js";
import { toJsonFeed } from "./json-feed.js";
import { toRss } from "./rss.js";
import type { Feed, FeedFormat } from "./types.js";

export { toAtom } from "./atom.js";
export { toJsonFeed, toJsonFeedObject } from "./json-feed.js";
export { toRss } from "./rss.js";
export { escapeXml, stripInvalidXmlChars } from "./text.js";
export type {
	DateInput,
	Feed,
	FeedAuthor,
	FeedEnclosure,
	FeedFormat,
	FeedImage,
	FeedItem,
} from "./types.js";

/** MIME types for each format (what `<link rel="alternate">` declares). */
export const FEED_MIME_TYPES: Readonly<Record<FeedFormat, string>> = {
	rss: "application/rss+xml",
	atom: "application/atom+xml",
	json: "application/feed+json",
};

/** Renders a feed in one format. */
export function renderFeed(feed: Feed, format: FeedFormat): string {
	switch (format) {
		case "rss":
			return toRss(feed);
		case "atom":
			return toAtom(feed);
		case "json":
			return toJsonFeed(feed);
	}
}

export interface FeedResponseOptions {
	/** Defaults to five minutes in browsers and shared caches. */
	cacheControl?: string;
	headers?: Record<string, string>;
}

/**
 * Renders a feed as a `Response` for an Astro endpoint. Feeds are public, so
 * they're cacheable by default. A feed that varies by reader (a private
 * supporter feed) must pass `cacheControl: "private, no-store"`.
 */
export function feedResponse(
	feed: Feed,
	format: FeedFormat,
	options: FeedResponseOptions = {},
): Response {
	return new Response(renderFeed(feed, format), {
		headers: {
			"Content-Type": `${FEED_MIME_TYPES[format]}; charset=utf-8`,
			"Cache-Control": options.cacheControl ?? "public, max-age=300",
			"X-Content-Type-Options": "nosniff",
			...options.headers,
		},
	});
}

export interface FeedLink {
	format: FeedFormat;
	href: string;
	title?: string;
}

/**
 * Autodiscovery `<link>` attributes for a page's `<head>`:
 * `{feedLinks(feeds).map((attrs) => <link {...attrs} />)}`.
 */
export function feedLinks(
	links: readonly FeedLink[],
): Array<{ rel: "alternate"; type: string; href: string; title?: string }> {
	return links.map(({ format, href, title }) => ({
		rel: "alternate" as const,
		type: FEED_MIME_TYPES[format],
		href,
		...(title === undefined ? {} : { title }),
	}));
}
