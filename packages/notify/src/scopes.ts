/**
 * What a subscription follows, as a string stored with it:
 * - `all`: every announced entry;
 * - `collection:<collection>`: every entry in one collection;
 * - `series:<collection>:<series>`: one series in one collection;
 * - `supporters`: emails site code sends to supporters (`supporters/queue`),
 *   such as early access. Readers can't subscribe to it; the record exists so
 *   a supporter can stop those emails apart from the public announcements.
 */

export const SUPPORTERS_SCOPE = "supporters";

export type ParsedScope =
	| { kind: "all" }
	| { kind: "collection"; collection: string }
	| { kind: "series"; collection: string; series: string };

const COLLECTION = /^[a-z][a-z0-9_]*$/;
const SERIES = /^[a-z0-9][a-z0-9_-]{0,199}$/;

export function parseScope(value: unknown): ParsedScope | null {
	if (typeof value !== "string") return null;
	if (value === "all") return { kind: "all" };
	const [kind, collection, series, ...rest] = value.split(":");
	if (rest.length > 0 || !collection || !COLLECTION.test(collection)) return null;
	if (kind === "collection" && series === undefined) return { kind, collection };
	if (kind === "series" && series !== undefined && SERIES.test(series)) {
		return { kind, collection, series };
	}
	return null;
}

export function formatScope(scope: ParsedScope): string {
	switch (scope.kind) {
		case "all":
			return "all";
		case "collection":
			return `collection:${scope.collection}`;
		case "series":
			return `series:${scope.collection}:${scope.series}`;
	}
}

/** A scope readers may subscribe to on this site: it must name an announced collection. */
export function isAllowedScope(value: unknown, collections: readonly string[]): boolean {
	const scope = parseScope(value);
	if (!scope) return false;
	return scope.kind === "all" || collections.includes(scope.collection);
}

/** Every scope a newly published entry notifies. */
export function scopesForEntry(collection: string, series: string | null): string[] {
	const scopes = ["all", formatScope({ kind: "collection", collection })];
	if (series && SERIES.test(series))
		scopes.push(formatScope({ kind: "series", collection, series }));
	return scopes;
}

/** Words for emails and manage pages. */
export function describeScope(value: string): string {
	if (value === SUPPORTERS_SCOPE) return "emails for supporters";
	const scope = parseScope(value);
	if (!scope || scope.kind === "all") return "everything new";
	if (scope.kind === "collection") return `new entries in ${scope.collection}`;
	return `new entries in ${scope.series}`;
}
