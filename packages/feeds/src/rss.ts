import { absoluteUrl, attrs, element, escapeXml, feedUpdated, itemId, rfc822 } from "./text.js";
import type { Feed, FeedEnclosure, FeedImage, FeedItem } from "./types.js";

const NAMESPACES = attrs({
	version: "2.0",
	"xmlns:atom": "http://www.w3.org/2005/Atom",
	"xmlns:content": "http://purl.org/rss/1.0/modules/content/",
	"xmlns:dc": "http://purl.org/dc/elements/1.1/",
	"xmlns:media": "http://search.yahoo.com/mrss/",
});

function enclosure(file: FeedEnclosure | FeedImage, base: string, fallbackType: string): string {
	// RSS requires a length; 0 is the accepted value for "unknown".
	return `<enclosure${attrs({
		url: absoluteUrl(file.url, base),
		type: file.type ?? fallbackType,
		length: file.length ?? 0,
	})}/>`;
}

function mediaImage(image: FeedImage, base: string): string[] {
	const url = absoluteUrl(image.url, base);
	const size = { width: image.width, height: image.height };
	const description = image.alt
		? `<media:description type="plain">${escapeXml(image.alt)}</media:description>`
		: "";
	return [
		`<media:content${attrs({ url, medium: "image", type: image.type, ...size })}>${description}</media:content>`,
		`<media:thumbnail${attrs({ url, ...size })}/>`,
	];
}

function item(entry: FeedItem, base: string): string {
	const url = absoluteUrl(entry.url, base);
	const id = itemId(entry, base);
	const lines = [
		element("title", entry.title),
		element("link", url),
		`<guid isPermaLink="${id === url}">${escapeXml(id)}</guid>`,
		element("pubDate", rfc822(entry.published)),
		element("description", entry.summary ?? entry.contentHtml),
		element("content:encoded", entry.contentHtml),
		...(entry.authors ?? []).map((author) => element("dc:creator", author.name)),
		...(entry.categories ?? []).map((category) => element("category", category)),
	];
	// RSS allows one enclosure per item: the first file, or else the image.
	const [first] = entry.enclosures ?? [];
	if (first) lines.push(enclosure(first, base, "application/octet-stream"));
	else if (entry.image) lines.push(enclosure(entry.image, base, "image/jpeg"));
	if (entry.image) lines.push(...mediaImage(entry.image, base));
	return `<item>\n${indent(lines)}\n</item>`;
}

function indent(lines: string[], depth = 1): string {
	const pad = "  ".repeat(depth);
	return lines
		.filter(Boolean)
		.map((line) => line.replace(/^/gm, pad))
		.join("\n");
}

/** Renders an RSS 2.0 feed with Atom self-link, `content:encoded`, Dublin Core and Media RSS. */
export function toRss(feed: Feed): string {
	const base = feed.siteUrl;
	const channel = [
		element("title", feed.title),
		element("link", absoluteUrl(base, base)),
		// RSS requires a description.
		element("description", feed.description || feed.title),
		`<atom:link${attrs({ href: absoluteUrl(feed.feedUrl, base), rel: "self", type: "application/rss+xml" })}/>`,
		element("language", feed.language),
		element("copyright", feed.copyright),
		element("lastBuildDate", rfc822(feedUpdated(feed))),
		element("generator", feed.generator ?? "EmDash"),
		feed.image
			? `<image>\n${indent([
					element("url", absoluteUrl(feed.image.url, base)),
					element("title", feed.title),
					element("link", absoluteUrl(base, base)),
				])}\n</image>`
			: "",
		...feed.items.map((entry) => item(entry, base)),
	];
	return `<?xml version="1.0" encoding="UTF-8"?>\n<rss${NAMESPACES}>\n<channel>\n${indent(channel)}\n</channel>\n</rss>\n`;
}
