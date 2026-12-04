import { type TypedStore, typedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import { countOne, heal, type KindCounts, release, reserveAll } from "./caps.js";
import {
	type BookmarkDoc,
	bookmarkKey,
	bookmarkView,
	type FollowDoc,
	followKey,
	followView,
	isRecord,
	KINDS,
	type Kind,
	MERGE_BATCH,
	mergeSize,
	type ProgressDoc,
	parseCollection,
	parseCursor,
	parseEntryId,
	parseLimit,
	parseMergeInput,
	parsePosition,
	parseSeries,
	progressKey,
	progressView,
	type ReaderDoc,
	type Skipped,
} from "./model.js";
import { type BookmarksSettings, collectionAllowed, loadSettings } from "./settings.js";

/** Items per list page. */
const LIST_DEFAULT = 20;
const LIST_MAX = 50;
/** Entries one `state` call can ask about. */
const STATE_MAX_IDS = 50;
/** Bridge calls an account purge may spend before asking to be called again (sandboxes allow 30). */
const PURGE_CALL_BUDGET = 24;
/** Pages an export reads per kind (100 each; above every cap ceiling). */
const EXPORT_MAX_PAGES = 10;

function stores(ctx: PluginContext) {
	return {
		bookmarks: typedStore<BookmarkDoc>(ctx.storage.bookmarks),
		progress: typedStore<ProgressDoc>(ctx.storage.progress),
		follows: typedStore<FollowDoc>(ctx.storage.follows),
		readers: typedStore<ReaderDoc>(ctx.storage.readers),
	};
}

type Stores = ReturnType<typeof stores>;
type RouteUser = { id: string } | undefined;
type Failure = { ok: false; error: string } & Record<string, unknown>;

function fail(error: string, extra: Record<string, unknown> = {}): Failure {
	return { ok: false, error, ...extra };
}

function capsOf(settings: BookmarksSettings): KindCounts {
	return {
		bookmarks: settings.maxBookmarks,
		progress: settings.maxProgress,
		follows: settings.maxFollows,
	};
}

/** The `series` input: absent means none; present must be valid. `undefined` = invalid. */
function seriesInput(value: unknown): string | null | undefined {
	if (value === undefined || value === null || value === "") return null;
	return parseSeries(value) ?? undefined;
}

// ---------------------------------------------------------------------------
// What readers may store about

interface PublishedEntry {
	series: string | null;
}

/**
 * The entry when it exists and is published. Drafts, scheduled and trashed
 * entries, unknown IDs and collections all answer null, so the routes give the
 * same `not-found` for each and can't be used to probe unpublished content.
 */
async function publishedEntry(
	ctx: PluginContext,
	settings: BookmarksSettings,
	collection: string,
	id: string,
): Promise<PublishedEntry | null> {
	if (!collectionAllowed(settings, collection) || !ctx.content) return null;
	try {
		const item = await ctx.content.get(collection, id);
		if (!item || item.id !== id || item.status !== "published") return null;
		return { series: parseSeries(item.data[settings.seriesField]) };
	} catch {
		// No such collection.
		return null;
	}
}

/** Whether the collection (or one series in it) has a published entry to follow. */
async function followable(
	ctx: PluginContext,
	settings: BookmarksSettings,
	collection: string,
	series: string | null,
): Promise<boolean> {
	if (!collectionAllowed(settings, collection) || !ctx.content) return false;
	try {
		const page = await ctx.content.list(collection, {
			where: {
				status: "published",
				...(series !== null ? { fieldFilters: { [settings.seriesField]: series } } : {}),
			},
			limit: 1,
		});
		return page.items.length > 0;
	} catch {
		// No such collection, or its series field isn't indexed.
		return false;
	}
}

// ---------------------------------------------------------------------------
// Counted writes

/** Stores `doc` once under `key` and counts it against the reader's cap. */
async function addCounted<T extends { userId: string }>(
	store: TypedStore<T>,
	readers: TypedStore<ReaderDoc>,
	kind: Kind,
	cap: number,
	key: string,
	doc: T,
	now: string,
): Promise<"created" | "exists" | "limit"> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const created = await store.compareAndSet(key, null, doc);
		if (!created.applied) return "exists";
		if (await countOne(readers, doc.userId, kind, cap, now)) return "created";
		await store.deleteMany([key]);
		if (attempt > 0) break;
		// At the cap: make sure the count is right before saying no.
		if ((await heal(readers, store, doc.userId, kind, now)) >= cap) break;
	}
	return "limit";
}

