/**
 * A small cache of published series' release settings (slug → early-access
 * days and tier) in plugin KV, because `ctx.content.get()` looks entries up by
 * ID only. Publish and unpublish hooks on the series collection keep it
 * current; activation and the rebuild route refill it.
 */
import {
	NO_SERIES_RELEASE,
	readSeriesRelease,
	type SeriesRelease,
	UNPUBLISHED_SERIES,
} from "./fields.js";

export const SERIES_CACHE_KEY = "state:series-release";

export type SeriesCache = Record<string, SeriesRelease>;

/** The parts of `ctx.kv` the cache needs. */
export interface VersionedKv {
	get<T>(key: string): Promise<T | null>;
	set(key: string, value: unknown): Promise<void>;
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the slug and fields from a content hook event or a content item.
 * Hook events and `ctx.content` items nest fields under `data`.
 */
export function readItem(content: Record<string, unknown>): {
	id: string | null;
	slug: string | null;
	status: string | null;
	data: Record<string, unknown>;
} {
	const data = isRecord(content.data) ? content.data : {};
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
	return {
		id: text(content.id),
		slug: text(content.slug),
		status: text(content.status),
		data,
	};
}

/**
 * Applies `change` to the cache with compare-and-set, retrying on conflicts.
 * Each attempt costs two bridge calls.
 */
export async function updateSeriesCache(
	kv: VersionedKv,
	change: (cache: SeriesCache) => SeriesCache,
	attempts = 3,
): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const current = await kv.getVersioned<SeriesCache>(SERIES_CACHE_KEY);
		const base = isRecord(current?.value) ? { ...current.value } : {};
		const result = await kv.compareAndSet(
			SERIES_CACHE_KEY,
			current?.revision ?? null,
			change(base),
		);
		if (result.applied) return;
	}
	throw new Error(`Couldn't update the series cache after ${attempts} attempts`);
}

/** Whether the cache knows `slug` as a published series (not a placeholder). */
export function isPublishedSeries(cache: SeriesCache | null, slug: string): boolean {
	const entry = cache?.[slug];
	return isRecord(entry) && entry.unpublished !== true;
}

export async function readSeriesCache(kv: Pick<VersionedKv, "get">): Promise<SeriesCache | null> {
	const cache = await kv.get<SeriesCache>(SERIES_CACHE_KEY);
	return isRecord(cache) ? cache : null;
}

/** One series' settings from the cache, or none. */
export function seriesReleaseFrom(cache: SeriesCache | null, slug: string | null): SeriesRelease {
	if (!cache || !slug) return NO_SERIES_RELEASE;
	const entry = cache[slug];
	if (!isRecord(entry)) return NO_SERIES_RELEASE;
	if (entry.unpublished === true) return UNPUBLISHED_SERIES;
	return readSeriesRelease({
		title: entry.title,
		early_access_days: entry.earlyAccessDays,
		early_access_tier: entry.tier,
		release_schedule: entry.schedule,
		on_hiatus: entry.onHiatus,
		hiatus_until: entry.hiatusUntil,
		hiatus_note: entry.hiatusNote,
	});
}
