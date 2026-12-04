/**
 * Plugin settings. EmDash doesn't return a settings schema's defaults until the
 * site owner saves the form, so every default lives here too.
 */

export interface BookmarksSettings {
	/** Collections readers may bookmark and follow. Empty means every collection. */
	collections: string[];
	/** The entry field naming its series. */
	seriesField: string;
	/** Per-reader caps. */
	maxBookmarks: number;
	maxProgress: number;
	maxFollows: number;
}

/** The highest each cap can be set to (an account export or purge must fit one request). */
export const CAP_CEILINGS = Object.freeze({
	maxBookmarks: 1000,
	maxProgress: 500,
	maxFollows: 500,
});

export const DEFAULT_SETTINGS: Readonly<BookmarksSettings> = Object.freeze({
	collections: [],
	seriesField: "series",
	maxBookmarks: 500,
	maxProgress: 100,
	maxFollows: 100,
});

/** Collection and field slugs, as EmDash allows them. */
export const SLUG = /^[a-z][a-z0-9_]{0,62}$/;

/** Splits a comma- or newline-separated setting into trimmed, unique, non-empty items. */
export function parseList(value: unknown): string[] {
	if (typeof value !== "string") return [];
	const items = value
		.split(/[,\n]/)
		.map((item) => item.trim())
		.filter(Boolean);
	return [...new Set(items)];
}

function slugSetting(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	return SLUG.test(trimmed) ? trimmed : fallback;
}

function capSetting(value: unknown, fallback: number, ceiling: number): number {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number < 1) return fallback;
	return Math.min(Math.floor(number), ceiling);
}

/**
 * Builds settings from `ctx.settings.list()` entries. Keys may carry the legacy
 * `settings:` prefix. Invalid values fall back to the defaults.
 */
export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): BookmarksSettings {
	const raw = new Map<string, unknown>();
	for (const { key, value } of entries) {
		raw.set(key.startsWith("settings:") ? key.slice("settings:".length) : key, value);
	}
	return {
		collections: parseList(raw.get("collections")).filter((slug) => SLUG.test(slug)),
		seriesField: slugSetting(raw.get("seriesField"), DEFAULT_SETTINGS.seriesField),
		maxBookmarks: capSetting(
			raw.get("maxBookmarks"),
			DEFAULT_SETTINGS.maxBookmarks,
			CAP_CEILINGS.maxBookmarks,
		),
		maxProgress: capSetting(
			raw.get("maxProgress"),
			DEFAULT_SETTINGS.maxProgress,
			CAP_CEILINGS.maxProgress,
		),
		maxFollows: capSetting(
			raw.get("maxFollows"),
			DEFAULT_SETTINGS.maxFollows,
			CAP_CEILINGS.maxFollows,
		),
	};
}

/** Reads and parses the settings in one bridge call. */
export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<BookmarksSettings> {
	return parseSettings(await settings.list());
}

/** Whether readers may store anything about `collection`. */
export function collectionAllowed(settings: BookmarksSettings, collection: string): boolean {
	return settings.collections.length === 0 || settings.collections.includes(collection);
}
