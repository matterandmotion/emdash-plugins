import {
	type CollectionInfo,
	checkCollection,
	describeProblem,
	guardAfterHook,
	TimeBudget,
	type TypedStore,
	typedStore,
} from "@matterandmotion/emdash-plugin-toolkit";
import type {
	ContentDeleteEvent,
	ContentHookEvent,
	CronEvent,
	PluginContext,
	SandboxedPlugin,
} from "emdash/plugin";
import { type BufferReport, bufferAlert, bufferReports } from "./buffers.js";
import {
	ACCESS_TIER,
	EARLY_ACCESS_AT,
	isManaged,
	MEMBERS_ONLY,
	NO_SERIES_RELEASE,
	onHiatus,
	readBoolean,
	readSeriesRelease,
	readSeriesSlug,
	readTimestamp,
	requirementsFor,
	type SeriesRelease,
	selectCollections,
} from "./fields.js";
import { describeSchedule, nextSlots, parseSchedule, toMinute } from "./schedule.js";
import {
	readItem,
	readSeriesCache,
	type SeriesCache,
	seriesReleaseFrom,
	updateSeriesCache,
} from "./series-cache.js";
import { loadSettings, parseTier, type ReleasesSettings } from "./settings.js";
import {
	decideWindow,
	type EntryState,
	isOpen,
	type Window,
	type WindowKind,
	windowKey,
} from "./windows.js";

/** Pages of 100 series the cache rebuild reads. */
const SERIES_PAGES = 3;
/**
 * Entries the rebuild route handles per call. Each costs up to four bridge
 * calls (revision, stored window, write, early_access_at), and sandboxed
 * plugins get 30 per invocation.
 */
const REBUILD_ENTRIES = 5;
const SLUG = /^[a-z][a-z0-9_]*$/;
const MAX_LIST = 100;
/** The hourly task that checks release buffers. */
const BUFFER_TASK = "buffer-check";
/** Pages of 100 scheduled entries read when counting or finding taken slots. */
const SCHEDULED_PAGES = 5;
/**
 * Most slots one call reserves. Each costs a bridge call or two (sandboxed
 * plugins get 30 per invocation); reserve more by calling again.
 */
const MAX_RESERVE = 12;
const STATUS_TTL_MS = 60_000;
const SERIES_REREAD_KEY = "state:series-reread-at";

/** A release slot held for a while (`slots` collection), so two uploads can't take the same time. */
interface Slot {
	collection: string;
	series: string;
	at: string;
	token: string;
	reservedAt: string;
	expiresAt: string;
}

function slotsStore(ctx: PluginContext): TypedStore<Slot> {
	return typedStore<Slot>(ctx.storage.slots);
}

function slotKey(collection: string, series: string, instant: number): string {
	return `${collection}:${series}:${new Date(toMinute(instant)).toISOString()}`;
}

type StateEvent = { content: Record<string, unknown>; collection: string };

function windowsStore(ctx: PluginContext): TypedStore<Window> {
	return typedStore<Window>(ctx.storage.windows);
}

