import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEarlyEntry, listEarlyAccess } from "../astro/index.js";

/**
 * End-to-end tests through EmDash's runtime: real schedules fire the schedule
 * hooks, the scheduler's sweep publishes, and routes go through the host's
 * authorization and the sandbox bridge.
 */

let host: PluginRuntimeTestHost;
const DAY = 86_400_000;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Test", url: "https://example.com" } });
	await host.fixtures.collection({
		slug: "series",
		label: "Series",
		urlPattern: "/{slug}",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "early_access_days", label: "Early access (days)", type: "integer" },
			{ slug: "early_access_tier", label: "Early access tier", type: "string" },
			{ slug: "release_schedule", label: "Release schedule", type: "string" },
			{ slug: "on_hiatus", label: "On hiatus", type: "boolean" },
			{ slug: "hiatus_until", label: "Hiatus until", type: "datetime" },
			{ slug: "hiatus_note", label: "Hiatus note", type: "string" },
		],
	});
	await host.fixtures.collection({
		slug: "episodes",
		label: "Episodes",
		urlPattern: "/episodes/{slug}",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "series", label: "Series", type: "string", indexed: true },
			{ slug: "early_access_at", label: "Early access from", type: "datetime", indexed: true },
			{ slug: "access_tier", label: "Access tier", type: "string" },
			{ slug: "members_only", label: "Members only", type: "boolean" },
		],
	});
	// No early-access field: not managed.
	await host.fixtures.collection({
		slug: "pages",
		label: "Pages",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});
});

afterEach(async () => {
	await host.dispose();
});

type Result = { success: boolean; data?: { item: Item }; error?: unknown };
type Item = { id: string; slug: string; status: string; data: Record<string, unknown> };

function unwrap(result: unknown): Item {
	const r = result as Result;
	if (!r.success || !r.data) throw new Error(`content action failed: ${JSON.stringify(r.error)}`);
	return r.data.item;
}

async function create(collection: string, data: Record<string, unknown>, slug: string) {
	return unwrap(await host.actions.content.create(collection, { data, slug }));
}

async function publishSeries(slug: string, data: Record<string, unknown>) {
	const item = await create("series", { title: slug, ...data }, slug);
	unwrap(await host.actions.content.publish("series", item.id));
	await host.waitForDeferredTasks();
	return item;
}

async function schedule(id: string, at: Date) {
	unwrap(await host.actions.content.schedule("episodes", id, at.toISOString()));
	await host.waitForDeferredTasks();
}

async function edit(id: string, data: Record<string, unknown>) {
	unwrap(await host.actions.content.update("episodes", id, { data }));
	await host.waitForDeferredTasks();
}

const ADMIN = { name: null, role: 50, createdAt: new Date(0).toISOString() };
let adminUser: { id: string; email: string } | undefined;

async function route(name: string, body: unknown = {}, asAdmin = true) {
	adminUser ??= await host.fixtures.user({ email: "admin@example.com", role: "admin" });
	const response = await host.actions.routes.request(name, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		...(asAdmin ? { user: { ...ADMIN, id: adminUser.id, email: adminUser.email } } : {}),
	});
	const json = (await response.json()) as { data?: Record<string, unknown> };
	return { status: response.status, body: json.data ?? {} };
}

/** The entry's latest field values, as the admin sees them (draft revision included). */
async function draftData(id: string): Promise<Record<string, unknown>> {
	const result = (await route("gated/entry", { collection: "episodes", id })).body;
	if (result.state === "open" || result.state === "not-yet") {
		return (result.data as Record<string, unknown>) ?? {};
	}
	return {};
}

beforeEach(() => {
	adminUser = undefined;
});

/** Stored records that give access (dormant `none` records don't). */
async function openWindows() {
	const all = await host.inspect.storage.list<{ kind: string }>("windows");
	return all.filter((entry) => entry.data?.kind !== "none");
}

