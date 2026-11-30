import type { TimeBudget } from "@matterandmotion/emdash-plugin-toolkit";
import type { ContentLister } from "./navigation.js";
import { readNumber, readSeries } from "./numbering.js";
import type { SeriesSettings } from "./settings.js";

/**
 * The health report: per series, how many installments exist, which numbers
 * repeat, which are missing, and whether the automatic counter has fallen
 * behind (which happens when installments are imported without save hooks).
 */

export interface SeriesReport {
	series: string;
	count: number;
	unnumbered: number;
	min: number | null;
	max: number | null;
	duplicates: number[];
	/** The first missing numbers between min and max (at most `MISSING_LIMIT`). */
	missing: number[];
	missingCount: number;
	/** The last number the counter handed out, or null if it has none. */
	counter: number | null;
	/** True when the next automatic number would reuse an existing one. */
	counterBehind: boolean;
}

export interface ScannedEntry {
	series: string | undefined;
	number: number | undefined;
}

export const MISSING_LIMIT = 50;
const MAX_GAP_SCAN = 100_000;

export function summarizeSeries(
	entries: readonly ScannedEntry[],
	counters: ReadonlyMap<string, number> = new Map(),
): SeriesReport[] {
	const bySeries = new Map<string, ScannedEntry[]>();
	for (const entry of entries) {
		if (entry.series === undefined) continue;
		const list = bySeries.get(entry.series) ?? [];
		list.push(entry);
		bySeries.set(entry.series, list);
	}

	const reports: SeriesReport[] = [];
	for (const [series, list] of [...bySeries].sort(([a], [b]) => a.localeCompare(b))) {
		const seen = new Map<number, number>();
		let unnumbered = 0;
		for (const { number } of list) {
			if (number === undefined) unnumbered++;
			else seen.set(number, (seen.get(number) ?? 0) + 1);
		}
		const numbers = [...seen.keys()].sort((a, b) => a - b);
		const min = numbers[0] ?? null;
		const max = numbers.at(-1) ?? null;
		const missing: number[] = [];
		let missingCount = 0;
		if (min !== null && max !== null) {
			missingCount = max - min + 1 - numbers.length;
			for (let n = min; n <= max && n - min < MAX_GAP_SCAN && missing.length < MISSING_LIMIT; n++) {
				if (!seen.has(n)) missing.push(n);
			}
		}
		const counter = counters.get(series) ?? null;
		reports.push({
			series,
			count: list.length,
			unnumbered,
			min,
			max,
			duplicates: numbers.filter((n) => (seen.get(n) ?? 0) > 1),
			missing,
			missingCount,
			counter,
			counterBehind: max !== null && (counter ?? 0) < max,
		});
	}
	return reports;
}

export interface ScanResult {
	entries: ScannedEntry[];
	complete: boolean;
	calls: number;
}

/**
 * Reads every entry of a collection (any status) in pages of 100, stopping early
 * when the time budget runs low or `maxCalls` pages have been read.
 */
export async function scanCollection(
	content: ContentLister,
	collection: string,
	fields: Pick<SeriesSettings, "seriesField" | "numberField">,
	budget: TimeBudget,
	maxCalls: number,
): Promise<ScanResult> {
	const entries: ScannedEntry[] = [];
	let cursor: string | undefined;
	let calls = 0;
	while (calls < maxCalls && !budget.exhausted(500)) {
		const page = await content.list(
			collection,
			cursor === undefined ? { limit: 100 } : { limit: 100, cursor },
		);
		calls++;
		for (const item of page.items) {
			entries.push({
				series: readSeries(item.data[fields.seriesField]),
				number: readNumber(item.data[fields.numberField]),
			});
		}
		if (!page.hasMore || !page.cursor) return { entries, complete: true, calls };
		cursor = page.cursor;
	}
	return { entries, complete: false, calls };
}
