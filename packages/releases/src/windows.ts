/**
 * Early-access windows: which unpublished entries readers can open, and from
 * when. Pure functions; `plugin.ts` does the reading and writing.
 *
 * - A **scheduled** entry opens to supporters at `early_access_at`. When an
 *   editor leaves the field empty, it is computed from the series'
 *   `early_access_days`, and recomputed if the entry is rescheduled. A date
 *   the editor typed in is kept.
 * - A **draft** marked `members_only` is readable by supporters at any time
 *   and never goes public. Only the entry's own flag counts, so unfinished
 *   drafts are never exposed.
 * - Anything else (published, trashed, a plain draft) has no window.
 */
import {
	ACCESS_TIER,
	EARLY_ACCESS_AT,
	MEMBERS_ONLY,
	readBoolean,
	readTimestamp,
	type SeriesRelease,
} from "./fields.js";
import { parseTier } from "./settings.js";

/**
 * `none` is a dormant record: the entry has no window, but the plugin wrote its
 * `early_access_at`, so a later reschedule can tell that value from an
 * editor's. Queries for open entries never match it.
 */
export type WindowKind = "early" | "members" | "none";

/** Stored in the `windows` collection, keyed `<collection>:<id>`. */
export interface Window {
	kind: WindowKind;
	collection: string;
	id: string;
	slug: string | null;
	series: string | null;
	title: string | null;
	/** When readers with the tier can open it; null for members-only entries. */
	earlyAccessAt: string | null;
	/** The scheduled public release; null for members-only entries. */
	releaseAt: string | null;
	/** The tier needed, or null to let the site decide. */
	tier: string | null;
	/** The `early_access_at` value this plugin wrote, so a reschedule can recompute it. */
	computed: string | null;
	/**
	 * The plugin's previous `early_access_at` while `computed` is being written
	 * over it. The window is stored before the entry is written, so if the write
	 * never lands (a call cut short), the entry still holds this value and the
	 * next run knows it is the plugin's, not an editor's.
	 */
	replaced?: string | null;
	/**
	 * When readers could first open it. Early access: its `earlyAccessAt`, or
	 * the time the window was stored if that was later (an entry scheduled with
	 * its early access already started); `gated/opened` lists windows by this
	 * time, so neither kind is missed. Members-only: when the window was first
	 * stored. Lists show the newest first and feeds date items by it.
	 */
	openAt?: string | null;
	updatedAt: string;
}

export function windowKey(collection: string, id: string): string {
	return `${collection}:${id}`;
}

/** The entry as the plugin sees it: its row, with the latest (draft) field values. */
export interface EntryState {
	collection: string;
	id: string;
	slug: string | null;
	status: string;
	scheduledAt: string | null;
	/** The draft revision's data when there is one, otherwise the row's. */
	data: Record<string, unknown>;
	series: string | null;
}

export interface WindowDecision {
	/** The record to store, or null to delete any stored one. Kind `none` means no access. */
	window: Window | null;
	/** A new `early_access_at` to write to the entry (null clears it); undefined writes nothing. */
	write?: string | null;
}

const DAY_MS = 86_400_000;