async function removeCounted<T>(
	store: TypedStore<T>,
	readers: TypedStore<ReaderDoc>,
	userId: string,
	kind: Kind,
	key: string,
	now: string,
): Promise<boolean> {
	const deleted = await store.deleteMany([key]);
	if (deleted > 0) await release(readers, userId, kind, deleted, now);
	return deleted > 0;
}

/** Writes reading progress: updates the stored document, or creates and counts it. */
async function upsertProgress(
	s: Stores,
	cap: number,
	key: string,
	doc: ProgressDoc,
): Promise<"updated" | "created" | "limit"> {
	const { userId: _user, collection: _collection, ...changes } = doc;
	for (let attempt = 0; attempt < 2; attempt++) {
		const updated = await s.progress.updateIf(key, { where: {}, set: changes });
		if (updated.applied) return "updated";
		const added = await addCounted(s.progress, s.readers, "progress", cap, key, doc, doc.updatedAt);
		if (added !== "exists") return added;
		// Created by a parallel request: update it on the next round.
	}
	return "updated";
}

// ---------------------------------------------------------------------------
// Bookmarks

async function addBookmark(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const collection = parseCollection(input.collection);
	const id = parseEntryId(input.id);
	if (!collection || !id) return fail("invalid");
	const settings = await loadSettings(ctx.settings);
	const entry = await publishedEntry(ctx, settings, collection, id);
	if (!entry) return fail("not-found");
	const now = new Date().toISOString();
	const s = stores(ctx);
	const added = await addCounted(
		s.bookmarks,
		s.readers,
		"bookmarks",
		settings.maxBookmarks,
		bookmarkKey(user.id, collection, id),
		{ userId: user.id, collection, entryId: id, series: entry.series, createdAt: now },
		now,
	);
	if (added === "limit") return fail("limit", { limit: settings.maxBookmarks });
	return { ok: true, bookmarked: true, created: added === "created" };
}

async function removeBookmark(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const collection = parseCollection(input.collection);
	const id = parseEntryId(input.id);
	if (!collection || !id) return fail("invalid");
	const s = stores(ctx);
	const removed = await removeCounted(
		s.bookmarks,
		s.readers,
		user.id,
		"bookmarks",
		bookmarkKey(user.id, collection, id),
		new Date().toISOString(),
	);
	return { ok: true, bookmarked: false, removed };
}

/** A page of the reader's own documents, newest first. */
async function listPage<T>(
	store: TypedStore<T>,
	where: Record<string, string>,
	order: string,
	input: Record<string, unknown>,
): Promise<{ items: T[]; cursor: string | null } | Failure> {
	const cursor = parseCursor(input.cursor);
	try {
		const page = await store.query({
			where,
			orderBy: { [order]: "desc" },
			limit: parseLimit(input.limit, LIST_DEFAULT, LIST_MAX),
			...(cursor ? { cursor } : {}),
		});
		return {
			items: page.items.map((item) => item.data),
			cursor: page.hasMore ? (page.cursor ?? null) : null,
		};
	} catch (error) {
		if (cursor) return fail("invalid-cursor");
		throw error;
	}
}

async function listBookmarks(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const hasCollection =
		input.collection !== undefined && input.collection !== null && input.collection !== "";
	const collection = hasCollection ? parseCollection(input.collection) : null;
	if (hasCollection && !collection) return fail("invalid");
	const page = await listPage(
		stores(ctx).bookmarks,
		collection ? { userId: user.id, collection } : { userId: user.id },
		"createdAt",
		input,
	);
	if ("ok" in page) return page;
	return { ok: true, items: page.items.map(bookmarkView), cursor: page.cursor };
}

// ---------------------------------------------------------------------------
// Reading progress

async function setProgress(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const collection = parseCollection(input.collection);
	const id = parseEntryId(input.id);
	const position = parsePosition(input.position);
	if (!collection || !id || position === undefined) return fail("invalid");
	const settings = await loadSettings(ctx.settings);
	const entry = await publishedEntry(ctx, settings, collection, id);
	if (!entry) return fail("not-found");
	const doc: ProgressDoc = {
		userId: user.id,
		collection,
		series: entry.series,
		entryId: id,
		position,
		updatedAt: new Date().toISOString(),
	};
	const key = progressKey(user.id, collection, { series: entry.series, entryId: id });
	const written = await upsertProgress(stores(ctx), settings.maxProgress, key, doc);
	if (written === "limit") return fail("limit", { limit: settings.maxProgress });
	return { ok: true, progress: progressView(doc) };
}

