import { absoluteUrl, itemId, rfc3339, stripInvalidXmlChars } from "./text.js";
import type { Feed, FeedAuthor, FeedItem } from "./types.js";

type Json = Record<string, unknown>;

/** Drops keys whose value is undefined or an empty array, so the output stays small. */
function compact(object: Json): Json {
	return Object.fromEntries(
		Object.entries(object).filter(
			([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
		),
	);
}

function authors(list: FeedAuthor[] | undefined): Json[] | undefined {
	return list?.map((person) => compact({ name: person.name, url: person.url }));
}

function item(entry: FeedItem, base: string): Json {
	const attachments = (entry.enclosures ?? []).map((file) =>
		compact({
			url: absoluteUrl(file.url, base),
			mime_type: file.type,
			title: file.title,
			size_in_bytes: file.length,
		}),
	);
	return compact({
		id: itemId(entry, base),
		url: absoluteUrl(entry.url, base),
		title: entry.title,
		// JSON Feed needs content_html or content_text.
		content_html: entry.contentHtml,
		content_text: entry.contentHtml === undefined ? (entry.summary ?? "") : undefined,
		summary: entry.summary,
		image: entry.image ? absoluteUrl(entry.image.url, base) : undefined,
		date_published: rfc3339(entry.published),
		date_modified: entry.updated === undefined ? undefined : rfc3339(entry.updated),
		authors: authors(entry.authors),
		tags: entry.categories,
		attachments,
	});
}

/** The JSON Feed 1.1 document as an object. */
export function toJsonFeedObject(feed: Feed): Json {
	const base = feed.siteUrl;
	return compact({
		version: "https://jsonfeed.org/version/1.1",
		title: feed.title,
		home_page_url: absoluteUrl(base, base),
		feed_url: absoluteUrl(feed.feedUrl, base),
		description: feed.description,
		icon: feed.image ? absoluteUrl(feed.image.url, base) : undefined,
		language: feed.language,
		authors: authors(feed.authors),
		items: feed.items.map((entry) => item(entry, base)),
	});
}

/** Renders a JSON Feed 1.1 document. */
export function toJsonFeed(feed: Feed): string {
	// Strip the same control characters as the XML formats, so all three agree.
	return `${JSON.stringify(toJsonFeedObject(feed), (_key, value) =>
		typeof value === "string" ? stripInvalidXmlChars(value) : value,
	)}\n`;
}
