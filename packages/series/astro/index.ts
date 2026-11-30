/**
 * Site-side helpers for templates: series queries on top of EmDash's
 * `getEmDashCollection`. They run in the site (not the plugin sandbox), read
 * only published entries, and use the same indexed `series` and `number`
 * fields as the plugin. Chapters are just another series collection, so
 * `getSeriesEntries({ collection: "chapters", series })` lists them.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */
import { type CacheHint, type ContentEntry, getEmDashCollection, type WhereValue } from "emdash";

export interface SeriesFields {
	/** The installment collection, for example "episodes". */
	collection: string;
	/** Field holding the series slug. Default "series". */
	seriesField?: string;
	/** Field holding the installment number. Default "number". */
	numberField?: string;
}

export interface SeriesNavigation<T> {
	first: ContentEntry<T> | null;
	previous: ContentEntry<T> | null;
	next: ContentEntry<T> | null;
	latest: ContentEntry<T> | null;
	/** Pass to `Astro.cache.set()` so the page is invalidated when any of these change. */
	cacheHint: CacheHint;
}

function names(options: SeriesFields) {
	return {
		seriesField: options.seriesField ?? "series",
		numberField: options.numberField ?? "number",
	};
}

/** Combines cache hints from several queries: all tags, latest modification. */
export function mergeCacheHints(hints: readonly CacheHint[]): CacheHint {
	const tags = [...new Set(hints.flatMap((hint) => hint.tags ?? []))];
	const times = hints
		.map((hint) => hint.lastModified?.getTime())
		.filter((time): time is number => time !== undefined);
	const merged: CacheHint = {};
	if (tags.length > 0) merged.tags = tags;
	if (times.length > 0) merged.lastModified = new Date(Math.max(...times));
	return merged;
}

async function one<T>(
	options: SeriesFields,
	where: Record<string, WhereValue>,
	direction: "asc" | "desc",
): Promise<{ entry: ContentEntry<T> | null; cacheHint: CacheHint }> {
	const { numberField } = names(options);
	const { entries, cacheHint } = await getEmDashCollection<string, T>(options.collection, {
		where,
		orderBy: { [numberField]: direction },
		limit: 1,
	});
	return { entry: entries[0] ?? null, cacheHint };
}

/**
 * First, previous, next and latest installments around `number` in a series.
 * Four one-row queries on the indexed fields. (The loader takes range bounds as
 * strings; the database compares them numerically against the integer column.)
 */
export async function getSeriesNav<T = Record<string, unknown>>(
	options: SeriesFields & { series: string; number: number },
): Promise<SeriesNavigation<T>> {
	const { seriesField, numberField } = names(options);
	const inSeries = { [seriesField]: options.series };
	const [first, previous, next, latest] = await Promise.all([
		one<T>(options, inSeries, "asc"),
		one<T>(options, { ...inSeries, [numberField]: { lt: String(options.number) } }, "desc"),
		one<T>(options, { ...inSeries, [numberField]: { gt: String(options.number) } }, "asc"),
		one<T>(options, inSeries, "desc"),
	]);
	return {
		first: first.entry,
		previous: previous.entry,
		next: next.entry,
		latest: latest.entry,
		cacheHint: mergeCacheHints([first, previous, next, latest].map((r) => r.cacheHint)),
	};
}

/** One page of a series in number order. Pass `nextCursor` back as `cursor` for the next page. */
export async function getSeriesEntries<T = Record<string, unknown>>(
	options: SeriesFields & {
		series: string;
		limit?: number;
		cursor?: string;
		direction?: "asc" | "desc";
	},
) {
	const { seriesField, numberField } = names(options);
	const { entries, cacheHint, nextCursor } = await getEmDashCollection<string, T>(
		options.collection,
		{
			where: { [seriesField]: options.series },
			orderBy: { [numberField]: options.direction ?? "asc" },
			limit: options.limit ?? 100,
			...(options.cursor === undefined ? {} : { cursor: options.cursor }),
		},
	);
	return { entries, cacheHint, nextCursor };
}

/**
 * The latest installment: the highest number in `series`, or, without a
 * series, the most recently published installment in the collection.
 */
export async function getLatestEntry<T = Record<string, unknown>>(
	options: SeriesFields & { series?: string },
): Promise<{ entry: ContentEntry<T> | null; cacheHint: CacheHint }> {
	if (options.series !== undefined) {
		const { seriesField } = names(options);
		return one<T>(options, { [seriesField]: options.series }, "desc");
	}
	const { entries, cacheHint } = await getEmDashCollection<string, T>(options.collection, {
		orderBy: { published_at: "desc" },
		limit: 1,
	});
	return { entry: entries[0] ?? null, cacheHint };
}

/**
 * A random installment of a series: picks a number between the first and the
 * latest, then takes the first installment at or after it. Gaps make the
 * installment after a gap a little more likely. Don't cache the result.
 */
export async function getRandomEntry<T = Record<string, unknown>>(
	options: SeriesFields & { series: string; random?: () => number },
): Promise<ContentEntry<T> | null> {
	const { seriesField, numberField } = names(options);
	const inSeries = { [seriesField]: options.series };
	const [first, latest] = await Promise.all([
		one<T>(options, inSeries, "asc"),
		one<T>(options, inSeries, "desc"),
	]);
	const low = readNumber(first.entry, numberField);
	const high = readNumber(latest.entry, numberField);
	if (low === undefined || high === undefined) return first.entry;
	const pick = low + Math.floor((options.random ?? Math.random)() * (high - low + 1));
	const { entry } = await one<T>(
		options,
		{ ...inSeries, [numberField]: { gte: String(pick) } },
		"asc",
	);
	return entry ?? latest.entry;
}

function readNumber(entry: ContentEntry<unknown> | null, field: string): number | undefined {
	const data = entry?.data as Record<string, unknown> | undefined;
	const value = data?.[field];
	return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}