/**
 * The progress key for `{ collection, series }`, or for `{ collection, id }`
 * (the entry's series when it has one, else the entry itself).
 */
async function progressTarget(
	input: Record<string, unknown>,
	userId: string,
	ctx: PluginContext,
	lookUp: boolean,
): Promise<{ key: string } | Failure | null> {
	const collection = parseCollection(input.collection);
	const series = seriesInput(input.series);
	const hasId = input.id !== undefined && input.id !== null;
	const id = hasId ? parseEntryId(input.id) : null;
	if (!collection || series === undefined || (hasId && !id) || (series === null && !id)) {
		return fail("invalid");
	}
	if (series !== null) return { key: progressKey(userId, collection, { series, entryId: "" }) };
	const entryId = id as string;
	if (!lookUp) return { key: progressKey(userId, collection, { series: null, entryId }) };
	const settings = await loadSettings(ctx.settings);
	const entry = await publishedEntry(ctx, settings, collection, entryId);
	if (!entry) return null;
	return { key: progressKey(userId, collection, { series: entry.series, entryId }) };
}

async function getProgress(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const target = await progressTarget(input, user.id, ctx, true);
	if (target && "ok" in target) return target;
	const doc = target ? await stores(ctx).progress.get(target.key) : null;
	return { ok: true, progress: doc ? progressView(doc) : null };
}

async function removeProgress(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const target = await progressTarget(input, user.id, ctx, false);
	if (!target || "ok" in target) return target ?? fail("invalid");
	const s = stores(ctx);
	const removed = await removeCounted(
		s.progress,
		s.readers,
		user.id,
		"progress",
		target.key,
		new Date().toISOString(),
	);
	return { ok: true, removed };
}

async function listProgress(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const page = await listPage(stores(ctx).progress, { userId: user.id }, "updatedAt", input);
	if ("ok" in page) return page;
	return { ok: true, items: page.items.map(progressView), cursor: page.cursor };
}

// ---------------------------------------------------------------------------
// Follows

function followInput(
	input: Record<string, unknown>,
): { collection: string; series: string | null } | null {
	const collection = parseCollection(input.collection);
	const series = seriesInput(input.series);
	if (!collection || series === undefined) return null;
	return { collection, series };
}

async function addFollow(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const target = followInput(input);
	if (!target) return fail("invalid");
	const settings = await loadSettings(ctx.settings);
	if (!(await followable(ctx, settings, target.collection, target.series))) {
		return fail("not-found");
	}
	const now = new Date().toISOString();
	const s = stores(ctx);
	const added = await addCounted(
		s.follows,
		s.readers,
		"follows",
		settings.maxFollows,
		followKey(user.id, target.collection, target.series),
		{ userId: user.id, ...target, createdAt: now },
		now,
	);
	if (added === "limit") return fail("limit", { limit: settings.maxFollows });
	return { ok: true, following: true, created: added === "created" };
}

async function removeFollow(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const target = followInput(input);
	if (!target) return fail("invalid");
	const s = stores(ctx);
	const removed = await removeCounted(
		s.follows,
		s.readers,
		user.id,
		"follows",
		followKey(user.id, target.collection, target.series),
		new Date().toISOString(),
	);
	return { ok: true, following: false, removed };
}

async function listFollows(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const page = await listPage(stores(ctx).follows, { userId: user.id }, "createdAt", input);
	if ("ok" in page) return page;
	return { ok: true, items: page.items.map(followView), cursor: page.cursor };
}

// ---------------------------------------------------------------------------
// One page's state

/**
 * For a page about `collection`: which of `id`/`ids` the reader bookmarked,
 * whether they follow the collection and `series`, and their progress in
 * `series` (or, without one, in entry `id`). Reads only the reader's own data.
 */
