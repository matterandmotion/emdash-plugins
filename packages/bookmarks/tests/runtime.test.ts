import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MERGE_BATCH } from "../src/model.js";

/**
 * End to end through EmDash's runtime: routes go through the host's
 * authorization (anonymous, Subscriber and admin callers) and real content
 * in each state (published, draft, scheduled, trashed).
 */

let host: PluginRuntimeTestHost;

type User = { id: string; email: string; name: string | null; role: number; createdAt: string };
let alice: User;
let bob: User;
let adminUser: User | undefined;

const DAY = 86_400_000;
const ids: Record<string, string> = {};

type Result = { success: boolean; data?: { item: { id: string } }; error?: unknown };

function unwrap(result: unknown): string {
	const r = result as Result;
	if (!r.success || !r.data) throw new Error(`content action failed: ${JSON.stringify(r.error)}`);
	return r.data.item.id;
}

async function published(collection: string, slug: string, data: Record<string, unknown>) {
	const id = unwrap(await host.actions.content.create(collection, { data, slug }));
	unwrap(await host.actions.content.publish(collection, id));
	return id;
}

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Test", url: "https://example.com" } });
	await host.fixtures.collection({
		slug: "episodes",
		label: "Episodes",
		urlPattern: "/episodes/{slug}",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "series", label: "Series", type: "string", indexed: true },
			{ slug: "number", label: "Number", type: "integer", indexed: true },
		],
	});
	await host.fixtures.collection({
		slug: "notes",
		label: "Notes",
		urlPattern: "/notes/{slug}",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});
	// Only drafts: nothing to follow.
	await host.fixtures.collection({
		slug: "drafts",
		label: "Drafts",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});

	ids.one = await published("episodes", "one", { title: "One", series: "alpha", number: 1 });
	ids.two = await published("episodes", "two", { title: "Two", series: "alpha", number: 2 });
	ids.three = await published("episodes", "three", { title: "Three", series: "beta", number: 1 });
	ids.note = await published("notes", "note", { title: "A note" });
	ids.draft = unwrap(
		await host.actions.content.create("episodes", {
			data: { title: "Draft", series: "alpha", number: 3 },
			slug: "draft",
		}),
	);
	ids.scheduled = unwrap(
		await host.actions.content.create("episodes", {
			data: { title: "Soon", series: "gamma", number: 1 },
			slug: "soon",
		}),
	);
	unwrap(
		await host.actions.content.schedule(
			"episodes",
			ids.scheduled,
			new Date(Date.now() + 3 * DAY).toISOString(),
		),
	);
	ids.trashed = await published("episodes", "gone", { title: "Gone", series: "alpha", number: 4 });
	const trashed = (await host.actions.content.trash("episodes", ids.trashed)) as Result;
	if (!trashed.success) throw new Error(`trash failed: ${JSON.stringify(trashed.error)}`);
	ids.unpublishedDraft = unwrap(
		await host.actions.content.create("drafts", { data: { title: "x" }, slug: "x" }),
	);
	await host.waitForDeferredTasks();

	alice = (await host.fixtures.user({ email: "alice@example.com", role: "subscriber" })) as User;
	bob = (await host.fixtures.user({ email: "bob@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	adminUser = undefined;
	await host.dispose();
});

type Body = Record<string, unknown>;

/** As a signed-in reader, or anonymously with `user: null`. */
async function as(user: User | null, route: string, body: unknown = {}) {
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		...(user ? { user } : {}),
	});
	const parsed = (await response.json()) as { data?: Body };
	return { status: response.status, body: parsed.data ?? (parsed as Body) };
}

async function asAlice(route: string, body: unknown = {}) {
	return (await as(alice, route, body)).body;
}

async function asAdmin(route: string, body: unknown = {}) {
	adminUser ??= (await host.fixtures.user({ email: "admin@example.com", role: "admin" })) as User;
	return as(adminUser, route, body);
}

async function counts(userId: string) {
	return host.inspect.storage.get<{ bookmarks: number; progress: number; follows: number }>(
		"readers",
		userId,
	);
}

async function setCaps(values: Record<string, unknown>) {
	for (const [key, value] of Object.entries(values)) {
		await host.fixtures.plugin.setting(key, value);
	}
}

