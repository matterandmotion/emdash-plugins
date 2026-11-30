import { XMLParser, XMLValidator } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import {
	escapeXml,
	type Feed,
	feedLinks,
	feedResponse,
	renderFeed,
	stripInvalidXmlChars,
	toAtom,
	toJsonFeedObject,
	toRss,
} from "../src/index.js";

const feed: Feed = {
	title: "Alpha & Omega",
	siteUrl: "https://example.com/",
	feedUrl: "/alpha/feed.xml",
	description: "A serial <in parts>",
	language: "en",
	image: { url: "/icon.png", type: "image/png" },
	authors: [{ name: "Sam", url: "https://example.com/about" }],
	items: [
		{
			url: "/alpha/two",
			title: 'Part "2"',
			published: "2026-12-01T10:00:00.000Z",
			summary: "Second part.",
			contentHtml: '<p>Second <b>part</b> & more]]></p><img src="/p2.webp" alt="">',
			image: { url: "/media/p2.webp", type: "image/webp", width: 800, height: 1200, alt: "A door" },
			categories: ["drama"],
			authors: [{ name: "Sam" }],
		},
		{
			id: "01JABCDEF",
			url: "https://example.com/alpha/one",
			title: "Part 1",
			published: new Date("2026-11-24T10:00:00.000Z"),
			updated: "2026-11-25T10:00:00.000Z",
			enclosures: [{ url: "/audio/one.mp3", type: "audio/mpeg", length: 1234 }],
		},
	],
};

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@" });