describe("scheduled entries", () => {
	it("opens to supporters early_access_days before release", async () => {
		await publishSeries("alpha", { early_access_days: 3, early_access_tier: "supporter" });
		const episode = await create("episodes", { title: "Part One", series: "alpha" }, "part-one");
		const releaseAt = new Date(Date.now() + 2 * DAY);
		await schedule(episode.id, releaseAt);

		const window = await host.inspect.storage.get<Record<string, unknown>>(
			"windows",
			`episodes:${episode.id}`,
		);
		const expected = new Date(releaseAt.getTime() - 3 * DAY).toISOString();
		expect(window).toMatchObject({
			kind: "early",
			slug: "part-one",
			series: "alpha",
			tier: "supporter",
			earlyAccessAt: expected,
			releaseAt: releaseAt.toISOString(),
			computed: expected,
		});

		const entry = await route("gated/entry", { collection: "episodes", slug: "part-one" });
		expect(entry.body).toMatchObject({
			state: "open",
			kind: "early",
			tier: "supporter",
			earlyAccessAt: expected,
			data: { title: "Part One", early_access_at: expected },
		});
	});

	it("isn't open before early access starts, and doesn't say what it is", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const episode = await create("episodes", { title: "Later", series: "alpha" }, "later");
		await schedule(episode.id, new Date(Date.now() + 10 * DAY));
		const entry = await route("gated/entry", { collection: "episodes", slug: "later" });
		expect(entry.body.state).toBe("not-yet");
		expect(entry.body).toMatchObject({ kind: "early", series: "alpha" });
		for (const field of ["data", "title", "slug"]) expect(entry.body).not.toHaveProperty(field);
	});

	it("keeps a date the editor typed in, and recomputes its own on reschedule", async () => {
		await publishSeries("alpha", { early_access_days: 2 });
		const typed = new Date(Date.now() - DAY).toISOString();
		const manual = await create(
			"episodes",
			{ title: "Manual", series: "alpha", early_access_at: typed },
			"manual",
		);
		const computed = await create("episodes", { title: "Computed", series: "alpha" }, "computed");
		const first = new Date(Date.now() + 5 * DAY);
		await schedule(manual.id, first);
		await schedule(computed.id, first);

		const second = new Date(Date.now() + 6 * DAY);
		unwrap(await host.actions.content.unschedule("episodes", computed.id));
		unwrap(await host.actions.content.unschedule("episodes", manual.id));
		await schedule(manual.id, second);
		await schedule(computed.id, second);

		expect(await host.inspect.storage.get("windows", `episodes:${manual.id}`)).toMatchObject({
			earlyAccessAt: typed,
			computed: null,
		});
		expect(await host.inspect.storage.get("windows", `episodes:${computed.id}`)).toMatchObject({
			earlyAccessAt: new Date(second.getTime() - 2 * DAY).toISOString(),
		});
	});

	it("gives no early access when the series has none", async () => {
		await publishSeries("plain", {});
		const episode = await create("episodes", { title: "Plain", series: "plain" }, "plain-one");
		await schedule(episode.id, new Date(Date.now() + DAY));
		expect(await host.inspect.storage.list("windows")).toHaveLength(0);
		expect(
			(await route("gated/entry", { collection: "episodes", slug: "plain-one" })).body,
		).toEqual({ state: "not-found" });
	});

	it("uses the entry's own tier over the series'", async () => {
		await publishSeries("alpha", { early_access_days: 3, early_access_tier: "supporter" });
		const episode = await create(
			"episodes",
			{ title: "Gold", series: "alpha", access_tier: "Gold" },
			"gold",
		);
		await schedule(episode.id, new Date(Date.now() + DAY));
		expect(
			(await route("gated/entry", { collection: "episodes", slug: "gold" })).body,
		).toMatchObject({ state: "open", tier: "gold" });
	});

	it("serves the latest edits, not the text it was scheduled with", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const episode = await create("episodes", { title: "First draft", series: "alpha" }, "edited");
		await schedule(episode.id, new Date(Date.now() + DAY));
		await edit(episode.id, { title: "Final text", series: "alpha" });
		expect(await draftData(episode.id)).toMatchObject({ title: "Final text" });
	});
});

describe("release", () => {
	it("drops the window when the scheduler publishes, and points to the public page", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const episode = await create("episodes", { title: "Out now", series: "alpha" }, "out-now");
		const releaseAt = new Date(Date.now() + DAY);
		await schedule(episode.id, releaseAt);
		const early = new Date(releaseAt.getTime() - 3 * DAY).toISOString();

		host.scheduled.setTime(new Date(releaseAt.getTime() + 60_000));
		const run = await host.scheduled.run();
		await host.waitForDeferredTasks();
		expect(run.published).toEqual([{ collection: "episodes", id: episode.id }]);

		expect(await openWindows()).toHaveLength(0);
		const published = await host.inspect.content.get("episodes", episode.id);
		expect(published?.data.early_access_at).toBe(early);
		// An old early-access link sends readers on to the public page.
		expect((await route("gated/entry", { collection: "episodes", slug: "out-now" })).body).toEqual({
			state: "released",
			url: "https://example.com/episodes/out-now",
		});
		expect(await openWindows()).toHaveLength(0);
	});

	it("drops the window when an entry is unscheduled or trashed", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const a = await create("episodes", { title: "A", series: "alpha" }, "a");
		const b = await create("episodes", { title: "B", series: "alpha" }, "b");
		await schedule(a.id, new Date(Date.now() + DAY));
		await schedule(b.id, new Date(Date.now() + DAY));
		expect(await openWindows()).toHaveLength(2);

		unwrap(await host.actions.content.unschedule("episodes", a.id));
		await host.actions.content.trash("episodes", b.id);
		await host.waitForDeferredTasks();
		expect(await openWindows()).toHaveLength(0);
		expect((await route("gated/entry", { collection: "episodes", slug: "a" })).body).toEqual({
			state: "not-found",
		});
	});
});

