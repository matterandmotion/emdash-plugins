/**
 * What the plugin stores, the storage keys, and parsing of everything readers
 * send. Pure functions, so they're tested without a runtime.
 */

import { SLUG } from "./settings.js";

export type Kind = "bookmarks" | "progress" | "follows";
export const KINDS: readonly Kind[] = ["bookmarks", "progress", "follows"];

/** One bookmarked entry. */
export interface BookmarkDoc {
	userId: string;
	collection: string;
	entryId: string;
	/** The entry's series when it was bookmarked, or null. */
	series: string | null;
	createdAt: string;
}

/** The last entry a reader read in a series (or one entry outside a series). */
export interface ProgressDoc {
	userId: string;
	collection: string;
	series: string | null;
	entryId: string;
	/** Where in the entry: a page index, a scroll fraction, or whatever the site records. */
	position: number | null;
	updatedAt: string;
}

/** A followed series (`series` set) or a whole collection (`series` null). */
export interface FollowDoc {
	userId: string;
	collection: string;
	series: string | null;
	createdAt: string;
}

/** Per-reader counts that enforce the caps. */
export interface ReaderDoc {
	bookmarks: number;
	progress: number;
	follows: number;
	updatedAt: string;
}

// ---------------------------------------------------------------------------
// Keys

export function bookmarkKey(userId: string, collection: string, entryId: string): string {
	return `${userId}:${collection}:${entryId}`;
}

/** Progress is kept per series, or per entry for entries outside a series. */
export function progressKey(
	userId: string,
	collection: string,
	scope: { series: string | null; entryId: string },
): string {
	return scope.series !== null
		? `${userId}:${collection}:s:${scope.series}`
		: `${userId}:${collection}:e:${scope.entryId}`;
}

export function followKey(userId: string, collection: string, series: string | null): string {
	return series !== null ? `${userId}:s:${collection}:${series}` : `${userId}:c:${collection}`;
}

// ---------------------------------------------------------------------------
// What readers see (never the user ID)

export interface BookmarkView {
	collection: string;
	id: string;
	series: string | null;
	createdAt: string;
}

export interface ProgressView {
	collection: string;
	series: string | null;
	id: string;
	position: number | null;
	updatedAt: string;
}

export interface FollowView {
	collection: string;
	series: string | null;
	createdAt: string;
}

export function bookmarkView(doc: BookmarkDoc): BookmarkView {
	return {
		collection: doc.collection,
		id: doc.entryId,
		series: doc.series,
		createdAt: doc.createdAt,
	};
}

export function progressView(doc: ProgressDoc): ProgressView {
	return {
		collection: doc.collection,
		series: doc.series,
		id: doc.entryId,
		position: doc.position,
		updatedAt: doc.updatedAt,
	};
}

export function followView(doc: FollowDoc): FollowView {
	return { collection: doc.collection, series: doc.series, createdAt: doc.createdAt };
}

// ---------------------------------------------------------------------------
// Parsing reader input

/** EmDash entry IDs are ULIDs; seeds and imports may use other short IDs. */
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
export const MAX_SERIES_LENGTH = 200;
/** The largest position stored (positions are the site's own numbers). */
export const MAX_POSITION = 1_000_000_000;

export function parseCollection(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return SLUG.test(trimmed) ? trimmed : null;
}

export function parseEntryId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return ENTRY_ID.test(trimmed) ? trimmed : null;
}

/** A series value (the series field's content, usually a slug); null when missing or malformed. */
export function parseSeries(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.length > MAX_SERIES_LENGTH || CONTROL.test(trimmed)) return null;
	return trimmed;
}

/**
 * A position: `undefined`/`null` mean none; otherwise a finite number from 0 to
 * `MAX_POSITION`, kept to six decimal places. `undefined` return = invalid.
 */
export function parsePosition(value: unknown): number | null | undefined {
	if (value === undefined || value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0 || value > MAX_POSITION) return undefined;
	return Math.round(value * 1e6) / 1e6;
}

export function parseLimit(value: unknown, fallback: number, max: number): number {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number < 1) return fallback;
	return Math.min(Math.floor(number), max);
}