describe("escaping", () => {
	it("escapes markup and drops characters XML can't hold", () => {
		expect(escapeXml(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
			"&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;",
		);
		expect(stripInvalidXmlChars("a\u0000b\u0008c\td\ne\uD800f￾g😀")).toBe("abc\td\nefg😀");
	});
});

describe("RSS", () => {
	const xml = toRss(feed);
	const rss = parser.parse(xml).rss;
	const channel = rss.channel;

	it("is well-formed XML", () => {
		expect(XMLValidator.validate(xml)).toBe(true);
	});

	it("describes the channel", () => {
		expect(rss["@version"]).toBe("2.0");
		expect(channel.title).toBe("Alpha & Omega");
		expect(channel.link).toBe("https://example.com/");
		expect(channel.description).toBe("A serial <in parts>");
		expect(channel["atom:link"]["@href"]).toBe("https://example.com/alpha/feed.xml");
		expect(channel.lastBuildDate).toBe("Tue, 01 Dec 2026 10:00:00 GMT");
		expect(channel.image.url).toBe("https://example.com/icon.png");
	});

	it("writes items with absolute links, guids, images and enclosures", () => {
		const [two, one] = channel.item;
		expect(two.title).toBe('Part "2"');
		expect(two.link).toBe("https://example.com/alpha/two");
		expect(two.guid).toEqual({ "#text": "https://example.com/alpha/two", "@isPermaLink": "true" });
		expect(two.description).toBe("Second part.");
		expect(two["content:encoded"]).toContain("& more]]></p>");
		expect(two["dc:creator"]).toBe("Sam");
		expect(two.enclosure["@url"]).toBe("https://example.com/media/p2.webp");
		expect(two.enclosure["@length"]).toBe("0");
		expect(two["media:content"]["@width"]).toBe("800");
		expect(two["media:content"]["media:description"]["#text"]).toBe("A door");
		expect(two["media:thumbnail"]["@url"]).toBe("https://example.com/media/p2.webp");

		expect(one.guid).toEqual({ "#text": "01JABCDEF", "@isPermaLink": "false" });
		expect(one.enclosure["@type"]).toBe("audio/mpeg");
		expect(one.enclosure["@length"]).toBe("1234");
		expect(one.pubDate).toBe("Tue, 24 Nov 2026 10:00:00 GMT");
	});

	it("uses the title when there's no description", () => {
		const minimal = parser.parse(toRss({ ...feed, description: undefined, items: [] }));
		expect(minimal.rss.channel.description).toBe("Alpha & Omega");
	});
});

describe("Atom", () => {
	const xml = toAtom(feed);
	const atom = parser.parse(xml).feed;

	it("is well-formed XML", () => {
		expect(XMLValidator.validate(xml)).toBe(true);
	});

	it("describes the feed", () => {
		expect(atom["@xml:lang"]).toBe("en");
		expect(atom.id).toBe("https://example.com/alpha/feed.xml");
		expect(atom.updated).toBe("2026-12-01T10:00:00.000Z");
		expect(atom.author.name).toBe("Sam");
		expect(atom.icon).toBe("https://example.com/icon.png");
	});

	it("uses the URL as the entry id when the id isn't a URI", () => {
		const [two, one] = atom.entry;
		expect(two.id).toBe("https://example.com/alpha/two");
		expect(one.id).toBe("https://example.com/alpha/one");
		expect(one.updated).toBe("2026-11-25T10:00:00.000Z");
		expect(two.updated).toBe("2026-12-01T10:00:00.000Z");
		expect(two.content["#text"]).toContain("<b>part</b>");
		expect(two.content["@type"]).toBe("html");
	});

	it("falls back to the feed title as author", () => {
		const anonymous = parser.parse(toAtom({ ...feed, authors: undefined })).feed;
		expect(anonymous.author.name).toBe("Alpha & Omega");
	});
});

describe("JSON Feed", () => {
	const json = toJsonFeedObject(feed);

	it("follows JSON Feed 1.1", () => {
		expect(json).toMatchObject({
			version: "https://jsonfeed.org/version/1.1",
			home_page_url: "https://example.com/",
			feed_url: "https://example.com/alpha/feed.xml",
			icon: "https://example.com/icon.png",
			language: "en",
		});
		const [two, one] = json.items as Array<Record<string, unknown>>;
		expect(two).toMatchObject({
			id: "https://example.com/alpha/two",
			image: "https://example.com/media/p2.webp",
			date_published: "2026-12-01T10:00:00.000Z",
			tags: ["drama"],
		});
		expect(two).not.toHaveProperty("content_text");
		expect(one).toMatchObject({
			id: "01JABCDEF",
			content_text: "",
			date_modified: "2026-11-25T10:00:00.000Z",
			attachments: [
				{ url: "https://example.com/audio/one.mp3", mime_type: "audio/mpeg", size_in_bytes: 1234 },
			],
		});
	});

	it("renders as parseable JSON without control characters", () => {
		const text = renderFeed({ ...feed, title: "A\u0000B" }, "json");
		expect(JSON.parse(text).title).toBe("AB");
	});
});

describe("dates", () => {
	it("defaults the update time to the newest item", () => {
		const atom = parser.parse(toAtom({ ...feed, items: [feed.items[1] as never] })).feed;
		expect(atom.updated).toBe("2026-11-25T10:00:00.000Z");
	});

	it("rejects invalid dates", () => {
		expect(() => toRss({ ...feed, items: [{ url: "/x", title: "x", published: "soon" }] })).toThrow(
			/Invalid date/,
		);
	});
});

describe("responses and links", () => {
	it("sets the content type and a public cache by default", async () => {
		const response = feedResponse(feed, "rss");
		expect(response.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
		expect(response.headers.get("cache-control")).toBe("public, max-age=300");
		expect(await response.text()).toContain("<rss");
	});

	it("lets private feeds opt out of caching", () => {
		const response = feedResponse(feed, "json", { cacheControl: "private, no-store" });
		expect(response.headers.get("content-type")).toBe("application/feed+json; charset=utf-8");
		expect(response.headers.get("cache-control")).toBe("private, no-store");
	});

	it("builds autodiscovery links", () => {
		expect(
			feedLinks([
				{ format: "rss", href: "/feed.xml", title: "RSS" },
				{ format: "json", href: "/feed.json" },
			]),
		).toEqual([
			{ rel: "alternate", type: "application/rss+xml", href: "/feed.xml", title: "RSS" },
			{ rel: "alternate", type: "application/feed+json", href: "/feed.json" },
		]);
	});
});