describe("access", () => {
	it("answers 401 to anonymous callers on every reader route", async () => {
		for (const route of [
			"bookmarks/add",
			"bookmarks/list",
			"progress/set",
			"progress/list",
			"follows/add",
			"state",
			"merge",
		]) {
			const result = await as(null, route, { collection: "episodes", id: ids.one });
			expect(result.status, route).toBe(401);
		}
		expect(await host.inspect.storage.list("bookmarks")).toHaveLength(0);
	});

	it("keeps the account and admin routes from readers", async () => {
		for (const route of ["account/export", "account/purge", "overview"]) {
			const result = await as(alice, route, { userId: alice.id });
			expect(result.status, route).toBe(403);
		}
		expect((await asAdmin("account/export", { userId: alice.id })).status).toBe(200);
	});

	it("refuses private routes without the CSRF header", async () => {
		const response = await host.actions.routes.request("bookmarks/add", {
			method: "POST",
			body: { collection: "episodes", id: ids.one },
			user: alice,
		});
		expect(response.status).toBe(403);
	});
});

describe("bookmarks", () => {
	it("adds once, lists newest first, and removes", async () => {
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toEqual({
			ok: true,
			bookmarked: true,
			created: true,
		});
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toMatchObject({
			ok: true,
			created: false,
		});
		await asAlice("bookmarks/add", { collection: "notes", id: ids.note });
		expect((await counts(alice.id))?.bookmarks).toBe(2);

		const list = await asAlice("bookmarks/list");
		expect(list.items).toEqual([
			expect.objectContaining({ collection: "notes", id: ids.note, series: null }),
			expect.objectContaining({ collection: "episodes", id: ids.one, series: "alpha" }),
		]);
		expect(list.cursor).toBeNull();
		const onlyEpisodes = await asAlice("bookmarks/list", { collection: "episodes" });
		expect((onlyEpisodes.items as Body[]).map((item) => item.id)).toEqual([ids.one]);

		expect(await asAlice("bookmarks/remove", { collection: "episodes", id: ids.one })).toEqual({
			ok: true,
			bookmarked: false,
			removed: true,
		});
		expect(
			await asAlice("bookmarks/remove", { collection: "episodes", id: ids.one }),
		).toMatchObject({ removed: false });
		expect((await counts(alice.id))?.bookmarks).toBe(1);
	});

	it("never stores unpublished or unknown entries, and says the same for each", async () => {
		const answers = [];
		for (const [collection, id] of [
			["episodes", ids.draft],
			["episodes", ids.scheduled],
			["episodes", ids.trashed],
			["episodes", "01JNOSUCHENTRY000000000000"],
			["missing", ids.one],
			["notes", ids.one],
			["drafts", ids.unpublishedDraft],
		] as const) {
			answers.push(await asAlice("bookmarks/add", { collection, id }));
		}
		for (const answer of answers) expect(answer).toEqual({ ok: false, error: "not-found" });
		expect(await host.inspect.storage.list("bookmarks")).toHaveLength(0);
	});

	it("rejects malformed input", async () => {
		for (const body of [
			{},
			{ collection: "episodes" },
			{ collection: "Episodes", id: ids.one },
			{ collection: "episodes", id: "a:b" },
			{ collection: ["episodes"], id: ids.one },
		]) {
			expect(await asAlice("bookmarks/add", body)).toEqual({ ok: false, error: "invalid" });
		}
	});

	it("only allows the configured collections", async () => {
		await host.fixtures.plugin.setting("collections", "notes");
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toEqual({
			ok: false,
			error: "not-found",
		});
		expect(await asAlice("bookmarks/add", { collection: "notes", id: ids.note })).toMatchObject({
			ok: true,
		});
	});

	it("pages through a long list", async () => {
		for (const id of [ids.one, ids.two, ids.three]) {
			await asAlice("bookmarks/add", { collection: "episodes", id });
		}
		const first = await asAlice("bookmarks/list", { limit: 2 });
		expect(first.items).toHaveLength(2);
		expect(typeof first.cursor).toBe("string");
		const second = await asAlice("bookmarks/list", { limit: 2, cursor: first.cursor });
		expect(second.items).toHaveLength(1);
		expect(second.cursor).toBeNull();
		const seen = [...(first.items as Body[]), ...(second.items as Body[])].map((item) => item.id);
		expect(new Set(seen)).toEqual(new Set([ids.one, ids.two, ids.three]));
		expect(await asAlice("bookmarks/list", { cursor: "not-a-cursor" })).toEqual({
			ok: false,
			error: "invalid-cursor",
		});
	});

	it("keeps each reader to their own bookmarks", async () => {
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.one });
		const bobs = (route: string, body: unknown = {}) => as(bob, route, body).then((r) => r.body);
		expect((await bobs("bookmarks/list")).items).toEqual([]);
		expect(await bobs("state", { collection: "episodes", id: ids.one })).toMatchObject({
			bookmarked: [],
		});
		expect(await bobs("bookmarks/remove", { collection: "episodes", id: ids.one })).toMatchObject({
			removed: false,
		});
		// A crafted cursor or filter can't reach someone else's documents either.
		const alices = await asAlice("bookmarks/list", { limit: 1 });
		expect((await bobs("bookmarks/list", { cursor: alices.cursor ?? undefined })).items).toEqual(
			[],
		);
		expect((await asAlice("bookmarks/list")).items).toHaveLength(1);
	});
});