describe("members-only drafts", () => {
	it("serves a draft marked members_only, and stops when it's unmarked", async () => {
		const draft = await create(
			"episodes",
			{ title: "Bonus", series: "alpha", members_only: true },
			"bonus",
		);
		await edit(draft.id, { title: "Bonus", series: "alpha", members_only: true });
		const open = await route("gated/entry", { collection: "episodes", slug: "bonus" });
		expect(open.body).toMatchObject({ state: "open", kind: "members", data: { title: "Bonus" } });

		await edit(draft.id, { title: "Bonus", series: "alpha", members_only: false });
		expect((await route("gated/entry", { collection: "episodes", slug: "bonus" })).body).toEqual({
			state: "not-found",
		});
	});

	it("never serves a plain draft", async () => {
		const draft = await create("episodes", { title: "WIP", series: "alpha" }, "wip");
		await edit(draft.id, { title: "WIP, still", series: "alpha" });
		expect(await host.inspect.storage.list("windows")).toHaveLength(0);
		expect((await route("gated/entry", { collection: "episodes", slug: "wip" })).body).toEqual({
			state: "not-found",
		});
	});
});

describe("routes", () => {
	it("lists what readers with access can open now", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const open = await create("episodes", { title: "Open", series: "alpha" }, "open");
		const later = await create("episodes", { title: "Later", series: "alpha" }, "later");
		const bonus = await create(
			"episodes",
			{ title: "Bonus", series: "alpha", members_only: true },
			"bonus",
		);
		await schedule(open.id, new Date(Date.now() + DAY));
		await schedule(later.id, new Date(Date.now() + 10 * DAY));
		await edit(bonus.id, { title: "Bonus", series: "alpha", members_only: true });

		const list = await route("gated/list", { collection: "episodes" });
		const items = list.body.items as Array<{ slug: string; kind: string }>;
		expect(items.map((item) => [item.slug, item.kind])).toEqual([
			["open", "early"],
			["bonus", "members"],
		]);
		expect(items[0]).not.toHaveProperty("data");
	});

	it("keeps the gated routes away from readers", async () => {
		const response = await host.actions.routes.request("gated/entry", {
			method: "POST",
			body: { collection: "episodes", slug: "anything" },
			headers: { "X-EmDash-Request": "1" },
			user: {
				id: "reader",
				email: "reader@example.com",
				name: null,
				role: 10,
				createdAt: new Date(0).toISOString(),
			},
		});
		expect(response.status).toBe(403);
		const anonymous = await host.actions.routes.request("gated/list", {
			method: "POST",
			body: {},
			headers: { "X-EmDash-Request": "1" },
		});
		expect(anonymous.status).toBe(401);
	});

	it("rebuilds windows for entries scheduled before their series had early access", async () => {
		const series = await create("series", { title: "alpha" }, "alpha");
		unwrap(await host.actions.content.publish("series", series.id));
		const episodes = [];
		const slugs = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
		for (const slug of slugs) {
			const episode = await create("episodes", { title: slug, series: "alpha" }, slug);
			await schedule(episode.id, new Date(Date.now() + DAY));
			episodes.push(episode);
		}
		expect(await host.inspect.storage.list("windows")).toHaveLength(0);

		unwrap(
			await host.actions.content.update("series", series.id, { data: { early_access_days: 3 } }),
		);
		unwrap(await host.actions.content.publish("series", series.id));
		await host.waitForDeferredTasks();

		// As many entries per call as its bridge calls allow; repeat with `next`.
		const first = await route("rebuild", {});
		expect(first.body.done).toBeGreaterThan(0);
		expect(first.body.done).toBeLessThan(episodes.length);
		expect(first.body.next).not.toBeNull();
		let next = first.body.next;
		let done = Number(first.body.done);
		while (next) {
			const more = await route("rebuild", { next });
			done += Number(more.body.done);
			next = more.body.next;
		}
		expect(done).toBe(episodes.length);
		expect(await openWindows()).toHaveLength(episodes.length);
	});

	it("gives windows stored before open times existed one, on rebuild or the next save", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const open = await create("episodes", { title: "Open", series: "alpha" }, "open");
		const waiting = await create("episodes", { title: "Waiting", series: "alpha" }, "waiting");
		const saved = await create("episodes", { title: "Saved", series: "alpha" }, "saved");
		await schedule(open.id, new Date(Date.now() + DAY));
		await schedule(waiting.id, new Date(Date.now() + 10 * DAY));
		await schedule(saved.id, new Date(Date.now() + 10 * DAY));

		// As stored before `openAt` existed, last written an hour ago.
		const storedAt = new Date(Date.now() - 60 * 60_000).toISOString();
		const windows: Record<string, Record<string, unknown>> = {};
		for (const { id } of [open, waiting, saved]) {
			const key = `episodes:${id}`;
			const { openAt: _openAt, ...old } =
				(await host.inspect.storage.get<Record<string, unknown>>("windows", key)) ?? {};
			windows[id] = old;
			await host.fixtures.plugin.storage("windows", key, { ...old, updatedAt: storedAt });
		}
		const opened = async () =>
			(
				(await route("gated/opened", { since: new Date(Date.now() - DAY).toISOString() })).body
					.items as Array<{ slug: string }>
			).map((item) => item.slug);
		expect(await opened()).toEqual([]);

		await edit(saved.id, { title: "Saved", series: "alpha" });
		expect(
			await host.inspect.storage.get<{ openAt: string }>("windows", `episodes:${saved.id}`),
		).toMatchObject({ openAt: windows[saved.id]?.earlyAccessAt });

		expect((await route("rebuild", {})).body).toMatchObject({ done: 3, next: null });
		// Open already: when it was last stored. Not open yet: when it opens.
		expect(
			await host.inspect.storage.get<{ openAt: string }>("windows", `episodes:${open.id}`),
		).toMatchObject({ openAt: storedAt });
		expect(
			await host.inspect.storage.get<{ openAt: string }>("windows", `episodes:${waiting.id}`),
		).toMatchObject({ openAt: windows[waiting.id]?.earlyAccessAt });
		expect(await opened()).toEqual(["open"]);
	});

	it("reports setup problems and counts", async () => {
		const overview = await route("overview");
		expect(overview.body).toMatchObject({
			collections: ["episodes"],
			problems: [],
			counts: { early: 0, members: 0 },
		});
	});
});