/** Cursors come from the plugin's own lists; anything else is ignored. */
export function parseCursor(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 2000 ? value : undefined;
}

/** How far back a guest's timestamps may go. */
const OLDEST_TIMESTAMP = Date.UTC(2000, 0, 1);

/**
 * A client-supplied time (ISO string or epoch milliseconds), clamped to now;
 * `now` when missing or unreadable.
 */
export function parseTimestamp(value: unknown, now: Date): string {
	let time = Number.NaN;
	if (typeof value === "string" && value.length <= 40) time = Date.parse(value);
	else if (typeof value === "number") time = value;
	if (!Number.isFinite(time) || time < OLDEST_TIMESTAMP || time > now.getTime()) {
		return now.toISOString();
	}
	return new Date(time).toISOString();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Guest merge

/** Most items one merge request takes (all kinds together), so it fits a sandboxed request. */
export const MERGE_BATCH = 6;

export interface MergeBookmark {
	index: number;
	collection: string;
	id: string;
	at: string;
}

export interface MergeProgress {
	index: number;
	collection: string;
	id: string;
	position: number | null;
	at: string;
}

export interface MergeFollow {
	index: number;
	collection: string;
	series: string | null;
	at: string;
}

export type SkipReason = "invalid" | "not-found" | "limit" | "busy";

export interface Skipped {
	kind: Kind;
	/** The item's place in the request's list of that kind. */
	index: number;
	reason: SkipReason;
}

export interface MergeInput {
	bookmarks: MergeBookmark[];
	progress: MergeProgress[];
	follows: MergeFollow[];
	skipped: Skipped[];
	/** Items repeated within the request (merged once). */
	repeats: number;
}

function listOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** Total items in a merge request, before validation. */
export function mergeSize(input: Record<string, unknown>): number {
	return KINDS.reduce((total, kind) => total + listOf(input[kind]).length, 0);
}

/**
 * Validates every item of a guest merge. Invalid items are reported, repeats
 * within the request are merged once, and progress is ordered oldest first so
 * the newest write for a series wins.
 */
export function parseMergeInput(input: Record<string, unknown>, now: Date): MergeInput {
	const result: MergeInput = { bookmarks: [], progress: [], follows: [], skipped: [], repeats: 0 };
	const seen = new Set<string>();
	const first = (key: string) => {
		if (seen.has(key)) {
			result.repeats++;
			return false;
		}
		seen.add(key);
		return true;
	};

	listOf(input.bookmarks).forEach((raw, index) => {
		const item = isRecord(raw) ? raw : {};
		const collection = parseCollection(item.collection);
		const id = parseEntryId(item.id);
		if (!collection || !id) {
			result.skipped.push({ kind: "bookmarks", index, reason: "invalid" });
			return;
		}
		if (!first(`b:${collection}:${id}`)) return;
		result.bookmarks.push({ index, collection, id, at: parseTimestamp(item.at, now) });
	});

	listOf(input.progress).forEach((raw, index) => {
		const item = isRecord(raw) ? raw : {};
		const collection = parseCollection(item.collection);
		const id = parseEntryId(item.id);
		const position = parsePosition(item.position);
		if (!collection || !id || position === undefined) {
			result.skipped.push({ kind: "progress", index, reason: "invalid" });
			return;
		}
		result.progress.push({ index, collection, id, position, at: parseTimestamp(item.at, now) });
	});
	result.progress.sort((a, b) => a.at.localeCompare(b.at) || a.index - b.index);

	listOf(input.follows).forEach((raw, index) => {
		const item = isRecord(raw) ? raw : {};
		const collection = parseCollection(item.collection);
		const hasSeries = item.series !== undefined && item.series !== null && item.series !== "";
		const series = hasSeries ? parseSeries(item.series) : null;
		if (!collection || (hasSeries && series === null)) {
			result.skipped.push({ kind: "follows", index, reason: "invalid" });
			return;
		}
		if (!first(`f:${collection}:${series ?? ""}`)) return;
		result.follows.push({ index, collection, series, at: parseTimestamp(item.at, now) });
	});

	return result;
}