async function readState(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	const collection = parseCollection(input.collection);
	const series = seriesInput(input.series);
	const hasId = input.id !== undefined && input.id !== null;
	const id = hasId ? parseEntryId(input.id) : null;
	const rawIds = Array.isArray(input.ids) ? input.ids : [];
	const ids = rawIds.map(parseEntryId);
	if (
		!collection ||
		series === undefined ||
		(hasId && !id) ||
		ids.some((value) => value === null) ||
		ids.length > STATE_MAX_IDS
	) {
		return fail("invalid");
	}
	const wanted = [...new Set([...(id ? [id] : []), ...(ids as string[])])].slice(0, STATE_MAX_IDS);
	const s = stores(ctx);
	const followKeys = [followKey(user.id, collection, null)];
	if (series !== null) followKeys.push(followKey(user.id, collection, series));
	const progressAt =
		series !== null || id ? progressKey(user.id, collection, { series, entryId: id ?? "" }) : null;
	const [marked, followed, read] = await Promise.all([
		wanted.length > 0
			? s.bookmarks.getMany(wanted.map((entry) => bookmarkKey(user.id, collection, entry)))
			: new Map<string, BookmarkDoc>(),
		s.follows.getMany(followKeys),
		progressAt ? s.progress.get(progressAt) : null,
	]);
	return {
		ok: true,
		bookmarked: wanted.filter((entry) => marked.has(bookmarkKey(user.id, collection, entry))),
		followsCollection: followed.has(followKey(user.id, collection, null)),
		followsSeries: series !== null ? followed.has(followKey(user.id, collection, series)) : null,
		progress: read ? progressView(read) : null,
	};
}

// ---------------------------------------------------------------------------
// Guest merge

/**
 * Merges what a reader saved as a guest (in the browser) into their account.
 * Every item is checked like a normal write; repeats and items the account
 * already has change nothing, so sending the same items again is harmless.
 */