describe("release slots", () => {
	// 1 January 2030 is a Tuesday.
	const AFTER = "2030-01-01T00:00:00.000Z";

	async function reserve(body: Record<string, unknown>) {
		return (
			await route("slots/reserve", {
				collection: "episodes",
				series: "alpha",
				after: AFTER,
				...body,
			})
		).body;
	}

	it("holds the next free times, and never the same one twice", async () => {
		await publishSeries("alpha", { release_schedule: "Mon, Thu 09:00 UTC" });
		const first = await reserve({ count: 3 });
		expect(first).toMatchObject({
			ok: true,
			schedule: "Mon, Thu 09:00 UTC",
			slots: ["2030-01-03T09:00:00.000Z", "2030-01-07T09:00:00.000Z", "2030-01-10T09:00:00.000Z"],
		});
		const second = await reserve({ count: 2 });
		expect(second.slots).toEqual(["2030-01-14T09:00:00.000Z", "2030-01-17T09:00:00.000Z"]);

		// Letting go of the first hold frees its slots.
		expect((await route("slots/release", { token: first.token })).body).toEqual({ released: 3 });
		expect((await reserve({ count: 1 })).slots).toEqual(["2030-01-03T09:00:00.000Z"]);
	});

	it("skips times already scheduled, and ends a hold when its slot is used", async () => {
		await publishSeries("alpha", { release_schedule: "Mon, Thu 09:00 UTC" });
		const held = await reserve({ count: 2 });
		const episode = await create("episodes", { title: "Into a slot", series: "alpha" }, "slotted");
		await schedule(episode.id, new Date("2030-01-03T09:00:00.000Z"));
		const slots = await host.inspect.storage.list<{ at: string }>("slots");
		expect(slots.map((slot) => slot.data.at)).toEqual(["2030-01-07T09:00:00.000Z"]);

		await route("slots/release", { token: held.token });
		expect((await reserve({ count: 1 })).slots).toEqual(["2030-01-07T09:00:00.000Z"]);
	});

	it("pauses during a hiatus, or starts after it ends", async () => {
		await publishSeries("alpha", { release_schedule: "Mon 09:00", on_hiatus: true });
		expect(await reserve({})).toEqual({ ok: false, error: "hiatus" });

		await publishSeries("beta", {
			release_schedule: "Mon 09:00",
			on_hiatus: true,
			hiatus_until: "2030-02-01T00:00:00.000Z",
		});
		expect((await reserve({ series: "beta" })).slots).toEqual(["2030-02-04T09:00:00.000Z"]);
	});

	it("explains what's missing", async () => {
		await publishSeries("alpha", {});
		expect(await reserve({})).toEqual({ ok: false, error: "no-schedule" });
		await publishSeries("odd", { release_schedule: "now and then" });
		expect(await reserve({ series: "odd" })).toEqual({ ok: false, error: "invalid-schedule" });
		expect(await reserve({ collection: "pages" })).toEqual({ ok: false, error: "not-managed" });
	});
});