describe("caps", () => {
	it("stops at the cap and frees room on removal", async () => {
		await setCaps({ maxBookmarks: 2 });
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.one });
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.two });
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.three })).toEqual({
			ok: false,
			error: "limit",
			limit: 2,
		});
		// A repeat of a stored bookmark is still fine at the cap.
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toMatchObject({
			ok: true,
			created: false,
		});
		await asAlice("bookmarks/remove", { collection: "episodes", id: ids.two });
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.three })).toMatchObject(
			{
				ok: true,
				created: true,
			},
		);
		expect((await host.inspect.storage.list("bookmarks")).length).toBe(2);
		expect((await counts(alice.id))?.bookmarks).toBe(2);
		// Other readers have their own allowance.
		expect(
			(await as(bob, "bookmarks/add", { collection: "episodes", id: ids.one })).body,
		).toMatchObject({
			ok: true,
		});
	});

	it("holds under concurrent adds", async () => {
		await setCaps({ maxBookmarks: 2 });
		const targets = [ids.one, ids.two, ids.three, ids.note];
		const results = await Promise.all(
			targets.map((id, i) =>
				asAlice("bookmarks/add", { collection: i === 3 ? "notes" : "episodes", id }),
			),
		);
		expect(results.filter((result) => result.ok === true)).toHaveLength(2);
		expect(results.filter((result) => result.error === "limit")).toHaveLength(2);
		expect(await host.inspect.storage.list("bookmarks")).toHaveLength(2);
		expect((await counts(alice.id))?.bookmarks).toBe(2);
	});

	it("corrects a count that drifted, instead of locking the reader out", async () => {
		await setCaps({ maxBookmarks: 2 });
		await host.fixtures.plugin.storage("readers", alice.id, {
			bookmarks: 2,
			progress: 0,
			follows: 0,
			updatedAt: new Date(0).toISOString(),
		});
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toMatchObject({
			ok: true,
			created: true,
		});
		expect((await counts(alice.id))?.bookmarks).toBe(1);
	});

	it("caps progress and follows too", async () => {
		await setCaps({ maxProgress: 1, maxFollows: 1 });
		await asAlice("progress/set", { collection: "episodes", id: ids.one });
		// Same series: replaces, doesn't count again.
		expect(await asAlice("progress/set", { collection: "episodes", id: ids.two })).toMatchObject({
			ok: true,
		});
		expect(await asAlice("progress/set", { collection: "episodes", id: ids.three })).toEqual({
			ok: false,
			error: "limit",
			limit: 1,
		});
		await asAlice("follows/add", { collection: "episodes", series: "alpha" });
		expect(await asAlice("follows/add", { collection: "notes" })).toEqual({
			ok: false,
			error: "limit",
			limit: 1,
		});
		expect(await counts(alice.id)).toMatchObject({ progress: 1, follows: 1 });
	});
});

