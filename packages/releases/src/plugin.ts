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
import {
	BUFFER_COUNT_LIMIT,
	type BufferReport,
	bufferCandidates,
	bufferDigest,
	bufferReports,
} from "./buffers.js";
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
	UNPUBLISHED_SERIES,
} from "./fields.js";
import { type Meter, metered, UNMETERED } from "./meter.js";
import { describeSchedule, nextSlots, parseSchedule, toMinute } from "./schedule.js";
import {
	type ManagedCollection,
	managedCollection,
	managedCollections,
	scheduledPage,
} from "./scheduled.js";
import {
	isPublishedSeries,
	readItem,
	readSeriesCache,
	SERIES_CACHE_KEY,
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
 * Bridge calls each entry costs `rebuild`: its draft revision, its window and
 * its early_access_at. A page of entries costs two more (the entries and
 * their stored windows).
 */
const REBUILD_ENTRY_CALLS = 3;
/** Most entries one `rebuild` call reads. */
const REBUILD_PAGE = 20;
const SLUG = /^[a-z][a-z0-9_]*$/;
const MAX_LIST = 100;
/** The hourly task that checks release buffers. */
const BUFFER_TASK = "buffer-check";
/** The buffer check's state: which series were alerted today, and where the next check starts. */
const BUFFER_STATE_KEY = "state:buffer-check";
/**
 * Most slots one call reserves. Each costs a bridge call or two (sandboxed
 * plugins get 30 per invocation); reserve more by calling again.
 */
const MAX_RESERVE = 12;
/** Pages of scheduled entries or holds `slots/reserve` reads at most. */
const RESERVE_PAGES = 5;
/** Scheduled entries `status` reads per page, looking for the next release. */
const STATUS_PAGE = 25;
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
 * overwrites it. Returns the cache as stored (a partial read is merged into
 * the stored one). At most five bridge calls with up to 300 series.
 */
async function rebuildSeriesCache(
	ctx: PluginContext,
	settings: ReleasesSettings,
	budget: TimeBudget,
	options: { remember?: string | null; meter?: Meter | undefined } = {},
): Promise<{ cache: SeriesCache; complete: boolean }> {
	const meter = options.meter ?? UNMETERED;
	if (!ctx.content) return { cache: {}, complete: false };
	// Before the site has a series collection (a fresh install), there's nothing to read.
	if (ctx.schema && !(await ctx.schema.getCollection(settings.seriesCollection))) {
		return { cache: {}, complete: false };
	}
	let cache: SeriesCache = {};
	let complete = false;
	let cursor: string | undefined;
	// One call per page, keeping one for the write.
	for (let page = 0; page < SERIES_PAGES && !budget.exhausted(1000) && meter.has(2); page++) {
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
	const remember = options.remember;
	if (remember && !(remember in cache)) cache[remember] = { ...UNPUBLISHED_SERIES };
	try {
		if (complete) {
			// A complete read replaces the cache.
			await ctx.kv.set(SERIES_CACHE_KEY, cache);
		} else {
			// A partial one merges without dropping the rest.
			const read = cache;
			await updateSeriesCache(
				ctx.kv,
				(current) => {
					cache = { ...current, ...read };
					return cache;
				},
				2,
			);
		}
	} catch {
		// The read is still good for this call; the next lookup writes it again.
	}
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
		cache = (await rebuildSeriesCache(ctx, settings, new TimeBudget(3000), { remember: slug }))
			.cache;
	}
	return seriesReleaseFrom(cache, slug);
}

async function cacheSeries(event: StateEvent, ctx: PluginContext, published: boolean) {
	const { slug, data } = readItem(event.content);
	if (!slug) return;
	await updateSeriesCache(ctx.kv, (cache) => {
		if (published) return { ...cache, [slug]: readSeriesRelease(data) };
		// Unpublished: keep a placeholder so lookups don't rebuild the cache.
		return { ...cache, [slug]: { ...UNPUBLISHED_SERIES } };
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

/**
 * Stores, replaces or deletes the entry's window. `recompute` re-derives
 * early_access_at. `known` passes in the stored window and the series'
 * settings when the caller already has them (`rebuild` reads them in bulk).
 */
async function refreshWindow(
	ctx: PluginContext,
	settings: ReleasesSettings,
	entry: EntryState,
	recompute: boolean,
	known: { previous?: Window | null; release?: SeriesRelease } = {},
): Promise<Window | null> {
	const store = windowsStore(ctx);
	const key = windowKey(entry.collection, entry.id);
	const previous = known.previous !== undefined ? known.previous : await store.get(key);
	const gated = entry.status === "scheduled" || entry.status === "draft";
	const release = !gated
		? NO_SERIES_RELEASE
		: (known.release ?? (await seriesRelease(ctx, settings, entry.series)));
	const decision = decideWindow(entry, release, previous, {
		defaultTier: settings.defaultTier,
		now: new Date(),
		recompute,
	});
	// The window first: if the entry write below never lands (a call cut
	// short), the window still says the entry's value is ours (`replaced`), so
	// the next run recomputes it instead of keeping it as an editor's.
	if (decision.window) await store.put(key, decision.window);
	else if (previous) await store.deleteMany([key]);
	if (decision.write !== undefined && ctx.content?.update) {
		// The flat input form: `{ data: {...} }` throws. On an unpublished entry
		// the value lands in its draft revision, which core publishes on schedule.
		await ctx.content.update(entry.collection, entry.id, { [EARLY_ACCESS_AT]: decision.write });
	}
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
async function closeWindow(
	collection: string,
	id: string | null,
	ctx: PluginContext,
	stored?: Window,
) {
	if (!id) return;
	const store = windowsStore(ctx);
	const key = windowKey(collection, id);
	const previous = stored ?? (await store.get(key));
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
	/** When readers with access could first open it (see `Window.openAt`). */
	openAt: string | null;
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
		openAt: entry.openAt,
	};
}

/**
 * When readers could first open the window, as best known: windows stored
 * before open times existed fall back to when they opened or were stored.
 */
function openedAt(window: Window): string | null {
	if (window.openAt) return window.openAt;
	if (window.kind === "members") return window.updatedAt;
	return window.kind === "early" ? window.earlyAccessAt : null;
}

function summarize(window: Window): GatedEntry {
	return {
		...summaryOf({ ...window, openAt: openedAt(window) }),
		slug: window.slug,
		title: window.title,
	};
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
		await closeWindow(collection, window.id, ctx, window);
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
 * Entries readers with access can open now, newest first (by when they
 * opened): titles and slugs, no content. For site code (a supporters' page or
 * feed) that checks each entry's tier before showing it; `listEarlyAccess()`
 * does. Filters by collection and series in the query, so the newest are
 * never crowded out by older entries elsewhere.
 */
async function gatedList(input: Record<string, unknown>, ctx: PluginContext) {
	const collection = text(input.collection, 64);
	const series = text(input.series);
	const limit = Math.min(
		Math.max(Number.isInteger(input.limit) ? Number(input.limit) : 20, 1),
		MAX_LIST,
	);
	const scope = { ...(collection ? { collection } : {}), ...(series ? { series } : {}) };
	const store = windowsStore(ctx);
	const now = new Date().toISOString();
	const [early, members] = await Promise.all([
		store.query({
			where: { kind: "early", openAt: { lte: now }, ...scope },
			orderBy: { openAt: "desc" },
			limit,
		}),
		input.membersOnly === false
			? Promise.resolve({ items: [] as Array<{ id: string; data: Window }> })
			: store.query({ where: { kind: "members", ...scope }, orderBy: { openAt: "desc" }, limit }),
	]);
	const items = [...early.items, ...members.items]
		.map((item) => summarize(item.data))
		.sort((a, b) => (b.openAt ?? "").localeCompare(a.openAt ?? ""))
		.slice(0, limit);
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
 * installed) and stores their windows, as many per call as its bridge calls
 * allow (about six). Call again with the returned `next` until it is null.
 * Each call re-reads the published series first, so a changed
 * `early_access_days` applies. Members-only drafts are picked up the next
 * time they are saved.
 *
 * A call cut short anywhere is safe to repeat: each window is stored before
 * the entry's early_access_at is written (see `refreshWindow`).
 */
async function rebuild(input: Record<string, unknown>, ctx: PluginContext, meter: Meter) {
	const settings = await loadSettings(ctx.settings);
	if (!ctx.content || !ctx.schema)
		return { done: 0, next: null, problems: ["Content access is unavailable."] };
	const budget = new TimeBudget(8000);
	const collections = selectCollections(await ctx.schema.listCollections(), settings);
	const start = isRecord(input.next) ? input.next : {};
	let index = Math.max(collections.indexOf(String(start.collection ?? collections[0])), 0);
	let cursor = typeof start.cursor === "string" ? start.cursor : undefined;
	const { cache } = await rebuildSeriesCache(ctx, settings, budget, { meter });
	const store = windowsStore(ctx);

	let done = 0;
	while (index < collections.length && !budget.exhausted(2000)) {
		// The page and its windows cost two calls; each entry up to three more.
		const affordable = Math.min(REBUILD_PAGE, Math.floor((meter.left() - 2) / REBUILD_ENTRY_CALLS));
		if (affordable < 1) break;
		const collection = collections[index] as string;
		const page = await ctx.content.list(collection, {
			limit: affordable,
			where: { status: "scheduled" },
			...(cursor === undefined ? {} : { cursor }),
		});
		const keys = page.items.map((item) => windowKey(collection, item.id));
		const stored = keys.length > 0 ? await store.getMany(keys) : new Map<string, Window>();
		for (const item of page.items) {
			const entry = await loadEntry(
				ctx,
				collection,
				item as unknown as Record<string, unknown>,
				settings,
			);
			if (entry) {
				await refreshWindow(ctx, settings, entry, true, {
					previous: stored.get(windowKey(collection, entry.id)) ?? null,
					release: seriesReleaseFrom(cache, entry.series),
				});
			}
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

/**
 * The series cache. `fresh` re-reads the published series (seeds and imports
 * fire no hooks); otherwise a miss for `wanted` triggers a re-read at most once
 * a minute, so lookups of unknown slugs (the public status route) stay cheap.
 */
async function seriesCache(
	ctx: PluginContext,
	settings: ReleasesSettings,
	options: { fresh?: boolean; wanted?: string | null; meter?: Meter | undefined } = {},
): Promise<SeriesCache> {
	const rebuild = async () =>
		(await rebuildSeriesCache(ctx, settings, new TimeBudget(3000), { meter: options.meter })).cache;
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
	| {
			ok: true;
			token: string;
			expiresAt: string;
			slots: string[];
			schedule: string;
			/**
			 * False when fewer slots than asked for came back: the call ran out of
			 * bridge calls, or couldn't read every scheduled entry up to them. Call
			 * again with `after` set past the last slot for more.
			 */
			complete: boolean;
	  }
	| {
			ok: false;
			error: "invalid-input" | "not-managed" | "no-schedule" | "invalid-schedule" | "hiatus";
	  };

/**
 * Holds the series' next free release times for a while, so a bulk upload can
 * schedule into them without another upload taking the same times. A slot is
 * free when no scheduled entry of the series and no live reservation uses it.
 * Scheduling an entry at a slot's time ends that slot's reservation.
 *
 * The series' scheduled entries and holds are read soonest first, and a slot
 * is only offered once everything up to its time has been read. Every hold
 * written comes back with the token, even when the call stops early.
 */
async function reserveSlots(
	input: Record<string, unknown>,
	ctx: PluginContext,
	meter: Meter,
): Promise<ReserveResult> {
	const collection = text(input.collection, 64);
	const series = text(input.series);
	if (!collection || !SLUG.test(collection) || !series)
		return { ok: false, error: "invalid-input" };
	const settings = await loadSettings(ctx.settings);
	const info = ctx.schema ? await ctx.schema.getCollection(collection) : null;
	const managed = managedCollection(collection, info, settings);
	if (!managed) return { ok: false, error: "not-managed" };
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
	const nowIso = new Date(now).toISOString();
	const afterIso = new Date(after).toISOString();
	const taken = new Set<number>();
	const wanted = () => nextSlots(schedule, after, count, taken);
	/** Every page read so far covers the slots wanted (or nothing is left to read). */
	const covered = (until: number) => {
		const slots = wanted();
		return slots.length === count && (slots.at(-1) as number) <= until;
	};
	// Keep a call per slot for the writes, and one for the holds.
	const canRead = () => meter.has(1 + 1 + count);

	// The series' scheduled entries, soonest first. Entries up to `entriesUntil` are all known.
	let entriesUntil = Number.NEGATIVE_INFINITY;
	let cursor: string | null = null;
	for (let page = 0; page < RESERVE_PAGES && canRead(); page++) {
		const read = await scheduledPage(ctx, settings, managed, {
			series,
			order: "asc",
			limit: 100,
			cursor,
		});
		for (const entry of read.entries) {
			if (read.bySeries || entry.series === series) taken.add(toMinute(entry.at));
		}
		cursor = read.cursor;
		if (!cursor) {
			entriesUntil = Number.POSITIVE_INFINITY;
			break;
		}
		entriesUntil = read.entries.at(-1)?.at ?? entriesUntil;
		if (covered(entriesUntil)) break;
	}

	// The series' holds from `after` on, live or expired, soonest first.
	const store = slotsStore(ctx);
	const holds = new Map<number, Slot>();
	let holdsUntil = Number.NEGATIVE_INFINITY;
	let holdCursor: string | undefined;
	for (let page = 0; page < RESERVE_PAGES && meter.has(1 + count); page++) {
		const read = await store.query({
			where: { collection, series, at: { gt: afterIso } },
			orderBy: { at: "asc" },
			limit: MAX_LIST,
			...(holdCursor ? { cursor: holdCursor } : {}),
		});
		for (const { data } of read.items) {
			const minute = toMinute(Date.parse(data.at));
			holds.set(minute, data);
			if (data.expiresAt > nowIso) taken.add(minute);
		}
		if (!read.hasMore || !read.cursor) {
			holdsUntil = Number.POSITIVE_INFINITY;
			break;
		}
		holdCursor = read.cursor;
		holdsUntil = Date.parse(read.items.at(-1)?.data.at ?? "") || holdsUntil;
		if (covered(holdsUntil)) break;
	}

	const token = crypto.randomUUID();
	const expiresAt = new Date(now + minutes * 60_000).toISOString();
	const reserved: string[] = [];
	try {
		for (const instant of nextSlots(schedule, after, count + 8, taken)) {
			if (reserved.length >= count) break;
			// A scheduled entry might use a time past what was read: offer no more.
			if (instant > entriesUntil) break;
			const key = slotKey(collection, series, instant);
			const hold = holds.get(toMinute(instant));
			const holdsKnown = instant <= holdsUntil;
			// An unknown time may hold an expired hold: a failed create, then a takeover.
			if (!meter.has(hold || holdsKnown ? 1 : 2)) break;
			const at = new Date(instant).toISOString();
			const slot: Slot = { collection, series, at, token, reservedAt: nowIso, expiresAt };
			const takeOver = async () =>
				(await store.updateIf(key, { where: { expiresAt: { lt: nowIso } }, set: slot })).applied;
			let won: boolean;
			if (hold) {
				// Someone else's slot that expired: take it over.
				won = await takeOver();
			} else {
				won = (await store.compareAndSet(key, null, slot)).applied;
				if (!won && !holdsKnown) won = await takeOver();
			}
			if (won) reserved.push(at);
		}
	} catch (error) {
		// Holds already written stay with the token; without any, there's nothing to hand back.
		if (reserved.length === 0) throw error;
	}
	return {
		ok: true,
		token,
		expiresAt,
		slots: reserved,
		schedule: describeSchedule(schedule),
		complete: reserved.length >= count,
	};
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
	/** True when not every scheduled entry could be read, so `nextRelease` may be missing. */
	incomplete?: boolean;
}

/**
 * What a site shows in a banner or countdown: the next release, the posting
 * schedule and any hiatus. Times only, never what is scheduled. Cached for a
 * minute per series in KV; unknown and unpublished series aren't looked up or
 * cached, and the site-wide answer counts only entries of published series
 * (or of none).
 */
async function releaseStatus(
	input: Record<string, unknown>,
	ctx: PluginContext,
	meter: Meter,
): Promise<ReleaseStatus> {
	const series = text(input.series);
	const settings = await loadSettings(ctx.settings);
	const cache = await seriesCache(ctx, settings, { wanted: series, meter });
	if (series && !isPublishedSeries(cache, series)) return { series, found: false };

	const key = `state:status:${series ?? "*"}`;
	const now = Date.now();
	const cached = await ctx.kv.get<{ at: number; value: ReleaseStatus }>(key);
	if (cached && now - cached.at >= 0 && now - cached.at < STATUS_TTL_MS) return cached.value;

	const collections = managedCollections((await ctx.schema?.listCollections()) ?? [], settings);
	let next: number | null = null;
	let complete = true;
	for (const collection of collections) {
		let cursor: string | null = null;
		do {
			// One call for this page, one for the cache write.
			if (!meter.has(2)) {
				complete = false;
				break;
			}
			const read = await scheduledPage(ctx, settings, collection, {
				series,
				order: "asc",
				limit: STATUS_PAGE,
				cursor,
			});
			const found = read.entries.find(
				(entry) =>
					entry.at > now &&
					(series
						? read.bySeries || entry.series === series
						: !entry.series || isPublishedSeries(cache, entry.series)),
			);
			if (found) {
				if (next === null || found.at < next) next = found.at;
				break;
			}
			cursor = read.cursor;
		} while (cursor);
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
		...(complete ? {} : { incomplete: true }),
	};
	await ctx.kv.set(key, { at: now, value });
	return value;
}

/**
 * Counts the scheduled entries still to come of each series in `slugs`, in
 * that order, while `meter` allows (keeping `reserve` calls). One call per
 * series and collection when the series field is indexed; otherwise one read
 * of the collection's scheduled entries, soonest first, and a series it
 * couldn't finish stays uncounted unless it already reached the threshold.
 */
async function countQueues(
	ctx: PluginContext,
	settings: ReleasesSettings,
	collections: readonly ManagedCollection[],
	slugs: readonly string[],
	meter: Meter,
	reserve: number,
): Promise<{ counts: Map<string, number>; uncounted: Set<string>; checked: number }> {
	const now = Date.now();
	const counts = new Map<string, number>();
	const uncounted = new Set(slugs);
	const wanted = new Set(slugs);
	const indexed = collections.filter((collection) => collection.seriesIndexed);
	const scanned = new Map<string, number>();
	let scanComplete = true;
	for (const collection of collections.filter((item) => !item.seriesIndexed)) {
		let cursor: string | null = null;
		do {
			if (!meter.has(1 + reserve)) {
				scanComplete = false;
				break;
			}
			const read = await scheduledPage(ctx, settings, collection, {
				order: "asc",
				limit: 100,
				cursor,
			});
			for (const entry of read.entries) {
				if (entry.series && wanted.has(entry.series) && entry.at > now)
					scanned.set(entry.series, (scanned.get(entry.series) ?? 0) + 1);
			}
			cursor = read.cursor;
		} while (cursor);
	}
	let checked = 0;
	for (const slug of slugs) {
		if (!meter.has(indexed.length + reserve)) break;
		checked += 1;
		let count = scanned.get(slug) ?? 0;
		for (const collection of indexed) {
			// The latest first: the ones still to come lead, and the count stops at the limit.
			const read = await scheduledPage(ctx, settings, collection, {
				series: slug,
				order: "desc",
				limit: BUFFER_COUNT_LIMIT,
			});
			count += read.entries.filter((entry) => entry.at > now).length;
		}
		// An unfinished read only settles a series that already has enough.
		if (!scanComplete && count < settings.bufferThreshold) continue;
		counts.set(slug, count);
		uncounted.delete(slug);
	}
	return { counts, uncounted, checked };
}

/** The buffer report for the overview: as many series as one call can count. */
async function buffers(
	ctx: PluginContext,
	settings: ReleasesSettings,
	collections: readonly ManagedCollection[],
	meter: Meter,
): Promise<BufferReport[]> {
	const cache = await seriesCache(ctx, settings, { fresh: true, meter });
	const now = new Date();
	const slugs = bufferCandidates(cache, { timeZone: settings.timeZone, now });
	const { counts, uncounted } = await countQueues(ctx, settings, collections, slugs, meter, 0);
	return bufferReports(cache, counts, {
		timeZone: settings.timeZone,
		threshold: settings.bufferThreshold,
		now,
		uncounted,
	});
}

interface BufferState {
	/** Series alerted, by the day (YYYY-MM-DD) they were last alerted; only today's are kept. */
	alerted: Record<string, string>;
	/** Where the next check starts in the series list, when one call can't count them all. */
	next: number;
}

function readBufferState(value: unknown): BufferState {
	const state = isRecord(value) ? value : {};
	const alerted: Record<string, string> = {};
	if (isRecord(state.alerted)) {
		for (const [series, day] of Object.entries(state.alerted)) {
			if (typeof day === "string") alerted[series] = day;
		}
	}
	const next = Number.isInteger(state.next) && Number(state.next) >= 0 ? Number(state.next) : 0;
	return { alerted, next };
}

/**
 * The hourly task: drop expired slot holds, and alert about series running
 * low, at most daily per series. One email lists every series due (or one
 * log line without an alert address), and one KV document remembers who was
 * alerted. With more series than one run can count, runs take them in turn.
 */
async function checkBuffers(ctx: PluginContext, meter: Meter) {
	const settings = await loadSettings(ctx.settings);
	const nowIso = new Date().toISOString();
	const slots = slotsStore(ctx);
	const expired = await slots.query({ where: { expiresAt: { lt: nowIso } }, limit: MAX_LIST });
	if (expired.items.length > 0) await slots.deleteMany(expired.items.map((item) => item.id));
	if (settings.bufferThreshold === 0) return;

	const cache = await seriesCache(ctx, settings, { fresh: true, meter });
	const now = new Date();
	const slugs = bufferCandidates(cache, { timeZone: settings.timeZone, now });
	if (slugs.length === 0) return;
	const collections = managedCollections((await ctx.schema?.listCollections()) ?? [], settings);
	const state = readBufferState(await ctx.kv.get(BUFFER_STATE_KEY));
	const start = state.next % slugs.length;
	const order = [...slugs.slice(start), ...slugs.slice(0, start)];
	// Keep calls for the alert and the state write.
	const { counts, uncounted, checked } = await countQueues(
		ctx,
		settings,
		collections,
		order,
		meter,
		2,
	);
	const today = nowIso.slice(0, 10);
	const due = bufferReports(cache, counts, {
		timeZone: settings.timeZone,
		threshold: settings.bufferThreshold,
		now,
		uncounted,
	}).filter((report) => report.low && state.alerted[report.series] !== today);

	if (due.length > 0) {
		if (settings.alertEmail && ctx.email) {
			await ctx.email.send({ to: settings.alertEmail, ...bufferDigest(due, ctx.site.name) });
		} else {
			ctx.log.warn(
				`Running low: ${due
					.map((report) => `${report.title ?? report.series} (${report.scheduled} scheduled)`)
					.join(", ")}`,
			);
		}
	}
	const alerted: Record<string, string> = {};
	for (const [series, day] of Object.entries(state.alerted)) {
		if (day === today) alerted[series] = day;
	}
	for (const report of due) alerted[report.series] = today;
	await ctx.kv.set(BUFFER_STATE_KEY, {
		alerted,
		next: (start + Math.max(checked, 1)) % slugs.length,
	} satisfies BufferState);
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

/** Every handler counts its bridge calls against a fresh budget (`meter.ts`). */
const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("releases activation", async (_event, raw: PluginContext) => {
				const { ctx, meter } = metered(raw);
				const settings = await loadSettings(ctx.settings);
				if (!ctx.schema) return;
				const problems = setupProblems(await ctx.schema.listCollections(), settings);
				// One log call, however many problems.
				if (problems.length > 0) ctx.log.warn(problems.join("\n"));
				await rebuildSeriesCache(ctx, settings, new TimeBudget(3000), { meter });
				await ctx.cron?.schedule(BUFFER_TASK, { schedule: "0 * * * *" });
			}),
		},

		cron: {
			timeout: 15_000,
			errorPolicy: "continue",
			handler: guardAfterHook("buffer check", async (event: CronEvent, raw: PluginContext) => {
				if (event.name !== BUFFER_TASK) return;
				const { ctx, meter } = metered(raw);
				await checkBuffers(ctx, meter);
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
		 * Hub-only: entries readers with access can open now, newest first, with
		 * titles and slugs but no content. Show an entry only after the site's
		 * access check (`listEarlyAccess()` does).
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
			handler: async (_routeCtx, raw) => {
				const { ctx, meter } = metered(raw);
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
				const reports = await buffers(ctx, settings, managedCollections(schema, settings), meter);
				const uncounted = reports.filter((report) => !report.counted).length;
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
						...(uncounted > 0
							? [
									`${uncounted} series weren't counted in this overview (too many for one call); the hourly check counts them in turn.`,
								]
							: []),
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
			handler: (routeCtx, raw) => {
				const { ctx, meter } = metered(raw);
				return releaseStatus(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx, meter);
			},
		},

		/**
		 * Admin: holds the series' next free release times. POST
		 * { collection, series, count?, after?, minutes? } → { slots, token, expiresAt, complete }.
		 */
		"slots/reserve": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, raw) => {
				const { ctx, meter } = metered(raw);
				return reserveSlots(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx, meter);
			},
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
			handler: (routeCtx, raw) => {
				const { ctx, meter } = metered(raw);
				return rebuild(isRecord(routeCtx.input) ? routeCtx.input : {}, ctx, meter);
			},
		},
	},
};

export default plugin;