describe("release status", () => {
	async function status(series?: string) {
		const query = series ? `?series=${series}` : "";
		const response = await host.actions.routes.request("status", {
			method: "GET",
			url: `http://localhost/_emdash/api/plugins/mm-releases/status${query}`,
		});
		return { status: response.status, body: ((await response.json()) as { data: unknown }).data };
	}

	it("tells visitors the next release, the schedule and any hiatus", async () => {
		await publishSeries("alpha", {
			title: "Alpha",
			release_schedule: "Thu 18:00 Europe/London",
			on_hiatus: true,
			hiatus_until: "2099-01-01T00:00:00.000Z",
			hiatus_note: "Back in the new year",
		});
		const episode = await create("episodes", { title: "Secret", series: "alpha" }, "secret");
		await schedule(episode.id, new Date("2099-01-08T18:00:00.000Z"));

		const response = await status("alpha");
		expect(response.status).toBe(200);
		expect(response.body).toEqual({
			series: "alpha",
			found: true,
			title: "Alpha",
			schedule: "Thu 18:00 Europe/London",
			onHiatus: true,
			hiatusUntil: "2099-01-01T00:00:00.000Z",
			hiatusNote: "Back in the new year",
			nextRelease: "2099-01-08T18:00:00.000Z",
		});
		expect(JSON.stringify(response.body)).not.toContain("Secret");
		expect((await status("nobody")).body).toEqual({ series: "nobody", found: false });
		expect((await status()).body).toMatchObject({
			series: null,
			nextRelease: "2099-01-08T18:00:00.000Z",
		});
	});
});

describe("buffer alerts", () => {
	async function check() {
		await host.transport.invokeHook("cron", {
			name: "buffer-check",
			scheduledAt: new Date().toISOString(),
		});
	}

	it("emails once a day when a scheduled series runs low", async () => {
		await host.fixtures.plugin.setting("alertEmail", "owner@example.com");
		await publishSeries("alpha", { title: "Alpha", release_schedule: "Mon, Thu 09:00 UTC" });
		await publishSeries("resting", { release_schedule: "Fri 09:00", on_hiatus: true });
		const episode = await create("episodes", { title: "Only one", series: "alpha" }, "only-one");
		await schedule(episode.id, new Date("2099-01-05T09:00:00.000Z"));

		await check();
		await check();
		const sent = (await host.inspect.email()) as Array<{
			to: string;
			subject: string;
			text: string;
		}>;
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			to: "owner@example.com",
			subject: "Alpha has 1 entry scheduled",
		});

		const overview = await route("overview");
		expect(overview.body.buffers).toEqual([
			expect.objectContaining({ series: "alpha", scheduled: 1, low: true }),
			expect.objectContaining({ series: "resting", onHiatus: true, low: false }),
		]);
	});

	it("schedules the hourly check", async () => {
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("buffer-check");
	});
});