describe("reading progress", () => {
	it("keeps the last entry read per series, with its position", async () => {
		expect(
			await asAlice("progress/set", { collection: "episodes", id: ids.one, position: 0.25 }),
		).toMatchObject({
			ok: true,
			progress: { collection: "episodes", series: "alpha", id: ids.one, position: 0.25 },
		});
		await asAlice("progress/set", { collection: "episodes", id: ids.two, position: 3 });
		await asAlice("progress/set", { collection: "episodes", id: ids.three });

		expect(
			await asAlice("progress/get", { collection: "episodes", series: "alpha" }),
		).toMatchObject({ ok: true, progress: { id: ids.two, position: 3 } });
		// Asking by entry finds its series.
		expect(await asAlice("progress/get", { collection: "episodes", id: ids.one })).toMatchObject({
			progress: { id: ids.two },
		});
		expect(await asAlice("progress/get", { collection: "episodes", series: "zeta" })).toEqual({
			ok: true,
			progress: null,
		});

		const list = await asAlice("progress/list");
		expect((list.items as Body[]).map((item) => [item.series, item.id])).toEqual([
			["beta", ids.three],
			["alpha", ids.two],
		]);
		expect((await counts(alice.id))?.progress).toBe(2);
	});

	it("keeps progress per entry outside a series", async () => {
		await asAlice("progress/set", { collection: "notes", id: ids.note, position: 0.8 });
		expect(await asAlice("progress/get", { collection: "notes", id: ids.note })).toMatchObject({
			progress: { series: null, id: ids.note, position: 0.8 },
		});
		expect(await asAlice("progress/remove", { collection: "notes", id: ids.note })).toEqual({
			ok: true,
			removed: true,
		});
		expect((await asAlice("progress/list")).items).toEqual([]);
		expect((await counts(alice.id))?.progress).toBe(0);
	});

	it("refuses unpublished entries and bad positions", async () => {
		expect(await asAlice("progress/set", { collection: "episodes", id: ids.draft })).toEqual({
			ok: false,
			error: "not-found",
		});
		expect(await asAlice("progress/set", { collection: "episodes", id: ids.scheduled })).toEqual({
			ok: false,
			error: "not-found",
		});
		expect(
			await asAlice("progress/set", { collection: "episodes", id: ids.one, position: -2 }),
		).toEqual({ ok: false, error: "invalid" });
		// Progress for an unpublished entry's series stays unknown.
		expect(await asAlice("progress/get", { collection: "episodes", id: ids.draft })).toEqual({
			ok: true,
			progress: null,
		});
		expect(await asAlice("progress/get", { collection: "episodes" })).toEqual({
			ok: false,
			error: "invalid",
		});
		expect(await host.inspect.storage.list("progress")).toHaveLength(0);
	});

	it("removes series progress", async () => {
		await asAlice("progress/set", { collection: "episodes", id: ids.one });
		expect(
			await asAlice("progress/remove", { collection: "episodes", series: "alpha" }),
		).toMatchObject({ removed: true });
		expect(await asAlice("progress/get", { collection: "episodes", series: "alpha" })).toEqual({
			ok: true,
			progress: null,
		});
	});
});

describe("follows", () => {
	it("follows series and collections that have published entries", async () => {
		expect(await asAlice("follows/add", { collection: "episodes", series: "alpha" })).toEqual({
			ok: true,
			following: true,
			created: true,
		});
		expect(await asAlice("follows/add", { collection: "notes" })).toMatchObject({ created: true });
		expect(await asAlice("follows/add", { collection: "notes" })).toMatchObject({ created: false });
		// Only scheduled or draft entries, or nothing at all: not followable.
		for (const body of [
			{ collection: "episodes", series: "gamma" },
			{ collection: "episodes", series: "nope" },
			{ collection: "drafts" },
			{ collection: "missing" },
			// Notes have no indexed series field.
			{ collection: "notes", series: "alpha" },
		]) {
			expect(await asAlice("follows/add", body)).toEqual({ ok: false, error: "not-found" });
		}
		const list = await asAlice("follows/list");
		expect((list.items as Body[]).map((item) => [item.collection, item.series])).toEqual([
			["notes", null],
			["episodes", "alpha"],
		]);
		expect(await asAlice("follows/remove", { collection: "episodes", series: "alpha" })).toEqual({
			ok: true,
			following: false,
			removed: true,
		});
		expect((await counts(alice.id))?.follows).toBe(1);
	});
});

describe("page state", () => {
	it("answers bookmarks, follows and progress for a page in one call", async () => {
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.two });
		await asAlice("follows/add", { collection: "episodes", series: "alpha" });
		await asAlice("progress/set", { collection: "episodes", id: ids.two, position: 1 });
		expect(
			await asAlice("state", {
				collection: "episodes",
				id: ids.one,
				ids: [ids.two, ids.three],
				series: "alpha",
			}),
		).toEqual({
			ok: true,
			bookmarked: [ids.two],
			followsCollection: false,
			followsSeries: true,
			progress: expect.objectContaining({ id: ids.two, position: 1 }),
		});
		expect(await asAlice("state", { collection: "notes", id: ids.note })).toEqual({
			ok: true,
			bookmarked: [],
			followsCollection: false,
			followsSeries: null,
			progress: null,
		});
		expect(
			await asAlice("state", {
				collection: "episodes",
				ids: Array.from({ length: 51 }, (_, i) => `e${i}`),
			}),
		).toEqual({ ok: false, error: "invalid" });
	});
});