function text(value: unknown, max = 200): string | null {
	return typeof value === "string" && value !== "" && value.length <= max ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Series settings ───────────────────────────────────────────────────────

/**
 * Rebuilds the series cache from the published series. `remember` is a series
 * slug to record even if it isn't published, so an entry naming an unknown
 * series doesn't trigger a rebuild every time; publishing that series later
 * overwrites it.
 */
async function rebuildSeriesCache(
	ctx: PluginContext,
	settings: ReleasesSettings,
	budget: TimeBudget,
	remember?: string | null,
): Promise<{ cache: SeriesCache; complete: boolean }> {
	if (!ctx.content) return { cache: {}, complete: false };
	// Before the site has a series collection (a fresh install), there's nothing to read.
	if (ctx.schema && !(await ctx.schema.getCollection(settings.seriesCollection))) {
		return { cache: {}, complete: false };
	}
	const cache: SeriesCache = {};
	let complete = false;
	let cursor: string | undefined;
	for (let page = 0; page < SERIES_PAGES && !budget.exhausted(1000); page++) {
		const result = await ctx.content.list(settings.seriesCollection, {
			limit: 100,
			where: { status: "published" },
			...(cursor === undefined ? {} : { cursor }),
		});
		for (const item of result.items) {
			if (item.slug) cache[item.slug] = readSeriesRelease(item.data);
		}
		if (!result.hasMore || !result.cursor) {
			complete = true;
			break;
		}
		cursor = result.cursor;
	}
	if (remember && !(remember in cache)) cache[remember] = { ...NO_SERIES_RELEASE };
	// A complete read replaces the cache; a partial one merges without dropping the rest.
	await updateSeriesCache(ctx.kv, (current) => (complete ? cache : { ...current, ...cache }));
	return { cache, complete };
}

async function seriesRelease(
	ctx: PluginContext,
	settings: ReleasesSettings,
	slug: string | null,
): Promise<SeriesRelease> {
	if (!slug) return NO_SERIES_RELEASE;
	let cache = await readSeriesCache(ctx.kv);
	if (cache === null || !(slug in cache)) {
		cache = (await rebuildSeriesCache(ctx, settings, new TimeBudget(3000), slug)).cache;
	}
	return seriesReleaseFrom(cache, slug);
}

async function cacheSeries(event: StateEvent, ctx: PluginContext, published: boolean) {
	const { slug, data } = readItem(event.content);
	if (!slug) return;
	await updateSeriesCache(ctx.kv, (cache) => {
		if (published) return { ...cache, [slug]: readSeriesRelease(data) };
		// Unpublished: keep a placeholder so lookups don't rebuild the cache.
		return { ...cache, [slug]: { ...NO_SERIES_RELEASE } };
	});
}

// ── Windows ────────────────────────────────────────────────────────────────

/** The entry's row plus its latest field values (the draft revision, when there is one). */
async function loadEntry(
	ctx: PluginContext,
	collection: string,
	content: Record<string, unknown>,
	settings: ReleasesSettings,
): Promise<EntryState | null> {
	const item = readItem(content);
	if (!item.id || !ctx.content) return null;
	let status = item.status;
	let slug = item.slug;
	let scheduledAt = text(content.scheduledAt);
	let draftRevisionId = text(content.draftRevisionId);
	let data = item.data;
	if (status === null || !("draftRevisionId" in content)) {
		const current = await ctx.content.get(collection, item.id);
		if (!current) return null;
		status = current.status;
		slug = current.slug;
		scheduledAt = current.scheduledAt ?? null;
		draftRevisionId = current.draftRevisionId ?? null;
		data = current.data;
	}
	if (draftRevisionId && ctx.content.getRevision) {
		const revision = await ctx.content.getRevision(collection, item.id, draftRevisionId);
		if (revision) data = revision.data;
	}
	return {
		collection,
		id: item.id,
		slug,
		status,
		scheduledAt,
		data,
		series: readSeriesSlug(data[settings.seriesField]),
	};
}

/** Stores, replaces or deletes the entry's window. `recompute` re-derives early_access_at. */
async function refreshWindow(
	ctx: PluginContext,
	settings: ReleasesSettings,
	entry: EntryState,
	recompute: boolean,
): Promise<Window | null> {
	const store = windowsStore(ctx);
	const key = windowKey(entry.collection, entry.id);
	const previous = await store.get(key);
	const gated = entry.status === "scheduled" || entry.status === "draft";
	const release = gated ? await seriesRelease(ctx, settings, entry.series) : NO_SERIES_RELEASE;
	const decision = decideWindow(entry, release, previous, {
		defaultTier: settings.defaultTier,
		now: new Date(),
		recompute,
	});
	if (decision.write !== undefined && ctx.content?.update) {
		// The flat input form: `{ data: {...} }` throws. On an unpublished entry
		// the value lands in its draft revision, which core publishes on schedule.
		await ctx.content.update(entry.collection, entry.id, { [EARLY_ACCESS_AT]: decision.write });
	}
	if (decision.window) await store.put(key, decision.window);
	else if (previous) await store.deleteMany([key]);
	return decision.window;
}

async function onStateChange(event: StateEvent, ctx: PluginContext, recompute: boolean) {
	const settings = await loadSettings(ctx.settings);
	if (!(await isManaged(event.collection, settings, ctx.schema))) return;
	const entry = await loadEntry(ctx, event.collection, event.content, settings);
	if (!entry) return;
	await refreshWindow(ctx, settings, entry, recompute);
	// Scheduled into a reserved slot: the reservation has done its job.
	const at = entry.status === "scheduled" ? readTimestamp(entry.scheduledAt) : null;
	if (recompute && at && entry.series) {
		await slotsStore(ctx).deleteMany([slotKey(entry.collection, entry.series, Date.parse(at))]);
	}
}

async function dropWindow(collection: string, id: string | null, ctx: PluginContext) {
	if (!id) return;
	await windowsStore(ctx).deleteMany([windowKey(collection, id)]);
}

/**
 * Released or trashed: no more access, but keep a dormant record, so an old
 * early-access link can send readers on to the public page, and a reschedule
 * can recompute the early_access_at we wrote (see `WindowKind`).
 */
async function closeWindow(collection: string, id: string | null, ctx: PluginContext) {
	if (!id) return;
	const store = windowsStore(ctx);
	const key = windowKey(collection, id);
	const previous = await store.get(key);
	if (!previous || previous.kind === "none") return;
	await store.put(key, {
		...previous,
		kind: "none",
		earlyAccessAt: null,
		releaseAt: null,
		tier: null,
		openAt: null,
		updatedAt: new Date().toISOString(),
	});
}

// ── Gated reads ────────────────────────────────────────────────────────────

/**
 * Where a published entry lives. EmDash's `getPublicUrl` needs the site's
 * address, so fall back to the collection's URL pattern (`{slug}` and `{id}`).
 */
async function publicUrl(
	ctx: PluginContext,
	collection: string,
	item: { id: string; slug: string | null },
): Promise<string | null> {
	const url = await ctx.content?.getPublicUrl?.(collection, item.id);
	if (url) return url;
	const pattern = (await ctx.schema?.getCollection(collection))?.urlPattern;
	if (!pattern || !item.slug) return null;
	const path = pattern
		.replaceAll("{slug}", encodeURIComponent(item.slug))
		.replaceAll("{id}", encodeURIComponent(item.id));
	return path.includes("{") ? null : path;
}

/** What anyone may know about a gated entry: when, which series, which tier. Never what it is. */
interface GatedSummary {
	kind: WindowKind;
	collection: string;
	id: string;
	series: string | null;
	tier: string | null;
	earlyAccessAt: string | null;
	releaseAt: string | null;
}

/**
 * A gated entry with what it is (title and slug). Only the hub routes return
 * it; the site shows it only to readers its access check lets in (the `/astro`
 * helpers enforce that).
 */
interface GatedEntry extends GatedSummary {
	slug: string | null;
	title: string | null;
}

function summaryOf(entry: GatedSummary): GatedSummary {
	return {
		kind: entry.kind,
		collection: entry.collection,
		id: entry.id,
		series: entry.series,
		tier: entry.tier,
		earlyAccessAt: entry.earlyAccessAt,
		releaseAt: entry.releaseAt,
	};
}

function summarize(window: Window): GatedEntry {
	return { ...summaryOf(window), slug: window.slug, title: window.title };
}

/**
 * `gated/entry`'s answer. Only `open` says what the entry is (title, slug,
 * latest fields); the site still decides whether the reader may see it.
 */
export type GatedEntryResult =
	| { state: "not-found" }
	| { state: "released"; url: string | null }
	| ({ state: "not-yet" } & GatedSummary)
	| ({ state: "open"; data: Record<string, unknown> } & GatedEntry);

async function findWindow(
	store: TypedStore<Window>,
	collection: string,
	input: Record<string, unknown>,
): Promise<Window | null> {
	const id = text(input.id);
	if (id) return store.get(windowKey(collection, id));
	const slug = text(input.slug);
	if (!slug) return null;
	const found = await store.query({ where: { collection, slug }, limit: 1 });
	return found.items[0]?.data ?? null;
}

/**
 * The entry behind an early-access or members-only page. Checks the live row,
 * so an entry that was published, unscheduled or trashed since its window was
 * stored is never served. The title, slug and data come back only once the
 * window is open; the caller still decides whether the reader has the tier
 * (`getEarlyEntry()` drops them when the reader doesn't).
 */
async function gatedEntry(
	input: Record<string, unknown>,
	ctx: PluginContext,
): Promise<GatedEntryResult> {
	const collection = text(input.collection, 64);
	if (!collection || !SLUG.test(collection) || !ctx.content) return { state: "not-found" };
	const settings = await loadSettings(ctx.settings);
	if (!(await isManaged(collection, settings, ctx.schema))) return { state: "not-found" };

	const store = windowsStore(ctx);
	const window = await findWindow(store, collection, input);
	if (!window) return { state: "not-found" };

	const item = await ctx.content.get(collection, window.id);
	if (window.kind === "none") {
		// A closed window: only useful to send readers of an old link to the public page.
		if (item?.status !== "published") return { state: "not-found" };
		return { state: "released", url: await publicUrl(ctx, collection, item) };
	}
	if (!item) {
		await store.deleteMany([windowKey(collection, window.id)]);
		return { state: "not-found" };
	}
	if (item.status === "published") {
		await closeWindow(collection, window.id, ctx);
		return { state: "released", url: await publicUrl(ctx, collection, item) };
	}
	if (item.status !== (window.kind === "early" ? "scheduled" : "draft"))
		return { state: "not-found" };

	const revision =
		item.draftRevisionId && ctx.content.getRevision
			? await ctx.content.getRevision(collection, item.id, item.draftRevisionId)
			: null;
	const data = revision?.data ?? item.data;
	if (window.kind === "members" && !readBoolean(data[MEMBERS_ONLY])) return { state: "not-found" };

	const entry: GatedEntry = {
		...summarize(window),
		slug: item.slug,
		tier: parseTier(data[ACCESS_TIER]) ?? window.tier,
		earlyAccessAt:
			window.kind === "early"
				? (readTimestamp(data[EARLY_ACCESS_AT]) ?? window.earlyAccessAt)
				: null,
		releaseAt: window.kind === "early" ? (item.scheduledAt ?? window.releaseAt) : null,
	};
	// Not open to anyone yet: nothing about what it is, not even to the site.
	if (!isOpen(entry, new Date())) return { state: "not-yet", ...summaryOf(entry) };
	return { state: "open", ...entry, data };
}

/**
 * Entries readers with access can open now, newest first: titles and slugs,
 * no content. For site code (a supporters' page or feed) that checks each
 * entry's tier before showing it; `listEarlyAccess()` does.
 */
async function gatedList(input: Record<string, unknown>, ctx: PluginContext) {
	const collection = text(input.collection, 64);
	const series = text(input.series);
	const limit = Math.min(
		Math.max(Number.isInteger(input.limit) ? Number(input.limit) : 20, 1),
		MAX_LIST,
	);
	const store = windowsStore(ctx);
	const now = new Date().toISOString();
	const [early, members] = await Promise.all([
		store.query({
			where: { kind: "early", earlyAccessAt: { lte: now } },
			orderBy: { earlyAccessAt: "desc" },
			limit: MAX_LIST,
		}),
		input.membersOnly === false
			? Promise.resolve({ items: [] as Array<{ id: string; data: Window }> })
			: store.query({ where: { kind: "members" }, limit: MAX_LIST }),
	]);
	const items = [...early.items, ...members.items]
		.map((item) => item.data)
		.filter(
			(window) =>
				(!collection || window.collection === collection) && (!series || window.series === series),
		)
		.slice(0, limit)
		.map(summarize);
	return { items };
}

// ── Newly opened ───────────────────────────────────────────────────────────

/** Most entries one `gated/opened` call returns: each costs a bridge call to re-check its row. */
const MAX_OPENED = 20;
/**
 * How far behind the current time `gated/opened` reads by default. A window
 * is stored a moment after its open time is decided, so a call reading right
 * up to now could miss one being written; the next call's range starts where
 * this one ended.
 */
const OPENED_LAG_MS = 60_000;

/** An early-access entry that opened to supporters, without its content. */
export interface OpenedEntry {
	collection: string;
	id: string;
	slug: string | null;
	series: string | null;
	title: string | null;
	tier: string | null;
	earlyAccessAt: string;
	releaseAt: string | null;
	/** When readers could first open it. */
	openAt: string;
}

export type OpenedResult =
	| { ok: true; items: OpenedEntry[]; cursor: string | null; since: string; until: string }
	| { ok: false; error: "invalid-since" | "invalid-until" | "invalid-cursor" };

function isoTime(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 40) return null;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * Early-access entries that opened in `(since, until]`, oldest first, for site
 * code that tells supporters about them. `until` defaults to a minute ago and
 * can't be later than now. Each entry's row is re-checked, so one that was
 * released, unscheduled or trashed since is left out (it still counts towards
 * the page, so keep paging while `cursor` isn't null).
 */
async function openedEntries(
	input: Record<string, unknown>,
	ctx: PluginContext,
): Promise<OpenedResult> {
	const since = isoTime(input.since);
	if (!since) return { ok: false, error: "invalid-since" };
	const now = Date.now();
	let until = new Date(now - OPENED_LAG_MS).toISOString();
	if (input.until !== undefined && input.until !== null) {
		const asked = isoTime(input.until);
		if (!asked) return { ok: false, error: "invalid-until" };
		until = Date.parse(asked) > now ? new Date(now).toISOString() : asked;
	}
	const limit = Math.min(
		Math.max(Number.isInteger(input.limit) ? Number(input.limit) : 10, 1),
		MAX_OPENED,
	);
	const cursor = text(input.cursor, 500);
	if (Date.parse(until) <= Date.parse(since)) {
		return { ok: true, items: [], cursor: null, since, until };
	}

	let page: Awaited<ReturnType<TypedStore<Window>["query"]>>;
	try {
		page = await windowsStore(ctx).query({
			where: { kind: "early", openAt: { gt: since, lte: until } },
			orderBy: { openAt: "asc" },
			limit,
			...(cursor ? { cursor } : {}),
		});
	} catch {
		// A cursor from another query, or a malformed one.
		return { ok: false, error: "invalid-cursor" };
	}
	const items: OpenedEntry[] = [];
	for (const { data: window } of page.items) {
		if (!window.earlyAccessAt || !window.openAt) continue;
		// The live row: a window whose hooks didn't run (released, trashed) is skipped.
		const item = await ctx.content?.get(window.collection, window.id).catch(() => null);
		if (item?.status !== "scheduled") continue;
		items.push({
			collection: window.collection,
			id: window.id,
			slug: item.slug ?? window.slug,
			series: window.series,
			title: window.title,
			tier: window.tier,
			earlyAccessAt: window.earlyAccessAt,
			releaseAt: item.scheduledAt ?? window.releaseAt,
			openAt: window.openAt,
		});
	}
	return {
		ok: true,
		items,
		cursor: page.hasMore ? (page.cursor ?? null) : null,
		since,
		until,
	};
}

// ── Rebuild ────────────────────────────────────────────────────────────────

/**
 * Re-reads scheduled entries (for example ones scheduled before the plugin was
 * installed) and stores their windows, a few per call. Call again with the
 * returned `next` until it is null. Members-only drafts are picked up the next
 * time they are saved.
 */
async function rebuild(input: Record<string, unknown>, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!ctx.content || !ctx.schema)
		return { done: 0, next: null, problems: ["Content access is unavailable."] };
	const budget = new TimeBudget(8000);
	const collections = selectCollections(await ctx.schema.listCollections(), settings);
	const start = isRecord(input.next) ? input.next : {};
	let index = Math.max(collections.indexOf(String(start.collection ?? collections[0])), 0);
	let cursor = typeof start.cursor === "string" ? start.cursor : undefined;
	if (index === 0 && cursor === undefined) await rebuildSeriesCache(ctx, settings, budget);

	let done = 0;
	while (index < collections.length && done < REBUILD_ENTRIES && !budget.exhausted(2000)) {
		const collection = collections[index] as string;
		const page = await ctx.content.list(collection, {
			limit: REBUILD_ENTRIES - done,
			where: { status: "scheduled" },
			...(cursor === undefined ? {} : { cursor }),
		});
		for (const item of page.items) {
			const entry = await loadEntry(
				ctx,
				collection,
				item as unknown as Record<string, unknown>,
				settings,
			);
			if (entry) await refreshWindow(ctx, settings, entry, true);
			done += 1;
		}
		if (page.hasMore && page.cursor) {
			cursor = page.cursor;
		} else {
			index += 1;
			cursor = undefined;
		}
	}
	const next =
		index < collections.length ? { collection: collections[index], cursor: cursor ?? null } : null;
	return { done, next };
}

// ── Schedules, slots and buffers ──────────────────────────────────────────

interface ScheduledEntry {
	collection: string;
	series: string | null;
	at: number;
}

/**
 * Scheduled entries in the given collections. The series comes from the row,
 * which for unpublished entries holds the values they were created with;
 * entries rarely change series once scheduled.
 */
async function scheduledEntries(
	ctx: PluginContext,
	settings: ReleasesSettings,
	collections: readonly string[],
	budget: TimeBudget,
): Promise<{ entries: ScheduledEntry[]; complete: boolean }> {
	const entries: ScheduledEntry[] = [];
	if (!ctx.content) return { entries, complete: false };
	let pages = 0;
	for (const collection of collections) {
		let cursor: string | undefined;
		do {
			if (pages >= SCHEDULED_PAGES || budget.exhausted(1500)) return { entries, complete: false };
			pages += 1;
			const page = await ctx.content.list(collection, {
				limit: 100,
				where: { status: "scheduled" },
				...(cursor === undefined ? {} : { cursor }),
			});
			for (const item of page.items) {
				const at = readTimestamp(item.scheduledAt);
				if (!at) continue;
				entries.push({
					collection,
					series: readSeriesSlug(item.data[settings.seriesField]),
					at: Date.parse(at),
				});
			}
			cursor = page.hasMore && page.cursor ? page.cursor : undefined;
		} while (cursor !== undefined);
	}
	return { entries, complete: true };
}

/**
 * The series cache. `fresh` re-reads the published series (seeds and imports
 * fire no hooks); otherwise a miss for `wanted` triggers a re-read at most once
 * a minute, so lookups of unknown slugs (the public status route) stay cheap.
 */
async function seriesCache(
	ctx: PluginContext,
	settings: ReleasesSettings,
	options: { fresh?: boolean; wanted?: string | null } = {},
): Promise<SeriesCache> {
	const rebuild = async () => (await rebuildSeriesCache(ctx, settings, new TimeBudget(3000))).cache;
	if (options.fresh) return rebuild();
	const cache = await readSeriesCache(ctx.kv);
	if (cache && (!options.wanted || options.wanted in cache)) return cache;
	const last = await ctx.kv.get<number>(SERIES_REREAD_KEY);
	const now = Date.now();
	if (cache && typeof last === "number" && now - last >= 0 && now - last < STATUS_TTL_MS)
		return cache;
	await ctx.kv.set(SERIES_REREAD_KEY, now);
	return rebuild();
}

export type ReserveResult =
	| { ok: true; token: string; expiresAt: string; slots: string[]; schedule: string }
	| {
			ok: false;
			error: "invalid-input" | "not-managed" | "no-schedule" | "invalid-schedule" | "hiatus";
	  };

/**
 * Holds the series' next free release times for a while, so a bulk upload can
 * schedule into them without another upload taking the same times. A slot is
 * free when no scheduled entry of the series and no live reservation uses it.
 * Scheduling an entry at a slot's time ends that slot's reservation.
 */
async function reserveSlots(
	input: Record<string, unknown>,
	ctx: PluginContext,
): Promise<ReserveResult> {
	const collection = text(input.collection, 64);
	const series = text(input.series);
	if (!collection || !SLUG.test(collection) || !series)
		return { ok: false, error: "invalid-input" };
	const settings = await loadSettings(ctx.settings);
	if (!(await isManaged(collection, settings, ctx.schema))) {
		return { ok: false, error: "not-managed" };
	}
	const release = await seriesRelease(ctx, settings, series);
	if (!release.schedule) return { ok: false, error: "no-schedule" };
	const schedule = parseSchedule(release.schedule, settings.timeZone);
	if (!schedule) return { ok: false, error: "invalid-schedule" };

	const now = Date.now();
	const requested = typeof input.after === "string" ? Date.parse(input.after) : Number.NaN;
	let after = Number.isFinite(requested) ? Math.max(now, requested) : now;
	if (onHiatus(release, new Date(now))) {
		if (!release.hiatusUntil) return { ok: false, error: "hiatus" };
		after = Math.max(after, Date.parse(release.hiatusUntil));
	}
	const count = Math.min(Math.max(Math.floor(Number(input.count) || 1), 1), MAX_RESERVE);
	const minutes = Math.min(Math.max(Math.floor(Number(input.minutes) || 30), 5), 120);

	const taken = new Set<number>();
	const { entries } = await scheduledEntries(ctx, settings, [collection], new TimeBudget(4000));
	for (const entry of entries) if (entry.series === series) taken.add(toMinute(entry.at));
	const store = slotsStore(ctx);
	const nowIso = new Date(now).toISOString();
	const held = await store.query({ where: { collection, series }, limit: MAX_LIST });
	for (const { data } of held.items) {
		if (data.expiresAt > nowIso) taken.add(toMinute(Date.parse(data.at)));
	}

	const token = crypto.randomUUID();
	const expiresAt = new Date(now + minutes * 60_000).toISOString();
	const reserved: string[] = [];
	for (const instant of nextSlots(schedule, after, count + 8, taken)) {
		if (reserved.length >= count) break;
		const at = new Date(instant).toISOString();
		const slot: Slot = { collection, series, at, token, reservedAt: nowIso, expiresAt };
		const key = slotKey(collection, series, instant);
		let won = (await store.compareAndSet(key, null, slot)).applied;
		// Someone else's slot that expired: take it over.
		if (!won)
			won = (await store.updateIf(key, { where: { expiresAt: { lt: nowIso } }, set: slot }))
				.applied;
		if (won) reserved.push(at);
	}
	return { ok: true, token, expiresAt, slots: reserved, schedule: describeSchedule(schedule) };
}

async function releaseSlots(input: Record<string, unknown>, ctx: PluginContext) {
	const token = text(input.token, 64);
	if (!token) return { released: 0 };
	const store = slotsStore(ctx);
	const held = await store.query({ where: { token }, limit: MAX_LIST });
	const released = await store.deleteMany(held.items.map((item) => item.id));
	return { released };
}

export interface ReleaseStatus {
	series: string | null;
	/** False when no published series has that slug. */
	found: boolean;
	title?: string | null;
	/** The posting schedule, such as "Mon, Thu 09:00 UTC". */
	schedule?: string | null;
	onHiatus?: boolean;
	hiatusUntil?: string | null;
	hiatusNote?: string | null;
	/** The next scheduled public release (of the series, or of the site). */
	nextRelease?: string | null;
}

/**
 * What a site shows in a banner or countdown: the next release, the posting
 * schedule and any hiatus. Times only, never what is scheduled. Cached for a
 * minute per series in KV; unknown series aren't looked up or cached.
 */
async function releaseStatus(
	input: Record<string, unknown>,
	ctx: PluginContext,
): Promise<ReleaseStatus> {
	const series = text(input.series);
	const settings = await loadSettings(ctx.settings);
	const cache = await seriesCache(ctx, settings, { wanted: series });
	if (series && !(series in cache)) return { series, found: false };

	const key = `state:status:${series ?? "*"}`;
	const now = Date.now();
	const cached = await ctx.kv.get<{ at: number; value: ReleaseStatus }>(key);
	if (cached && now - cached.at >= 0 && now - cached.at < STATUS_TTL_MS) return cached.value;

	const collections = selectCollections((await ctx.schema?.listCollections()) ?? [], settings);
	const { entries } = await scheduledEntries(ctx, settings, collections, new TimeBudget(3000));
	let next: number | null = null;
	for (const entry of entries) {
		if (series && entry.series !== series) continue;
		if (entry.at > now && (next === null || entry.at < next)) next = entry.at;
	}
	const release = series ? seriesReleaseFrom(cache, series) : null;
	const schedule = release ? parseSchedule(release.schedule, settings.timeZone) : null;
	const value: ReleaseStatus = {
		series: series ?? null,
		found: true,
		...(release
			? {
					title: release.title ?? null,
					schedule: schedule ? describeSchedule(schedule) : null,
					onHiatus: onHiatus(release, new Date(now)),
					hiatusUntil: release.hiatusUntil ?? null,
					hiatusNote: release.hiatusNote ?? null,
				}
			: {}),
		nextRelease: next === null ? null : new Date(next).toISOString(),
	};
	await ctx.kv.set(key, { at: now, value });
	return value;
}

/** Counts each scheduled series' queued entries. */
async function buffers(ctx: PluginContext, settings: ReleasesSettings): Promise<BufferReport[]> {
	const cache = await seriesCache(ctx, settings, { fresh: true });
	const collections = selectCollections((await ctx.schema?.listCollections()) ?? [], settings);
	const { entries } = await scheduledEntries(ctx, settings, collections, new TimeBudget(6000));
	const now = Date.now();
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (entry.series && entry.at > now)
			counts.set(entry.series, (counts.get(entry.series) ?? 0) + 1);
	}
	return bufferReports(cache, counts, {
		timeZone: settings.timeZone,
		threshold: settings.bufferThreshold,
		now: new Date(now),
	});
}

