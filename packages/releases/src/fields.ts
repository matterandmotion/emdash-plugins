/**
 * The fields the release profile adds, and how the plugin reads them. Field
 * names are fixed (the profile creates them); only the series field and the
 * series collection follow the settings, to match `emdash-series`.
 */
import type { CollectionInfo, CollectionRequirement } from "@matterandmotion/emdash-plugin-toolkit";
import { parseTier, type ReleasesSettings } from "./settings.js";

/** Installment fields. */
export const EARLY_ACCESS_AT = "early_access_at";
export const ACCESS_TIER = "access_tier";
export const MEMBERS_ONLY = "members_only";

/** Series fields. */
export const EARLY_ACCESS_DAYS = "early_access_days";
export const EARLY_ACCESS_TIER = "early_access_tier";
export const RELEASE_SCHEDULE = "release_schedule";
export const ON_HIATUS = "on_hiatus";
export const HIATUS_UNTIL = "hiatus_until";
export const HIATUS_NOTE = "hiatus_note";

/** Longest early-access window: a year. */
export const MAX_EARLY_ACCESS_DAYS = 366;

/** An ISO timestamp from a date field value, or null. */
export function readTimestamp(value: unknown): string | null {
	if (typeof value !== "string" || value.trim() === "") return null;
	const time = Date.parse(value);
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** A boolean field: `true`, or `1` as SQLite stores it in published rows. */
export function readBoolean(value: unknown): boolean {
	return value === true || value === 1 || value === "1" || value === "true";
}

/** Whole days of early access from a series' `early_access_days`, or 0. */
export function readDays(value: unknown): number {
	const days = typeof value === "string" ? Number(value) : value;
	if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) return 0;
	return Math.min(Math.floor(days), MAX_EARLY_ACCESS_DAYS);
}

export function readSeriesSlug(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** What a published series says about its releases. */
export interface SeriesRelease {
	earlyAccessDays: number;
	tier: string | null;
	title?: string | null;
	/** The posting schedule as typed, such as "Mon, Thu 09:00". */
	schedule?: string | null;
	onHiatus?: boolean;
	/** When the hiatus ends; null for an open-ended one. */
	hiatusUntil?: string | null;
	hiatusNote?: string | null;
	/**
	 * A placeholder for a slug that names no published series (unpublished,
	 * or unknown), kept so lookups don't re-read the series every time.
	 */
	unpublished?: boolean;
}

export const NO_SERIES_RELEASE: Readonly<SeriesRelease> = Object.freeze({
	earlyAccessDays: 0,
	tier: null,
});

/** The cache's placeholder for a slug that names no published series. */
export const UNPUBLISHED_SERIES: Readonly<SeriesRelease> = Object.freeze({
	earlyAccessDays: 0,
	tier: null,
	unpublished: true,
});

function shortText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed.slice(0, max);
}

export function readSeriesRelease(data: Record<string, unknown>): SeriesRelease {
	return {
		earlyAccessDays: readDays(data[EARLY_ACCESS_DAYS]),
		tier: parseTier(data[EARLY_ACCESS_TIER]),
		title: shortText(data.title, 200),
		schedule: shortText(data[RELEASE_SCHEDULE], 200),
		onHiatus: readBoolean(data[ON_HIATUS]),
		hiatusUntil: readTimestamp(data[HIATUS_UNTIL]),
		hiatusNote: shortText(data[HIATUS_NOTE], 500),
	};
}

/** Whether the series is on hiatus at `now`; a hiatus with an end date ends by itself. */
export function onHiatus(series: SeriesRelease, now: Date): boolean {
	if (!series.onHiatus) return false;
	return !series.hiatusUntil || Date.parse(series.hiatusUntil) > now.getTime();
}

/** True when a collection has the early-access date field. */
export function hasEarlyAccessField(collection: CollectionInfo): boolean {
	return collection.fields.some(
		(field) => field.slug === EARLY_ACCESS_AT && field.type === "datetime",
	);
}

/** The collections the plugin manages: the configured list, or every collection with the field. */
export function selectCollections(
	collections: readonly CollectionInfo[],
	settings: ReleasesSettings,
): string[] {
	if (settings.collections.length > 0) return [...settings.collections];
	return collections
		.filter(
			(collection) =>
				collection.slug !== settings.seriesCollection && hasEarlyAccessField(collection),
		)
		.map((collection) => collection.slug);
}

/** Minimal schema access: `ctx.schema` satisfies it. */
export interface SchemaLookup {
	getCollection(slug: string): Promise<CollectionInfo | null>;
}

/** Whether `collection` is managed, in at most one bridge call. */
export async function isManaged(
	collection: string,
	settings: ReleasesSettings,
	schema: SchemaLookup | undefined,
): Promise<boolean> {
	if (settings.collections.length > 0) return settings.collections.includes(collection);
	if (!schema || collection === settings.seriesCollection) return false;
	const info = await schema.getCollection(collection);
	return info ? hasEarlyAccessField(info) : false;
}

/** What each managed collection must provide, for `checkCollection`. */
export function requirementsFor(
	collections: readonly string[],
	settings: ReleasesSettings,
): CollectionRequirement[] {
	return [
		...collections.map((collection) => ({
			collection,
			purpose: "Holds entries that supporters can read before their public release.",
			fields: [
				{
					field: EARLY_ACCESS_AT,
					type: ["datetime" as const],
					purpose: "When supporters can read the entry, before it is published.",
				},
				{
					field: ACCESS_TIER,
					type: ["string" as const, "select" as const],
					purpose: "The tier needed to read the entry early, overriding its series.",
				},
				{
					field: MEMBERS_ONLY,
					type: ["boolean" as const],
					purpose: "Marks a draft that supporters can read and that never goes public.",
				},
				{
					field: settings.seriesField,
					type: ["string" as const, "select" as const, "slug" as const],
					purpose: "The series whose early-access settings apply.",
				},
			],
		})),
		{
			collection: settings.seriesCollection,
			purpose: "Holds each series' early-access settings.",
			fields: [
				{
					field: EARLY_ACCESS_DAYS,
					type: ["integer" as const, "number" as const],
					purpose: "How many days before release supporters can read a scheduled entry.",
				},
				{
					field: EARLY_ACCESS_TIER,
					type: ["string" as const, "select" as const],
					purpose: "The tier needed to read the series' entries early.",
				},
			],
		},
	];
}
