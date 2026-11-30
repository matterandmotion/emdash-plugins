import type { DateInput, Feed, FeedItem } from "./types.js";

/** True for characters XML 1.0 allows (tab, newline, carriage return and the usual ranges). */
function isXmlChar(code: number): boolean {
	return (
		code === 0x9 ||
		code === 0xa ||
		code === 0xd ||
		(code >= 0x20 && code <= 0xd7ff) ||
		(code >= 0xe000 && code <= 0xfffd) ||
		(code >= 0x10000 && code <= 0x10ffff)
	);
}

/** Removes characters XML can't contain, including unpaired surrogates. */
export function stripInvalidXmlChars(value: string): string {
	let out = "";
	for (const char of value) {
		if (isXmlChar(char.codePointAt(0) ?? 0)) out += char;
	}
	return out;
}

const ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

/** Escapes text for XML element content and attribute values. */
export function escapeXml(value: string): string {
	return stripInvalidXmlChars(value).replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** Resolves a possibly relative URL against the site URL. */
export function absoluteUrl(url: string, base: string): string {
	return new URL(url, base).href;
}

export function toDate(value: DateInput): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) throw new RangeError(`Invalid date: ${String(value)}`);
	return date;
}

/** RFC 822 date, as RSS wants (`Tue, 01 Dec 2026 00:00:00 GMT`). */
export function rfc822(value: DateInput): string {
	return toDate(value).toUTCString();
}

/** RFC 3339 date, as Atom and JSON Feed want. */
export function rfc3339(value: DateInput): string {
	return toDate(value).toISOString();
}

/** The feed's update time: explicit, else the newest item date, else now. */
export function feedUpdated(feed: Feed, now: () => Date = () => new Date()): Date {
	if (feed.updated !== undefined) return toDate(feed.updated);
	let newest: Date | undefined;
	for (const item of feed.items) {
		const date = toDate(item.updated ?? item.published);
		if (!newest || date > newest) newest = date;
	}
	return newest ?? now();
}

/** True when `value` is an absolute URI (has a scheme). */
export function isUri(value: string): boolean {
	return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

export function itemId(item: FeedItem, base: string): string {
	return item.id ?? absoluteUrl(item.url, base);
}

/** Builds an XML attribute list, skipping undefined values. */
export function attrs(values: Record<string, string | number | undefined>): string {
	return Object.entries(values)
		.filter(([, value]) => value !== undefined)
		.map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
		.join("");
}

/** `<name>escaped text</name>`, or nothing when the value is empty. */
export function element(name: string, value: string | undefined, attributes = ""): string {
	if (value === undefined || value === "") return "";
	return `<${name}${attributes}>${escapeXml(value)}</${name}>`;
}