describe("newly opened early access (gated/opened)", () => {
	type Opened = {
		ok: boolean;
		items: Array<{ slug: string; openAt: string; tier: string | null; title: string | null }>;
		cursor: string | null;
		since: string;
		until: string;
		error?: string;
	};
	async function opened(body: Record<string, unknown>) {
		return (await route("gated/opened", body)).body as Opened;
	}
	const iso = (time: number) => new Date(time).toISOString();

	/** Moves a stored window's open time, to test the range exactly. */
	async function setOpenAt(id: string, openAt: string) {
		const key = `episodes:${id}`;
		const window = await host.inspect.storage.get<Record<string, unknown>>("windows", key);
		await host.fixtures.plugin.storage("windows", key, { ...window, openAt });
	}

	it("lists entries scheduled with early access already started, and not ones still waiting", async () => {
		await publishSeries("alpha", { early_access_days: 3, early_access_tier: "supporter" });
		const before = Date.now();
		const now = await create("episodes", { title: "Open now", series: "alpha" }, "open-now");
		const waiting = await create("episodes", { title: "Waiting", series: "alpha" }, "waiting");
		// Early access started a day ago (3 days before a release in 2 days).
		await schedule(now.id, new Date(Date.now() + 2 * DAY));
		await schedule(waiting.id, new Date(Date.now() + 10 * DAY));

		const result = await opened({ since: iso(before - 1000), until: iso(Date.now()) });
		expect(result.ok).toBe(true);
		expect(result.items).toEqual([
			expect.objectContaining({ slug: "open-now", title: "Open now", tier: "supporter" }),
		]);
		// Opened when it was scheduled, not a day ago when its early access began.
		expect(Date.parse(result.items[0]?.openAt ?? "")).toBeGreaterThanOrEqual(before);
		expect(result.items[0]).not.toHaveProperty("data");
		expect(result.cursor).toBeNull();
	});

	it("keeps an open entry's open time when it is edited", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const episode = await create("episodes", { title: "Draft title", series: "alpha" }, "edited");
		await schedule(episode.id, new Date(Date.now() + DAY));
		const key = `episodes:${episode.id}`;
		const first = await host.inspect.storage.get<{ openAt: string }>("windows", key);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await edit(episode.id, { title: "Final title", series: "alpha" });
		const second = await host.inspect.storage.get<{ openAt: string; title: string }>(
			"windows",
			key,
		);
		expect(second?.openAt).toBe(first?.openAt);
		expect(second?.title).toBe("Final title");
	});

	it("reads (since, until] in open-time order, a page at a time", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const base = Date.now() - 60 * 60_000;
		const ids: string[] = [];
		for (const n of [1, 2, 3]) {
			const item = await create("episodes", { title: `Part ${n}`, series: "alpha" }, `part-${n}`);
			await schedule(item.id, new Date(Date.now() + DAY));
			ids.push(item.id);
		}
		for (const [i, id] of ids.entries()) await setOpenAt(id, iso(base + (i + 1) * 60_000));
		const t = (minutes: number) => iso(base + minutes * 60_000);

		// `since` is exclusive and `until` inclusive.
		const all = await opened({ since: t(1), until: t(3) });
		expect(all.items.map((item) => item.slug)).toEqual(["part-2", "part-3"]);

		const first = await opened({ since: t(0), until: t(3), limit: 2 });
		expect(first.items.map((item) => item.slug)).toEqual(["part-1", "part-2"]);
		expect(first.cursor).toEqual(expect.any(String));
		const second = await opened({ since: t(0), until: t(3), limit: 2, cursor: first.cursor });
		expect(second.items.map((item) => item.slug)).toEqual(["part-3"]);
		expect(second.cursor).toBeNull();

		expect(await opened({ since: t(3), until: t(9) })).toMatchObject({ ok: true, items: [] });
	});

	it("reads up to a minute ago by default, and never past now", async () => {
		const result = await opened({ since: iso(Date.now() - DAY) });
		expect(Date.now() - Date.parse(result.until)).toBeGreaterThanOrEqual(59_000);
		const future = await opened({ since: iso(Date.now() - DAY), until: iso(Date.now() + DAY) });
		expect(Date.parse(future.until)).toBeLessThanOrEqual(Date.now());
	});

	it("leaves out entries released or trashed since, even if their window is stale", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const before = Date.now();
		const released = await create("episodes", { title: "Released", series: "alpha" }, "released");
		const trashed = await create("episodes", { title: "Trashed", series: "alpha" }, "trashed");
		await schedule(released.id, new Date(Date.now() + DAY));
		await schedule(trashed.id, new Date(Date.now() + DAY));
		const stale = await host.inspect.storage.get<Record<string, unknown>>(
			"windows",
			`episodes:${released.id}`,
		);

		unwrap(await host.actions.content.publish("episodes", released.id));
		await host.actions.content.trash("episodes", trashed.id);
		await host.waitForDeferredTasks();
		// As if the publish hook had failed: the stored window still says early.
		await host.fixtures.plugin.storage("windows", `episodes:${released.id}`, stale);

		const result = await opened({ since: iso(before - 1000), until: iso(Date.now()) });
		expect(result.items).toEqual([]);
	});

	it("refuses a missing or malformed range or cursor", async () => {
		expect(await opened({})).toEqual({ ok: false, error: "invalid-since" });
		expect(await opened({ since: "yesterday" })).toEqual({ ok: false, error: "invalid-since" });
		expect(await opened({ since: iso(0), until: "soon" })).toEqual({
			ok: false,
			error: "invalid-until",
		});
		expect(await opened({ since: iso(0), cursor: "not-a-cursor" })).toEqual({
			ok: false,
			error: "invalid-cursor",
		});
	});

	it("is hub-only", async () => {
		const reader = await host.actions.routes.request("gated/opened", {
			method: "POST",
			body: { since: iso(0) },
			headers: { "X-EmDash-Request": "1" },
			user: {
				id: "reader",
				email: "reader@example.com",
				name: null,
				role: 10,
				createdAt: new Date(0).toISOString(),
			},
		});
		expect(reader.status).toBe(403);
	});
});

