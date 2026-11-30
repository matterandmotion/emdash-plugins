import type { SeriesSettings } from "./settings.js";

/**
 * Automatic numbering. Each series has a counter in plugin storage (key
 * `<collection>::<series>`). A new installment with no number takes the next
 * value; an installment saved with an explicit number raises the counter so a
 * later automatic number can't collide with it. Counters never go down, so a
 * deleted installment's number isn't reused.
 */

export type NumberingDecision =
	| { kind: "assign"; series: string }
	| { kind: "raise"; series: string; number: number }
	| { kind: "skip"; reason: SkipReason };

export type SkipReason = "no-series" | "not-in-update" | "translation" | "not-a-whole-number";

export interface SaveDetails {
	content: Record<string, unknown>;
	isNew: boolean;
	/** Set when the save creates a translation of another entry. */
	translationOf?: string | undefined;
}

const MAX_SERIES_LENGTH = 200;

function isEmpty(value: unknown): boolean {
	return value === undefined || value === null || value === "";
}

/** Reads a whole, non-negative number from a field value (numbers or digit strings). */
export function readNumber(value: unknown): number | undefined {
	const number =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d+$/.test(value.trim())
				? Number(value.trim())
				: Number.NaN;
	return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

/** Reads a series slug from a field value. */
export function readSeries(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const series = value.trim();
	return series && series.length <= MAX_SERIES_LENGTH ? series : undefined;
}

/**
 * Decides what a save means for numbering. An update only gets a number when
 * it explicitly clears the field: partial updates that leave the field out are
 * left alone. Translations keep their source's number.
 */
export function decideNumbering(
	save: SaveDetails,
	fields: Pick<SeriesSettings, "seriesField" | "numberField">,
): NumberingDecision {
	const series = readSeries(save.content[fields.seriesField]);
	if (series === undefined) return { kind: "skip", reason: "no-series" };

	const value = save.content[fields.numberField];
	if (isEmpty(value)) {
		if (save.translationOf) return { kind: "skip", reason: "translation" };
		if (!save.isNew && !(fields.numberField in save.content)) {
			return { kind: "skip", reason: "not-in-update" };
		}
		return { kind: "assign", series };
	}

	const number = readNumber(value);
	if (number === undefined) return { kind: "skip", reason: "not-a-whole-number" };
	return { kind: "raise", series, number };
}

/** The storage key of a series' counter. */
export function counterKey(collection: string, series: string): string {
	return `${collection}::${series}`;
}