describe("guest merge", () => {
	const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

	it("merges valid items, reports the rest, and is idempotent", async () => {
		// Already in the account: a bookmark, and newer progress in series beta.
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.three });
		await asAlice("progress/set", { collection: "episodes", id: ids.three, position: 9 });
		const guest = {
			bookmarks: [
				{ collection: "episodes", id: ids.one, at: at(3) },
				{ collection: "episodes", id: ids.draft, at: at(2) },
				{ collection: "episodes", id: ids.three, at: at(1) },
			],
			progress: [
				{ collection: "episodes", id: ids.two, position: 4, at: at(1) },
				{ collection: "episodes", id: ids.one, position: 2, at: at(2) },
				{ collection: "episodes", id: ids.three, position: 1, at: at(5) },
			],
		};
		const guestFollows = {
			follows: [{ collection: "episodes", series: "alpha", at: at(4) }, { bad: true }],
		};
		expect(await asAlice("merge", guest)).toEqual({
			ok: true,
			merged: { bookmarks: 1, progress: 1, follows: 0 },
			// Bookmark already there, the superseded alpha progress, beta's newer progress.
			unchanged: 3,
			skipped: [{ kind: "bookmarks", index: 1, reason: "not-found" }],
		});
		expect(await asAlice("merge", guestFollows)).toEqual({
			ok: true,
			merged: { bookmarks: 0, progress: 0, follows: 1 },
			unchanged: 0,
			skipped: [{ kind: "follows", index: 1, reason: "invalid" }],
		});
		const stored = await asAlice("bookmarks/list");
		expect(stored.items).toEqual([
			expect.objectContaining({ id: ids.three }),
			// The guest's own time is kept.
			expect.objectContaining({ id: ids.one, createdAt: guest.bookmarks[0]?.at }),
		]);
		expect(
			await asAlice("progress/get", { collection: "episodes", series: "alpha" }),
		).toMatchObject({ progress: { id: ids.two, position: 4 } });
		expect(await asAlice("progress/get", { collection: "episodes", series: "beta" })).toMatchObject(
			{ progress: { id: ids.three, position: 9 } },
		);
		expect(await counts(alice.id)).toMatchObject({ bookmarks: 2, progress: 2, follows: 1 });

		// Sending everything again changes nothing.
		expect(await asAlice("merge", guest)).toMatchObject({
			ok: true,
			merged: { bookmarks: 0, progress: 0, follows: 0 },
			// Two bookmarks and three progress items (one superseded).
			unchanged: 5,
		});
		expect(await asAlice("merge", guestFollows)).toMatchObject({
			merged: { follows: 0 },
			unchanged: 1,
		});
		expect(await counts(alice.id)).toMatchObject({ bookmarks: 2, progress: 2, follows: 1 });
	});

	it("updates older progress with a newer guest position", async () => {
		await asAlice("progress/set", { collection: "episodes", id: ids.one, position: 1 });
		await host.fixtures.plugin.storage("progress", `${alice.id}:episodes:s:alpha`, {
			...(await host.inspect.storage.get<Body>("progress", `${alice.id}:episodes:s:alpha`)),
			updatedAt: at(10),
		});
		const result = await asAlice("merge", {
			progress: [{ collection: "episodes", id: ids.two, position: 7, at: at(1) }],
		});
		expect(result).toMatchObject({ merged: { progress: 1 }, unchanged: 0 });
		expect(
			await asAlice("progress/get", { collection: "episodes", series: "alpha" }),
		).toMatchObject({ progress: { id: ids.two, position: 7 } });
		expect((await counts(alice.id))?.progress).toBe(1);
	});

	it("stays within the caps and refuses oversized requests", async () => {
		await setCaps({ maxBookmarks: 2 });
		await asAlice("bookmarks/add", { collection: "notes", id: ids.note });
		const result = await asAlice("merge", {
			bookmarks: [ids.one, ids.two, ids.three].map((id) => ({ collection: "episodes", id })),
		});
		expect(result).toMatchObject({
			ok: true,
			merged: { bookmarks: 1 },
			skipped: [
				{ kind: "bookmarks", index: 1, reason: "limit" },
				{ kind: "bookmarks", index: 2, reason: "limit" },
			],
		});
		expect(await host.inspect.storage.list("bookmarks")).toHaveLength(2);
		expect((await counts(alice.id))?.bookmarks).toBe(2);

		const tooMany = Array.from({ length: MERGE_BATCH + 1 }, () => ({
			collection: "episodes",
			id: ids.one,
		}));
		expect(await asAlice("merge", { bookmarks: tooMany })).toEqual({
			ok: false,
			error: "too-many",
			max: MERGE_BATCH,
		});
	});

	it("does nothing for an empty or unreadable request", async () => {
		expect(await asAlice("merge", {})).toEqual({
			ok: true,
			merged: { bookmarks: 0, progress: 0, follows: 0 },
			unchanged: 0,
			skipped: [],
		});
		expect(await asAlice("merge", { bookmarks: "x", progress: { a: 1 } })).toMatchObject({
			ok: true,
			skipped: [],
		});
	});
});