describe("the /astro helpers on the plugin", () => {
	/** An `Astro`-like object whose hub calls go to the plugin's routes, as the site's would. */
	function site() {
		return {
			locals: {
				emdash: {
					handlePluginApiRoute: async (
						_pluginId: string,
						_method: string,
						path: string,
						request: Request,
					) => {
						const response = await route(path.slice(1), await request.json());
						return { success: response.status === 200, data: response.body };
					},
				},
			},
		};
	}
	const yes = () => true;
	const no = () => false;
	const query = (slug: string, canRead: () => boolean) => ({
		collection: "episodes",
		slug,
		canRead,
	});

	it("names an entry only to readers the access check lets in", async () => {
		await publishSeries("alpha", { early_access_days: 3, early_access_tier: "supporter" });
		const open = await create("episodes", { title: "Open Canary", series: "alpha" }, "open-one");
		const later = await create("episodes", { title: "Later Canary", series: "alpha" }, "later-one");
		const bonus = await create(
			"episodes",
			{ title: "Bonus Canary", series: "alpha", members_only: true },
			"bonus-one",
		);
		const releaseAt = new Date(Date.now() + DAY);
		await schedule(open.id, releaseAt);
		await schedule(later.id, new Date(Date.now() + 10 * DAY));
		await edit(bonus.id, { title: "Bonus Canary", series: "alpha", members_only: true });

		const astro = site();
		const readable = await getEarlyEntry(astro, query("open-one", yes));
		expect(readable).toMatchObject({
			state: "open",
			slug: "open-one",
			title: "Open Canary",
			tier: "supporter",
			releaseAt: releaseAt.toISOString(),
			data: { title: "Open Canary" },
		});

		// Refused, not open yet, or no such entry: one answer, so a guessed
		// slug can't confirm that an unpublished entry exists (R-22).
		const locked = await getEarlyEntry(astro, query("open-one", no));
		const lockedBonus = await getEarlyEntry(astro, query("bonus-one", no));
		const notYet = await getEarlyEntry(astro, query("later-one", yes));
		const nothing = await getEarlyEntry(astro, query("nothing", yes));
		for (const result of [locked, lockedBonus, notYet, nothing]) {
			expect(result).toEqual({ state: "locked" });
		}

		// The list: titles for what the check lets in, counts for the rest.
		const supporter = await listEarlyAccess(astro, {
			collection: "episodes",
			canRead: (tier, entry) => tier === "supporter" && entry.kind === "early",
		});
		expect(supporter.map((item) => item.state)).toEqual(["open", "locked"]);
		expect(supporter[0]).toMatchObject({ slug: "open-one", title: "Open Canary" });
		expect(JSON.stringify(supporter[1])).not.toMatch(/Canary|-one/);
		const nobody = await listEarlyAccess(astro, { collection: "episodes", canRead: no });
		expect(nobody).toHaveLength(2);
		expect(JSON.stringify(nobody)).not.toMatch(/Canary|-one/);

		// Released: the old link leads to the public page.
		unwrap(await host.actions.content.publish("episodes", open.id));
		await host.waitForDeferredTasks();
		expect(await getEarlyEntry(astro, query("open-one", no))).toEqual({
			state: "released",
			url: "https://example.com/episodes/open-one",
		});
	});
});

