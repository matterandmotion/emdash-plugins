/** The three feed formats. */
export type FeedFormat = "rss" | "atom" | "json";

/** A date as a `Date` or any string `Date` can parse (EmDash returns ISO strings). */
export type DateInput = Date | string;

export interface FeedImage {
	/** Absolute, or relative to the feed's `siteUrl`. */
	url: string;
	/** MIME type, for example `image/webp`. */
	type?: string | undefined;
	width?: number | undefined;
	height?: number | undefined;
	/** Alternative text, sent as the image description. */
	alt?: string | undefined;
	/** Size in bytes, when known. */
	length?: number | undefined;
}

/** A file attached to an item: audio, video, a PDF. */
export interface FeedEnclosure {
	/** Absolute, or relative to the feed's `siteUrl`. */
	url: string;
	/** MIME type, for example `audio/mpeg`. */
	type: string;
	/** Size in bytes, when known. */
	length?: number | undefined;
	title?: string | undefined;
}

export interface FeedAuthor {
	name: string;
	url?: string | undefined;
}

export interface FeedItem {
	/** The item's public page. Absolute, or relative to the feed's `siteUrl`. */
	url: string;
	title: string;
	published: DateInput;
	updated?: DateInput | undefined;
	/**
	 * A permanent, unique ID. Defaults to `url`. Atom needs a URI, so an ID that
	 * isn't one falls back to the URL there; RSS and JSON Feed accept any string.
	 */
	id?: string | undefined;
	/** Plain-text summary. */
	summary?: string | undefined;
	/** The full item as HTML. Escaped for XML formats; never wrapped in CDATA. */
	contentHtml?: string | undefined;
	/** The item's main image (a cover, a page, a thumbnail). */
	image?: FeedImage | undefined;
	enclosures?: FeedEnclosure[] | undefined;
	authors?: FeedAuthor[] | undefined;
	categories?: string[] | undefined;
}

export interface Feed {
	title: string;
	/** The site's home page (or the listing the feed mirrors). Absolute. */
	siteUrl: string;
	/** This feed's own URL. Absolute, or relative to `siteUrl`. */
	feedUrl: string;
	description?: string | undefined;
	/** A BCP 47 language tag, for example `en` or `pt-BR`. */
	language?: string | undefined;
	/** Defaults to the newest item's date, or now for an empty feed. */
	updated?: DateInput | undefined;
	/** A square image identifying the feed. */
	image?: FeedImage | undefined;
	authors?: FeedAuthor[] | undefined;
	copyright?: string | undefined;
	/** Defaults to "EmDash". */
	generator?: string | undefined;
	items: FeedItem[];
}