describe("account export and purge", () => {
	async function fillAlice() {
		await asAlice("bookmarks/add", { collection: "episodes", id: ids.one });
		await asAlice("bookmarks/add", { collection: "notes", id: ids.note });
		await asAlice("progress/set", { collection: "episodes", id: ids.two, position: 2 });
		await asAlice("follows/add", { collection: "episodes", series: "alpha" });
		await as(bob, "bookmarks/add", { collection: "episodes", id: ids.one });
	}

	it("exports one reader's data, without user IDs", async () => {
		await fillAlice();
		const result = await asAdmin("account/export", { userId: alice.id, email: alice.email });
		expect(result.status).toBe(200);
		expect(result.body).toEqual({
			ok: true,
			data: {
				bookmarks: [
					expect.objectContaining({ collection: "episodes", id: ids.one }),
					expect.objectContaining({ collection: "notes", id: ids.note }),
				],
				progress: [expect.objectContaining({ series: "alpha", id: ids.two, position: 2 })],
				follows: [expect.objectContaining({ collection: "episodes", series: "alpha" })],
			},
		});
		expect(JSON.stringify(result.body)).not.toContain(alice.id);
		expect((await asAdmin("account/export", {})).body).toEqual({ ok: false, error: "no-user" });
	});

	it("purges one reader's data, idempotently", async () => {
		await fillAlice();
		expect((await asAdmin("account/purge", { userId: alice.id })).body).toEqual({
			ok: true,
			deleted: { bookmarks: 2, progress: 1, follows: 1 },
		});
		expect(await counts(alice.id)).toBeNull();
		expect((await asAdmin("account/purge", { userId: alice.id })).body).toEqual({
			ok: true,
			deleted: { bookmarks: 0, progress: 0, follows: 0 },
		});
		// Bob keeps his.
		expect((await as(bob, "bookmarks/list")).body.items).toHaveLength(1);
		expect((await asAdmin("account/export", { userId: alice.id })).body).toEqual({
			ok: true,
			data: { bookmarks: [], progress: [], follows: [] },
		});
		// A purged reader starts over with a full allowance.
		expect(await asAlice("bookmarks/add", { collection: "episodes", id: ids.one })).toMatchObject({
			created: true,
		});
		expect((await counts(alice.id))?.bookmarks).toBe(1);
		expect((await asAdmin("account/purge", { userId: "  " })).body).toEqual({
			ok: false,
			error: "no-user",
		});
	});

	it("asks to be called again when a reader has more than one call can delete", async () => {
		// More than any cap allows, written straight to storage.
		const createdAt = new Date().toISOString();
		for (let i = 0; i < 1250; i++) {
			await host.fixtures.plugin.storage("bookmarks", `${alice.id}:episodes:x${i}`, {
				userId: alice.id,
				collection: "episodes",
				entryId: `x${i}`,
				series: null,
				createdAt,
			});
		}
		await asAlice("follows/add", { collection: "notes" });
		const first = (await asAdmin("account/purge", { userId: alice.id })).body;
		expect(first).toEqual({
			ok: false,
			error: "incomplete",
			deleted: { bookmarks: 1200, progress: 0, follows: 0 },
		});
		expect((await asAdmin("account/purge", { userId: alice.id })).body).toEqual({
			ok: true,
			deleted: { bookmarks: 50, progress: 0, follows: 1 },
		});
		expect(await host.inspect.storage.list("bookmarks")).toHaveLength(0);
	});

	it("reports totals to the admin", async () => {
		await fillAlice();
		expect((await asAdmin("overview")).body).toMatchObject({
			counts: { readers: 2, bookmarks: 3, progress: 1, follows: 1 },
			settings: { seriesField: "series", maxBookmarks: 500 },
		});
	});
});