describe("review fixes on the real host (F5)", () => {
	const iso = (time: number) => new Date(time).toISOString();

	it("reads a series' scheduled entries by series and release time (R-11)", async () => {
		await publishSeries("alpha", { release_schedule: "daily 09:00 UTC" });
		await publishSeries("beta", { release_schedule: "daily 10:00 UTC" });
		// alpha's entry is the oldest row; beta's come after it, some sooner.
		const taken = await create("episodes", { title: "Alpha one", series: "alpha" }, "alpha-one");
		await schedule(taken.id, new Date("2030-01-02T09:00:00.000Z"));
		for (let i = 0; i < 6; i++) {
			const other = await create("episodes", { title: `Beta ${i}`, series: "beta" }, `beta-${i}`);
			await schedule(other.id, new Date(Date.parse("2030-01-01T10:00:00.000Z") + i * DAY));
		}
		const reserve = await route("slots/reserve", {
			collection: "episodes",
			series: "alpha",
			count: 2,
			after: "2030-01-01T00:00:00.000Z",
		});
		expect(reserve.body).toMatchObject({
			ok: true,
			complete: true,
			slots: ["2030-01-01T09:00:00.000Z", "2030-01-03T09:00:00.000Z"],
		});
		const status = await host.actions.routes.request("status", {
			method: "GET",
			url: "http://localhost/_emdash/api/plugins/mm-releases/status?series=alpha",
		});
		expect(((await status.json()) as { data: unknown }).data).toMatchObject({
			found: true,
			nextRelease: "2030-01-02T09:00:00.000Z",
		});
	});

	it("reads soonest first where the series field isn't indexed (R-11)", async () => {
		await host.fixtures.collection({
			slug: "chapters",
			label: "Chapters",
			fields: [
				{ slug: "title", label: "Title", type: "string" },
				{ slug: "series", label: "Series", type: "string" },
				{ slug: "early_access_at", label: "Early access from", type: "datetime" },
			],
		});
		await publishSeries("alpha", { release_schedule: "daily 09:00 UTC" });
		const chapter = await create("chapters", { title: "C1", series: "alpha" }, "c1");
		unwrap(await host.actions.content.schedule("chapters", chapter.id, "2030-01-01T09:00:00.000Z"));
		await host.waitForDeferredTasks();
		const reserve = await route("slots/reserve", {
			collection: "chapters",
			series: "alpha",
			count: 1,
			after: "2030-01-01T00:00:00.000Z",
		});
		expect(reserve.body).toMatchObject({ ok: true, slots: ["2030-01-02T09:00:00.000Z"] });
	});

	it("doesn't confirm an unpublished series through the status route (R-21)", async () => {
		await publishSeries("alpha", { release_schedule: "Mon 09:00" });
		const open = await create("episodes", { title: "Public", series: "alpha" }, "public-one");
		await schedule(open.id, new Date("2099-03-01T09:00:00.000Z"));
		const secret = await create("episodes", { title: "Secret", series: "secret" }, "secret-one");
		await schedule(secret.id, new Date("2099-01-01T09:00:00.000Z"));
		const status = async (query: string) => {
			const response = await host.actions.routes.request("status", {
				method: "GET",
				url: `http://localhost/_emdash/api/plugins/mm-releases/status${query}`,
			});
			return ((await response.json()) as { data: unknown }).data;
		};
		expect(await status("?series=secret")).toEqual({ series: "secret", found: false });
		// The site-wide countdown counts only published series' entries.
		expect(await status("")).toMatchObject({ nextRelease: "2099-03-01T09:00:00.000Z" });
	});

	it("lists the newest first, with the time each opened, kept through edits (R-20, R-24)", async () => {
		await publishSeries("alpha", { early_access_days: 3 });
		const first = await create("episodes", { title: "First", series: "alpha" }, "first");
		await edit(first.id, { title: "First", series: "alpha", members_only: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const second = await create("episodes", { title: "Second", series: "alpha" }, "second");
		await edit(second.id, { title: "Second", series: "alpha", members_only: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const early = await create("episodes", { title: "Early", series: "alpha" }, "early");
		await schedule(early.id, new Date(Date.now() + DAY));

		const list = async () =>
			(await route("gated/list", { collection: "episodes" })).body.items as Array<{
				slug: string;
				openAt: string;
			}>;
		const before = await list();
		expect(before.map((item) => item.slug)).toEqual(["early", "second", "first"]);
		for (const item of before) expect(Date.parse(item.openAt)).toBeLessThanOrEqual(Date.now());
		// Editing the oldest doesn't make it new.
		await edit(first.id, { title: "First, edited", series: "alpha", members_only: true });
		const after = await list();
		expect(after.map((item) => item.slug)).toEqual(["early", "second", "first"]);
		expect(after[2]?.openAt).toBe(before[2]?.openAt);
	});

	it("counts an entry as opened when it was scheduled if its early access had started (P88)", async () => {
		await publishSeries("alpha", { early_access_days: 7, early_access_tier: "supporter" });
		const opened = async (since: string, until?: string) =>
			(
				(await route("gated/opened", { since, ...(until ? { until } : {}) })).body.items as Array<{
					slug: string;
					openAt: string;
					earlyAccessAt: string;
				}>
			).map((item) => item.slug);

		// Scheduled before the supporter task's first run: it opened before the task started.
		const before = await create("episodes", { title: "Before", series: "alpha" }, "before");
		await schedule(before.id, new Date(Date.now() + 3 * DAY));
		await new Promise((resolve) => setTimeout(resolve, 5));
		// The first run records a watermark (notify: now minus a minute; here, now).
		const since = new Date().toISOString();

		// Scheduled three days out with seven days of early access: open since four days ago.
		const scheduledAt = Date.now();
		const open = await create("episodes", { title: "Open now", series: "alpha" }, "open-now");
		await schedule(open.id, new Date(Date.now() + 3 * DAY));
		const window = await host.inspect.storage.get<{ openAt: string; earlyAccessAt: string }>(
			"windows",
			`episodes:${open.id}`,
		);
		// Opened when it was stored, not at its early access four days ago.
		expect(Date.parse(window?.earlyAccessAt ?? "")).toBeLessThan(scheduledAt - 3 * DAY);
		expect(Date.parse(window?.openAt ?? "")).toBeGreaterThanOrEqual(scheduledAt);

		// A run within a minute reads up to a minute ago, so it isn't listed yet…
		expect(await opened(since)).toEqual([]);
		// …and the next run (from that run's `until`) lists it.
		expect(await opened(since, iso(Date.now()))).toEqual(["open-now"]);
		// A reschedule, a save or a rebuild doesn't open it again.
		await schedule(open.id, new Date(Date.now() + 4 * DAY));
		await edit(open.id, { title: "Open now, edited", series: "alpha" });
		await route("rebuild", {});
		expect(
			(await host.inspect.storage.get<{ openAt: string }>("windows", `episodes:${open.id}`))
				?.openAt,
		).toBe(window?.openAt);
	});
});
