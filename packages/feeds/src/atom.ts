import {
	absoluteUrl,
	attrs,
	element,
	feedUpdated,
	isUri,
	itemId,
	rfc3339,
	toDate,
} from "./text.js";
import type { Feed, FeedAuthor, FeedItem } from "./types.js";

function author(person: FeedAuthor): string {
	return `<author>${element("name", person.name)}${element("uri", person.url)}</author>`;
}

function link(rel: string, href: string, type?: string, length?: number, title?: string): string {
	return `<link${attrs({ rel, href, type, length, title })}/>`;
}

function entry(item: FeedItem, base: string): string {
	const url = absoluteUrl(item.url, base);
	const id = itemId(item, base);
	const published = toDate(item.published);
	const lines = [
		element("id", isUri(id) ? id : url),
		element("title", item.title, ' type="text"'),
		link("alternate", url, "text/html"),
		element("published", rfc3339(published)),
		element("updated", rfc3339(item.updated ?? published)),
		element("summary", item.summary, ' type="text"'),
		element("content", item.contentHtml, ' type="html"'),
		...(item.authors ?? []).map(author),
		...(item.categories ?? []).map((term) => `<category${attrs({ term })}/>`),
		...(item.enclosures ?? []).map((file) =>
			link("enclosure", absoluteUrl(file.url, base), file.type, file.length, file.title),
		),
		item.image
			? link("enclosure", absoluteUrl(item.image.url, base), item.image.type, item.image.length)
			: "",
	];
	return `<entry>\n${lines
		.filter(Boolean)
		.map((line) => `    ${line}`)
		.join("\n")}\n  </entry>`;
}

/** Renders an Atom 1.0 feed. */
export function toAtom(feed: Feed): string {
	const base = feed.siteUrl;
	const feedUrl = absoluteUrl(feed.feedUrl, base);
	// Atom needs an author on the feed or on every entry; fall back to the feed title.
	const authors = feed.authors?.length ? feed.authors : [{ name: feed.title }];
	const lines = [
		element("id", feedUrl),
		element("title", feed.title, ' type="text"'),
		element("subtitle", feed.description, ' type="text"'),
		element("updated", rfc3339(feedUpdated(feed))),
		link("self", feedUrl, "application/atom+xml"),
		link("alternate", absoluteUrl(base, base), "text/html"),
		...authors.map(author),
		element("rights", feed.copyright),
		element("generator", feed.generator ?? "EmDash"),
		feed.image ? element("icon", absoluteUrl(feed.image.url, base)) : "",
		...feed.items.map((item) => entry(item, base)),
	];
	const lang = feed.language ? attrs({ "xml:lang": feed.language }) : "";
	return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"${lang}>\n${lines
		.filter(Boolean)
		.map((line) => `  ${line}`)
		.join("\n")}\n</feed>\n`;
}