async function mergeGuest(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return fail("sign-in");
	if (mergeSize(input) > MERGE_BATCH) return fail("too-many", { max: MERGE_BATCH });
	const clock = new Date();
	const now = clock.toISOString();
	const parsed = parseMergeInput(input, clock);
	const skipped: Skipped[] = [...parsed.skipped];
	let unchanged = parsed.repeats;
	const merged: KindCounts = { bookmarks: 0, progress: 0, follows: 0 };
	if (parsed.bookmarks.length + parsed.progress.length + parsed.follows.length === 0) {
		return { ok: true, merged, unchanged, skipped };
	}
	const settings = await loadSettings(ctx.settings);
	const s = stores(ctx);
	const userId = user.id;

	// 1. Check every entry and follow target (one read per distinct target).
	const checks = new Map<string, Promise<PublishedEntry | null>>();
	const entryOf = (collection: string, id: string) => {
		const key = `${collection}:${id}`;
		let check = checks.get(key);
		if (!check) {
			check = publishedEntry(ctx, settings, collection, id);
			checks.set(key, check);
		}
		return check;
	};
	const [bookmarkEntries, progressEntries, followOk] = await Promise.all([
		Promise.all(parsed.bookmarks.map((item) => entryOf(item.collection, item.id))),
		Promise.all(parsed.progress.map((item) => entryOf(item.collection, item.id))),
		Promise.all(
			parsed.follows.map((item) => followable(ctx, settings, item.collection, item.series)),
		),
	]);

	// 2. Documents for the items that passed.
	const bookmarkDocs: Array<{ index: number; key: string; doc: BookmarkDoc }> = [];
	parsed.bookmarks.forEach((item, i) => {
		const entry = bookmarkEntries[i];
		if (!entry) {
			skipped.push({ kind: "bookmarks", index: item.index, reason: "not-found" });
			return;
		}
		bookmarkDocs.push({
			index: item.index,
			key: bookmarkKey(userId, item.collection, item.id),
			doc: {
				userId,
				collection: item.collection,
				entryId: item.id,
				series: entry.series,
				createdAt: item.at,
			},
		});
	});
	// Progress is ordered oldest first; a later item for the same series replaces an earlier one.
	const progressByKey = new Map<string, { index: number; key: string; doc: ProgressDoc }>();
	parsed.progress.forEach((item, i) => {
		const entry = progressEntries[i];
		if (!entry) {
			skipped.push({ kind: "progress", index: item.index, reason: "not-found" });
			return;
		}
		const key = progressKey(userId, item.collection, { series: entry.series, entryId: item.id });
		if (progressByKey.has(key)) unchanged++;
		progressByKey.set(key, {
			index: item.index,
			key,
			doc: {
				userId,
				collection: item.collection,
				series: entry.series,
				entryId: item.id,
				position: item.position,
				updatedAt: item.at,
			},
		});
	});
	const progressDocs = [...progressByKey.values()];
	const followDocs: Array<{ index: number; key: string; doc: FollowDoc }> = [];
	parsed.follows.forEach((item, i) => {
		if (!followOk[i]) {
			skipped.push({ kind: "follows", index: item.index, reason: "not-found" });
			return;
		}
		followDocs.push({
			index: item.index,
			key: followKey(userId, item.collection, item.series),
			doc: { userId, collection: item.collection, series: item.series, createdAt: item.at },
		});
	});

	// 3. What the account already has.
	const [haveBookmarks, haveProgress, haveFollows] = await Promise.all([
		bookmarkDocs.length > 0
			? s.bookmarks.getMany(bookmarkDocs.map((item) => item.key))
			: new Map<string, BookmarkDoc>(),
		progressDocs.length > 0
			? s.progress.getMany(progressDocs.map((item) => item.key))
			: new Map<string, ProgressDoc>(),
		followDocs.length > 0
			? s.follows.getMany(followDocs.map((item) => item.key))
			: new Map<string, FollowDoc>(),
	]);
	const newBookmarks = bookmarkDocs.filter((item) => !haveBookmarks.has(item.key));
	const newFollows = followDocs.filter((item) => !haveFollows.has(item.key));
	const newProgress = progressDocs.filter((item) => !haveProgress.has(item.key));
	const olderProgress = progressDocs.filter((item) => {
		const stored = haveProgress.get(item.key);
		return stored !== undefined && stored.updatedAt < item.doc.updatedAt;
	});
	unchanged +=
		bookmarkDocs.length -
		newBookmarks.length +
		(followDocs.length - newFollows.length) +
		(progressDocs.length - newProgress.length - olderProgress.length);

	// 4. Room under the caps for the new ones, taken in one guarded write.
	const { taken, busy } = await reserveAll(
		s.readers,
		userId,
		{
			bookmarks: newBookmarks.length,
			progress: newProgress.length,
			follows: newFollows.length,
		},
		capsOf(settings),
		now,
	);

	// 5. Write: new documents within the room taken, newer progress over older.
	async function insert<T>(
		kind: Kind,
		store: TypedStore<T>,
		items: Array<{ index: number; key: string; doc: T }>,
	) {
		const room = taken[kind];
		items.slice(room).forEach((item) => {
			skipped.push({ kind, index: item.index, reason: busy ? "busy" : "limit" });
		});
		const results = await Promise.all(
			items.slice(0, room).map((item) => store.compareAndSet(item.key, null, item.doc)),
		);
		const created = results.filter((result) => result.applied).length;
		merged[kind] += created;
		unchanged += results.length - created;
		await release(s.readers, userId, kind, room - created, now);
	}
	const updates = Promise.all(
		olderProgress.map(async (item) => {
			const { userId: _user, collection: _collection, ...changes } = item.doc;
			const updated = await s.progress.updateIf(item.key, {
				where: { updatedAt: { lt: item.doc.updatedAt } },
				set: changes,
			});
			if (updated.applied) merged.progress++;
			else unchanged++;
		}),
	);
	await Promise.all([
		insert("bookmarks", s.bookmarks, newBookmarks),
		insert("progress", s.progress, newProgress),
		insert("follows", s.follows, newFollows),
		updates,
	]);

	skipped.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.index - b.index);
	return { ok: true, merged, unchanged, skipped };
}

// ---------------------------------------------------------------------------
// Account export and purge (hub-only)

/** EmDash user IDs; anything printable and short is accepted. */
function userIdOf(input: Record<string, unknown>): string | null {
	const value = input.userId;
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (trimmed === "" || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
	return trimmed;
}

async function readAll<T>(store: TypedStore<T>, userId: string, order: string): Promise<T[]> {
	const all: T[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
		const result = await store.query({
			where: { userId },
			orderBy: { [order]: "asc" },
			limit: 100,
			...(cursor ? { cursor } : {}),
		});
		all.push(...result.items.map((item) => item.data));
		if (!result.hasMore || !result.cursor) break;
		cursor = result.cursor;
	}
	return all;
}

async function exportAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const userId = userIdOf(input);
	if (!userId) return fail("no-user");
	const s = stores(ctx);
	const [bookmarks, progress, follows] = await Promise.all([
		readAll(s.bookmarks, userId, "createdAt"),
		readAll(s.progress, userId, "updatedAt"),
		readAll(s.follows, userId, "createdAt"),
	]);
	return {
		ok: true,
		data: {
			bookmarks: bookmarks.map(bookmarkView),
			progress: progress.map(progressView),
			follows: follows.map(followView),
		},
	};
}

