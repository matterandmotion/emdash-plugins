/**
 * Plugin settings. EmDash doesn't return a settings schema's defaults until the
 * site owner saves the form, so every default lives here too.
 */

export const SCHEMA_PROFILES = ["creative-work", "book", "podcast", "periodical-art"] as const;
export type SchemaProfile = (typeof SCHEMA_PROFILES)[number];

export interface SeriesSettings {
	/** Installment collections. Empty means "every collection that has both fields, indexed". */
	collections: string[];
	seriesField: string;
	numberField: string;
	/** Collection with one entry per series, whose slug matches the series field. */
	seriesCollection: string;
	schemaProfile: SchemaProfile;
	/** Slugs a series may not take, because the site's own routes use them. */
	reservedSlugs: string[];
}

export const DEFAULT_SETTINGS: Readonly<SeriesSettings> = Object.freeze({
	collections: [],
	seriesField: "series",
	numberField: "number",
	seriesCollection: "series",
	schemaProfile: "creative-work",
	reservedSlugs: [],
});

const SLUG = /^[a-z][a-z0-9_]*$/;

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

function isProfile(value: unknown): value is SchemaProfile {
	return typeof value === "string" && (SCHEMA_PROFILES as readonly string[]).includes(value);
}

/**
 * Builds settings from `ctx.settings.list()` entries. Keys may carry the legacy
 * `settings:` prefix. Invalid values fall back to the defaults.
 */
export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): SeriesSettings {
	const raw = new Map<string, unknown>();
	for (const { key, value } of entries) {
		raw.set(key.startsWith("settings:") ? key.slice("settings:".length) : key, value);
	}
	const profile = raw.get("schemaProfile");
	return {
		collections: parseList(raw.get("collections")).filter((slug) => SLUG.test(slug)),
		seriesField: slugSetting(raw.get("seriesField"), DEFAULT_SETTINGS.seriesField),
		numberField: slugSetting(raw.get("numberField"), DEFAULT_SETTINGS.numberField),
		seriesCollection: slugSetting(raw.get("seriesCollection"), DEFAULT_SETTINGS.seriesCollection),
		schemaProfile: isProfile(profile) ? profile : DEFAULT_SETTINGS.schemaProfile,
		reservedSlugs: parseList(raw.get("reservedSlugs")).map((slug) => slug.toLowerCase()),
	};
}

/** Reads and parses the settings in one bridge call. */
export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<SeriesSettings> {
	return parseSettings(await settings.list());
}