function later(a: string, b: string): string {
	return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * When an early window opened, or opens. A window that was open and still is
 * keeps the time it opened, so editing or rescheduling an open entry doesn't
 * open it again (nor list it again in `gated/opened`, nor make it new in a
 * feed); one that wasn't open yet opens at its (new) early-access time, or now
 * if that has passed. Windows stored before `openAt` existed use the time they
 * were last stored.
 */
export function openTime(earlyAccessAt: string, previous: Window | null, now: Date): string {
	if (previous?.kind === "early" && previous.earlyAccessAt) {
		const before = previous.openAt ?? later(previous.earlyAccessAt, previous.updatedAt);
		if (previous.earlyAccessAt === earlyAccessAt) return before;
		const time = now.getTime();
		if (Date.parse(before) <= time && Date.parse(earlyAccessAt) <= time) return before;
	}
	return later(earlyAccessAt, now.toISOString());
}

/**
 * When a members-only window opened: kept while it stays members-only, so
 * edits don't make it new again. Windows stored before members-only open
 * times existed use the time they were last stored.
 */
export function membersOpenTime(previous: Window | null, now: Date): string {
	if (previous?.kind === "members") return previous.openAt ?? previous.updatedAt;
	return now.toISOString();
}

function titleOf(data: Record<string, unknown>): string | null {
	const title = data.title;
	return typeof title === "string" && title.trim() !== "" ? title : null;
}

function tierFor(
	entry: EntryState,
	series: SeriesRelease,
	defaultTier: string | null,
): string | null {
	return parseTier(entry.data[ACCESS_TIER]) ?? series.tier ?? defaultTier;
}

/**
 * Decides the entry's window. `previous` is the stored window (if any), used
 * to tell a computed `early_access_at` from one an editor typed in.
 */
export function decideWindow(
	entry: EntryState,
	series: SeriesRelease,
	previous: Window | null,
	options: { defaultTier: string | null; now: Date; recompute: boolean },
): WindowDecision {
	const base = {
		collection: entry.collection,
		id: entry.id,
		slug: entry.slug,
		series: entry.series,
		title: titleOf(entry.data),
		tier: tierFor(entry, series, options.defaultTier),
		updatedAt: options.now.toISOString(),
	};
	const current = readTimestamp(entry.data[EARLY_ACCESS_AT]);
	// The value is ours when it matches what we last wrote, or what we were
	// writing over when that write may not have landed; an editor's value is kept.
	const ownsCurrent =
		current !== null &&
		previous !== null &&
		(current === previous.computed || current === (previous.replaced ?? null));
	/** When writing over our own value, the window remembers it until the write is seen. */
	const replacing = (write: string | null | undefined) =>
		write !== undefined && ownsCurrent ? current : null;
	/** No access; remember our value (if any) so a reschedule can replace it. */
	const none = (computed: string | null, write?: string | null): WindowDecision => {
		const replaced = replacing(write);
		const window: Window | null =
			computed === null && replaced === null
				? null
				: {
						...base,
						kind: "none",
						earlyAccessAt: null,
						releaseAt: null,
						tier: null,
						computed,
						replaced,
						openAt: null,
					};
		return write === undefined ? { window } : { window, write };
	};

	if (entry.status === "draft") {
		if (!readBoolean(entry.data[MEMBERS_ONLY])) return none(ownsCurrent ? current : null);
		return {
			window: {
				...base,
				kind: "members",
				earlyAccessAt: null,
				releaseAt: null,
				computed: ownsCurrent ? current : null,
				replaced: null,
				openAt: membersOpenTime(previous, options.now),
			},
		};
	}

	const releaseAt = entry.status === "scheduled" ? readTimestamp(entry.scheduledAt) : null;
	if (!releaseAt) return none(ownsCurrent ? current : null);

	let earlyAccessAt = current;
	let computed: string | null = ownsCurrent ? current : null;
	let write: string | null | undefined;
	if (options.recompute && (current === null || ownsCurrent)) {
		const fromSeries =
			series.earlyAccessDays > 0
				? new Date(Date.parse(releaseAt) - series.earlyAccessDays * DAY_MS).toISOString()
				: null;
		if (fromSeries !== current) write = fromSeries;
		earlyAccessAt = fromSeries;
		computed = fromSeries;
	}

	if (!earlyAccessAt || Date.parse(earlyAccessAt) >= Date.parse(releaseAt)) {
		return none(computed, write);
	}
	const window: Window = {
		...base,
		kind: "early",
		earlyAccessAt,
		releaseAt,
		computed,
		replaced: replacing(write),
		openAt: openTime(earlyAccessAt, previous, options.now),
	};
	return write === undefined ? { window } : { window, write };
}

/** Whether a reader with access can open the entry now. */
export function isOpen(window: Pick<Window, "kind" | "earlyAccessAt">, now: Date): boolean {
	if (window.kind === "members") return true;
	if (window.kind === "none") return false;
	return window.earlyAccessAt !== null && Date.parse(window.earlyAccessAt) <= now.getTime();
}