/** The hourly task: drop expired slot holds, and email about low buffers at most daily per series. */
async function checkBuffers(ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	const nowIso = new Date().toISOString();
	const slots = slotsStore(ctx);
	const expired = await slots.query({ where: { expiresAt: { lt: nowIso } }, limit: MAX_LIST });
	if (expired.items.length > 0) await slots.deleteMany(expired.items.map((item) => item.id));

	const low = (await buffers(ctx, settings)).filter((report) => report.low);
	if (low.length === 0) return;
	if (!settings.alertEmail || !ctx.email) {
		for (const report of low) {
			ctx.log.warn(
				`${report.title ?? report.series} has ${report.scheduled} scheduled entries left`,
			);
		}
		return;
	}
	const today = nowIso.slice(0, 10);
	for (const report of low) {
		const sentKey = `alert:${report.series}`;
		if ((await ctx.kv.get<string>(sentKey)) === today) continue;
		await ctx.email.send({ to: settings.alertEmail, ...bufferAlert(report, ctx.site.name) });
		await ctx.kv.set(sentKey, today);
	}
}

// ── Setup checks ───────────────────────────────────────────────────────────

function setupProblems(schema: readonly CollectionInfo[], settings: ReleasesSettings): string[] {
	const collections = selectCollections(schema, settings);
	const bySlug = new Map(schema.map((info) => [info.slug, info]));
	const problems = requirementsFor(collections, settings).flatMap((requirement) =>
		checkCollection(bySlug.get(requirement.collection) ?? null, requirement).map(describeProblem),
	);
	if (collections.length === 0) {
		problems.unshift(
			"No collection has an early_access_at date field, so nothing gets early access. Add the release fields (see the plugin's README).",
		);
	}
	return problems;
}

