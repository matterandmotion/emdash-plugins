/**
 * A small cache of published series (slug → title and path) in plugin KV, so
 * structured data can name an installment's series in one read. Publish and
 * unpublish hooks keep it current; activation and the health route rebuild it.
 */

export const SERIES_INDEX_KEY = "state:series-index";

export interface SeriesSummary {
	title: string | null;
	path: string | null;
}

export type SeriesIndex = Record<string, SeriesSummary>;

/** The parts of `ctx.kv` the index needs. */
export interface VersionedKv {
	get<T>(key: string): Promise<T | null>;
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean }>;
	set(key: string, value: unknown): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Builds a public path from a collection URL pattern. Returns null when the
 * pattern is missing or uses tokens other than `{slug}` and `{id}`.
 */
export function pathFromPattern(
	pattern: string | null | undefined,
	entry: { id: string; slug: string },
): string | null {
	if (!pattern) return null;
	const path = pattern
		.replaceAll("{slug}", encodeURIComponent(entry.slug))
		.replaceAll("{id}", encodeURIComponent(entry.id));
	return path.includes("{") ? null : path;
}

/**
 * Reads the slug, ID and title from a content hook event or a content item.
 * Hook events and `ctx.content` items nest fields under `data`; flat records work too.
 */
export function readEntry(content: Record<string, unknown>): {
	id: string | null;
	slug: string | null;
	title: string | null;
} {
	const data = isRecord(content.data) ? content.data : content;
	return {
		id: text(content.id) ?? text(data.id),
		slug: text(content.slug) ?? text(data.slug),
		title: text(data.title) ?? text(data.name),
	};
}

/** Applies `change` to the index with compare-and-set, retrying on conflicts. */
export async function updateSeriesIndex(
	kv: VersionedKv,
	change: (index: SeriesIndex) => SeriesIndex,
	attempts = 5,
): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const current = await kv.getVersioned<SeriesIndex>(SERIES_INDEX_KEY);
		const base = isRecord(current?.value) ? { ...current.value } : {};
		const result = await kv.compareAndSet(
			SERIES_INDEX_KEY,
			current?.revision ?? null,
			change(base),
		);
		if (result.applied) return;
	}
	throw new Error(`Couldn't update the series index after ${attempts} attempts`);
}

export async function readSeriesIndex(kv: VersionedKv): Promise<SeriesIndex> {
	const index = await kv.get<SeriesIndex>(SERIES_INDEX_KEY);
	return isRecord(index) ? index : {};
}