/**
 * Deletes everything stored for a reader. Idempotent: a second call deletes
 * nothing and still succeeds. A reader with more than one request can handle
 * gets `incomplete`; call again to finish.
 */
async function purgeAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const userId = userIdOf(input);
	if (!userId) return fail("no-user");
	const s = stores(ctx);
	const deleted: KindCounts = { bookmarks: 0, progress: 0, follows: 0 };
	let calls = 0;
	for (const kind of KINDS) {
		const store = s[kind] as TypedStore<{ userId: string }>;
		for (;;) {
			if (calls + 2 > PURGE_CALL_BUDGET) return fail("incomplete", { deleted });
			const page = await store.query({ where: { userId }, limit: 100 });
			calls++;
			if (page.items.length === 0) break;
			deleted[kind] += await store.deleteMany(page.items.map((item) => item.id));
			calls++;
			if (!page.hasMore) break;
		}
	}
	await s.readers.deleteMany([userId]);
	return { ok: true, deleted };
}

// ---------------------------------------------------------------------------
// Admin

async function overview(ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	const s = stores(ctx);
	const [bookmarks, progress, follows, readers] = await Promise.all([
		s.bookmarks.count(),
		s.progress.count(),
		s.follows.count(),
		s.readers.count(),
	]);
	return { settings, counts: { readers, bookmarks, progress, follows } };
}

// ---------------------------------------------------------------------------

function inputOf(routeCtx: { input: unknown }): Record<string, unknown> {
	return isRecord(routeCtx.input) ? routeCtx.input : {};
}

type ReaderHandler = (
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) => Promise<unknown>;

type RouteEntry = NonNullable<SandboxedPlugin["routes"]>[string];

/** A private route for signed-in readers (Subscribers and up), answering only about themselves. */
function readerRoute(handler: ReaderHandler): RouteEntry {
	return {
		permission: "content:read",
		methods: ["POST"],
		handler: (routeCtx, ctx) => handler(inputOf(routeCtx), routeCtx.user, ctx),
	};
}

const plugin: SandboxedPlugin = {
	routes: {
		/** `{ collection, id }`: bookmarks a published entry. */
		"bookmarks/add": readerRoute(addBookmark),
		/** `{ collection, id }`: removes a bookmark. */
		"bookmarks/remove": readerRoute(removeBookmark),
		/** `{ collection?, cursor?, limit? }`: the reader's bookmarks, newest first. */
		"bookmarks/list": readerRoute(listBookmarks),

		/** `{ collection, id, position? }`: the reader is at this entry of its series. */
		"progress/set": readerRoute(setProgress),
		/** `{ collection, series }` or `{ collection, id }`: the reader's progress there. */
		"progress/get": readerRoute(getProgress),
		/** `{ collection, series }` or `{ collection, id }`: forgets that progress. */
		"progress/remove": readerRoute(removeProgress),
		/** `{ cursor?, limit? }`: the reader's progress, most recent first ("continue reading"). */
		"progress/list": readerRoute(listProgress),

		/** `{ collection, series? }`: follows a series, or the whole collection. */
		"follows/add": readerRoute(addFollow),
		/** `{ collection, series? }`: stops following. */
		"follows/remove": readerRoute(removeFollow),
		/** `{ cursor?, limit? }`: what the reader follows, newest first. */
		"follows/list": readerRoute(listFollows),

		/** `{ collection, id?, ids?, series? }`: bookmark, follow and progress state for a page. */
		state: readerRoute(readState),
		/** `{ bookmarks?, progress?, follows? }`: merges guest data saved in the browser. */
		merge: readerRoute(mergeGuest),

		/** Hub-only: `{ userId }` → everything stored for the reader. */
		"account/export": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => exportAccount(inputOf(routeCtx), ctx),
		},

		/** Hub-only: `{ userId }` → deletes everything stored for the reader. */
		"account/purge": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => purgeAccount(inputOf(routeCtx), ctx),
		},

		/** Admin: settings in effect and how much is stored. */
		overview: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => overview(ctx),
		},
	},
};

export default plugin;