// ── Plugin ─────────────────────────────────────────────────────────────────

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("releases activation", async (_event, ctx: PluginContext) => {
				const settings = await loadSettings(ctx.settings);
				if (!ctx.schema) return;
				for (const problem of setupProblems(await ctx.schema.listCollections(), settings)) {
					ctx.log.warn(problem);
				}
				await rebuildSeriesCache(ctx, settings, new TimeBudget(3000));
				await ctx.cron?.schedule(BUFFER_TASK, { schedule: "0 * * * *" });
			}),
		},

		cron: {
			timeout: 15_000,
			errorPolicy: "continue",
			handler: guardAfterHook("buffer check", async (event: CronEvent, ctx: PluginContext) => {
				if (event.name === BUFFER_TASK) await checkBuffers(ctx);
			}),
		},

		"content:afterSchedule": {
			errorPolicy: "continue",
			handler: guardAfterHook("early-access window", (event: StateEvent, ctx: PluginContext) =>
				onStateChange(event, ctx, true),
			),
		},
		"content:afterUnschedule": {
			errorPolicy: "continue",
			handler: guardAfterHook("early-access window", (event: StateEvent, ctx: PluginContext) =>
				onStateChange(event, ctx, false),
			),
		},
		"content:afterSave": {
			errorPolicy: "continue",
			handler: guardAfterHook(
				"early-access window",
				(event: ContentHookEvent, ctx: PluginContext) => onStateChange(event, ctx, false),
			),
		},
		"content:afterRestore": {
			errorPolicy: "continue",
			handler: guardAfterHook("early-access window", (event: StateEvent, ctx: PluginContext) =>
				onStateChange(event, ctx, false),
			),
		},
		"content:afterPublish": {
			errorPolicy: "continue",
			handler: guardAfterHook("release", async (event: StateEvent, ctx: PluginContext) => {
				const settings = await loadSettings(ctx.settings);
				if (event.collection === settings.seriesCollection) {
					await cacheSeries(event, ctx, true);
					return;
				}
				// Released: it is public now, so its window closes.
				await closeWindow(event.collection, readItem(event.content).id, ctx);
			}),
		},
		"content:afterUnpublish": {
			errorPolicy: "continue",
			handler: guardAfterHook("release", async (event: StateEvent, ctx: PluginContext) => {
				const settings = await loadSettings(ctx.settings);
				if (event.collection === settings.seriesCollection) {
					await cacheSeries(event, ctx, false);
					return;
				}
				await onStateChange(event, ctx, false);
			}),
		},
		"content:afterDelete": {
			errorPolicy: "continue",
			handler: guardAfterHook(
				"early-access window",
				(event: ContentDeleteEvent, ctx: PluginContext) =>
					// Trash can be undone, so remember our early_access_at until it's gone for good.
					event.permanent
						? dropWindow(event.collection, event.id, ctx)
						: closeWindow(event.collection, event.id, ctx),
			),
		},
	},

	routes: {
		/**
		 * Hub-only (the site calls it in-process; readers can't): the entry behind
		 * an early-access or members-only page, by `{ collection, slug }` or
		 * `{ collection, id }`. See `GatedEntryResult`. Once open, the answer
		 * holds the title and content whatever the reader's tier: show it only
		 * after the site's access check (`getEarlyEntry()` does).
		 */
		"gated/entry": {
			permission: "plugins:manage",
			handler: (routeCtx, ctx) => gatedEntry(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/**
		 * Hub-only: entries readers with access can open now, with titles and
		 * slugs but no content. Show an entry only after the site's access check
		 * (`listEarlyAccess()` does).
		 */
		"gated/list": {
			permission: "plugins:manage",
			handler: (routeCtx, ctx) => gatedList(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/**
		 * Hub-only: early-access entries that opened in `(since, until]`, oldest
		 * first, with titles but no content: `{ since, until?, cursor?, limit? }`
		 * → `{ ok, items, cursor, since, until }`. For site code that emails
		 * supporters of each entry's tier (see `OpenedResult`); never hand the
		 * items to a page.
		 */
		"gated/opened": {
			permission: "plugins:manage",
			handler: (routeCtx, ctx) =>
				openedEntries(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/** Admin: setup problems and what is in early access or members-only. */
		overview: {
			permission: "plugins:manage",
			handler: async (_routeCtx, ctx) => {
				const settings = await loadSettings(ctx.settings);
				const schema = (await ctx.schema?.listCollections()) ?? [];
				const store = windowsStore(ctx);
				const [early, members] = await Promise.all([
					store.count({ kind: "early" }),
					store.count({ kind: "members" }),
				]);
				const upcoming = await store.query({
					where: { kind: "early" },
					orderBy: { earlyAccessAt: "asc" },
					limit: 20,
				});
				const reports = await buffers(ctx, settings);
				return {
					settings,
					collections: selectCollections(schema, settings),
					problems: [
						...setupProblems(schema, settings),
						...reports
							.filter((report) => report.unreadable)
							.map(
								(report) =>
									`Series "${report.series}": couldn't read the release schedule "${report.unreadable}". Use days and a time, such as "Mon, Thu 09:00".`,
							),
					],
					counts: { early, members },
					early: upcoming.items.map((item) => summarize(item.data)),
					buffers: reports,
				};
			},
		},

		/**
		 * Public: the next release, posting schedule and hiatus, for banners and
		 * countdowns. GET ?series=<slug> (or no series for the whole site).
		 */
		status: {
			public: true,
			methods: ["GET"],
			cacheControl: "public, max-age=60",
			handler: (routeCtx, ctx) =>
				releaseStatus(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/**
		 * Admin: holds the series' next free release times. POST
		 * { collection, series, count?, after?, minutes? } → { slots, token, expiresAt }.
		 */
		"slots/reserve": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => reserveSlots(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/** Admin: lets go of a reservation's unused slots. POST { token }. */
		"slots/release": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => releaseSlots(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},

		/** Admin: re-reads scheduled entries and the series settings. Repeat with `next`. */
		rebuild: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => rebuild(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx),
		},
	},
};

export default plugin;
