/**
 * Plugin settings. EmDash doesn't return a settings schema's defaults until the
 * site owner saves the form, so every default lives here too.
 */

export interface ReleasesSettings {
	/** Collections with early access. Empty means "every collection with an `early_access_at` field". */
	collections: string[];
	/** The entry field naming its series. */
	seriesField: string;
	/** Collection with one entry per series, whose slug matches the series field. */
	seriesCollection: string;
	/** Tier needed when neither the entry nor its series names one; null lets the site decide. */
	defaultTier: string | null;
	/** Time zone for schedules that don't name one. */
	timeZone: string;
	/** Fewer scheduled entries than this in a scheduled series triggers an alert; 0 turns alerts off. */
	bufferThreshold: number;
	/** Where buffer alerts go; null sends none (the overview still warns). */
	alertEmail: string | null;
}

export const DEFAULT_SETTINGS: Readonly<ReleasesSettings> = Object.freeze({
	collections: [],
	seriesField: "series",
	seriesCollection: "series",
	defaultTier: null,
	timeZone: "UTC",
	bufferThreshold: 2,
	alertEmail: null,
});

const SLUG = /^[a-z][a-z0-9_]*$/;
const TIER = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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

/** A tier slug (lowercase letters, digits, `-` and `_`), or null. */
export function parseTier(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim().toLowerCase();
	return TIER.test(trimmed) ? trimmed : null;
}

function timeZoneSetting(value: unknown): string {
	if (typeof value !== "string" || value.trim() === "") return DEFAULT_SETTINGS.timeZone;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value.trim() });
		return value.trim();
	} catch {
		return DEFAULT_SETTINGS.timeZone;
	}
}

function thresholdSetting(value: unknown): number {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number < 0) {
		return DEFAULT_SETTINGS.bufferThreshold;
	}
	return Math.min(Math.floor(number), 100);
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function emailSetting(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return EMAIL.test(trimmed) && trimmed.length <= 254 ? trimmed : null;
}

/**
 * Builds settings from `ctx.settings.list()` entries. Keys may carry the legacy
 * `settings:` prefix. Invalid values fall back to the defaults.
 */
export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): ReleasesSettings {
	const raw = new Map<string, unknown>();
	for (const { key, value } of entries) {
		raw.set(key.startsWith("settings:") ? key.slice("settings:".length) : key, value);
	}
	return {
		collections: parseList(raw.get("collections")).filter((slug) => SLUG.test(slug)),
		seriesField: slugSetting(raw.get("seriesField"), DEFAULT_SETTINGS.seriesField),
		seriesCollection: slugSetting(raw.get("seriesCollection"), DEFAULT_SETTINGS.seriesCollection),
		defaultTier: parseTier(raw.get("defaultTier")),
		timeZone: timeZoneSetting(raw.get("timeZone")),
		bufferThreshold: thresholdSetting(raw.get("bufferThreshold")),
		alertEmail: emailSetting(raw.get("alertEmail")),
	};
}

/** Reads and parses the settings in one bridge call. */
export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<ReleasesSettings> {
	return parseSettings(await settings.list());
}
