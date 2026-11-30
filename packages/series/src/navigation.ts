import { readNumber, readSeries } from "./numbering.js";
import type { SeriesSettings } from "./settings.js";

/**
 * Previous/next navigation from four indexed one-row queries. Only published
 * installments count, so a draft or scheduled installment never leaks into
 * the links.
 */

export interface NavItem {
	id: string;
	slug: string | null;
	title: string | null;
	number: number | null;
}

export interface SeriesNavigation {
	first: NavItem | null;
	previous: NavItem | null;
	next: NavItem | null;
	latest: NavItem | null;
}

export interface NavQuery {
	collection: string;
	series: string;
	number?: number;
}

type RangeFilter = { lt: number } | { gt: number };

/** The subset of `ctx.content` navigation needs. */
export interface ContentLister {
	list(
		collection: string,
		options: {
			limit?: number;
			cursor?: string;
			orderBy?: Record<string, "asc" | "desc">;
			where?: {
				status?: string;
				fieldFilters?: Record<string, string | number | RangeFilter>;
			};
		},
	): Promise<{
		items: Array<{ id: string; slug: string | null; data: Record<string, unknown> }>;
		cursor?: string;
		hasMore: boolean;
	}>;
}

function first(value: unknown): unknown {
	return Array.isArray(value) ? value[0] : value;
}

/** Validates the `nav` route's query string. */
export function parseNavQuery(input: unknown): NavQuery | { error: string } {
	const query =
		typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
	const collection = first(query.collection);
	const series = readSeries(first(query.series));
	const rawNumber = first(query.number);
	if (typeof collection !== "string" || !/^[a-z][a-z0-9_]*$/.test(collection)) {
		return { error: "collection is required" };
	}
	if (series === undefined) return { error: "series is required" };
	if (rawNumber === undefined || rawNumber === "") return { collection, series };
	const number = readNumber(rawNumber);
	if (number === undefined) return { error: "number must be a whole number" };
	return { collection, series, number };
}

export function toNavItem(
	item: { id: string; slug: string | null; data: Record<string, unknown> } | undefined,
	numberField: string,
): NavItem | null {
	if (!item) return null;
	const title = item.data.title;
	return {
		id: item.id,
		slug: item.slug,
		title: typeof title === "string" ? title : null,
		number: readNumber(item.data[numberField]) ?? null,
	};
}

/** Loads navigation for one installment (or, without a number, first and latest only). */
export async function loadNavigation(
	content: ContentLister,
	query: NavQuery,
	fields: Pick<SeriesSettings, "seriesField" | "numberField">,
): Promise<SeriesNavigation> {
	const { seriesField, numberField } = fields;
	const one = async (range: RangeFilter | null, direction: "asc" | "desc") => {
		const fieldFilters: Record<string, string | number | RangeFilter> = {
			[seriesField]: query.series,
		};
		if (range) fieldFilters[numberField] = range;
		const { items } = await content.list(query.collection, {
			limit: 1,
			orderBy: { [numberField]: direction },
			where: { status: "published", fieldFilters },
		});
		return toNavItem(items[0], numberField);
	};

	const number = query.number;
	const [firstItem, previous, next, latest] = await Promise.all([
		one(null, "asc"),
		number === undefined ? null : one({ lt: number }, "desc"),
		number === undefined ? null : one({ gt: number }, "asc"),
		one(null, "desc"),
	]);
	return { first: firstItem, previous, next, latest };
}
