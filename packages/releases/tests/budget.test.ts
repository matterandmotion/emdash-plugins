import { afterAll, describe, expect, it } from "vitest";
import { CALL_LIMIT, SPARE_CALLS } from "../src/meter.js";
import { DAY, type Entry, eventOf, hook, run, type World, world } from "./world.js";

/**
 * Bridge-call budgets (review R-23) and the scale findings R-8 to R-11, R-20
 * and R-21, against the counting context in `world.ts`: every route, hook and
 * cron task in its worst case stays within 30 calls (28, keeping two spare),
 * and a handler cut short at any call leaves nothing a retry can't fix.
 */

const BUDGET = CALL_LIMIT - SPARE_CALLS;
/** The most calls measured per handler and case, printed at the end for the record. */
const measured = new Map<string, number>();
function within(name: string, calls: number, budget = BUDGET) {
	measured.set(name, Math.max(measured.get(name) ?? 0, calls));
	expect(calls, name).toBeLessThanOrEqual(budget);
}
afterAll(() => {
	console.log(
		[...measured].map(([name, calls]) => `${String(calls).padStart(3)}  ${name}`).join("\n"),
	);
});

const windowsOf = (w: World) =>
	new Map([...w.docs("windows")].map(([id, doc]) => [id, doc as Record<string, unknown>]));
const iso = (time: number) => new Date(time).toISOString();

/** Runs `rebuild` until it says it's done; returns how many calls that took. */
async function rebuildAll(w: World) {
	let next: unknown = null;
	let calls = 0;
	for (let round = 0; round < 50; round++) {
		const r = await run<{ next: unknown }>(w, "rebuild", next ? { next } : {});
		within("rebuild", r.calls);
		calls += 1;
		next = r.result.next;
		if (!next) return calls;
	}
	throw new Error("rebuild never finished");
}

describe("rebuild (R-8)", () => {
	it("stays within budget, however many entries and series", async () => {
		const w = world();
		for (let i = 0; i < 40; i++) w.series(`s${i}`, { early_access_days: 3 });
		for (let i = 0; i < 30; i++) w.scheduled(`e${i}`, `s${i % 40}`, Date.now() + (10 + i) * DAY);
		const first = await run<{ done: number }>(w, "rebuild", {});
		within("rebuild, first call", first.calls);
		expect(first.result.done).toBeGreaterThanOrEqual(6);
		await rebuildAll(w);
		expect([...windowsOf(w).values()].filter((x) => x.kind === "early")).toHaveLength(30);
	});

	it("stays within budget when entries name series published since (no hooks)", async () => {
		const w = world();
		for (let i = 0; i < 12; i++) w.series(`s${i}`, { early_access_days: 3 });
		await rebuildAll(w);
		// Twelve more series published by a seed or import, and entries naming six of them.
		for (let i = 12; i < 24; i++) w.series(`s${i}`, { early_access_days: 3 });
		for (let i = 0; i < 6; i++) w.scheduled(`e${i}`, `s${12 + i}`, Date.now() + (10 + i) * DAY);
		const r = await run<{ done: number; next: unknown }>(w, "rebuild", {});
		within("rebuild, entries of series new to the cache", r.calls);
		expect(r.result).toMatchObject({ done: 6, next: null });
		expect([...windowsOf(w).values()].filter((x) => x.kind === "early")).toHaveLength(6);
	});

	/** Nine entries, one with a date an editor typed. */
	function site(days: number) {
		const w = world();
		w.series("alpha", { early_access_days: days, early_access_tier: "supporter" });
		const base = Date.now() + 10 * DAY;
		const entries: Entry[] = [];
		for (let i = 0; i < 9; i++) entries.push(w.scheduled(`e${i}`, "alpha", base + i * DAY));
		const typed = iso(base - 2 * DAY);
		const editor = entries[1] as Entry;
		editor.data.early_access_at = typed;
		(editor.revision as Record<string, unknown>).early_access_at = typed;
		return { w, entries, typed };
	}

	/** Every entry's early_access_at and window agree, and only the plugin's value is marked as its own. */
	function expectConsistent(w: World, entries: Entry[], typed: string, days: number) {
		const windows = windowsOf(w);
		for (const entry of entries) {
			const window = windows.get(`episodes:${entry.id}`);
			const value = entry.revision?.early_access_at;
			if (entry.id === "e1") {
				expect(value).toBe(typed);
				expect(window).toMatchObject({ earlyAccessAt: typed, computed: null });
				continue;
			}
			const expected = iso(Date.parse(entry.scheduledAt as string) - days * DAY);
			expect(value, entry.id).toBe(expected);
			expect(window, entry.id).toMatchObject({ earlyAccessAt: expected, computed: expected });
		}
	}

	it("recomputes every date after a call cut short at any step", async () => {
		const full = site(3);
		const calls = (await run(full.w, "rebuild", {})).calls;
		expect(calls).toBeGreaterThan(10);
		for (let cut = 0; cut < calls; cut++) {
			const { w, entries, typed } = site(3);
			await expect(run(w, "rebuild", {}, cut), `cut after ${cut} calls`).rejects.toThrow(
				/over the limit/,
			);
			await rebuildAll(w);
			expectConsistent(w, entries, typed, 3);
		}
	});

	it("moves its own dates when the series' days change, even when cut short (the README's case)", async () => {
		const probe = site(3);
		await rebuildAll(probe.w);
		probe.w.series("alpha", { early_access_days: 5, early_access_tier: "supporter" });
		const calls = (await run(probe.w, "rebuild", {})).calls;
		for (let cut = 0; cut < calls; cut++) {
			const { w, entries, typed } = site(3);
			await rebuildAll(w);
			w.series("alpha", { early_access_days: 5, early_access_tier: "supporter" });
			await expect(run(w, "rebuild", {}, cut), `cut after ${cut} calls`).rejects.toThrow(
				/over the limit/,
			);
			await rebuildAll(w);
			expectConsistent(w, entries, typed, 5);
			// A reschedule still recomputes the plugin's own date (it was stuck before).
			const moved = entries[3] as Entry;
			moved.scheduledAt = iso(Date.parse(moved.scheduledAt as string) + 21 * DAY);
			await hook(w, "content:afterSchedule", eventOf(moved));
			expect(moved.revision?.early_access_at).toBe(
				iso(Date.parse(moved.scheduledAt as string) - 5 * DAY),
			);
		}
	});
});

describe("buffer-check (R-9)", () => {
	const settings = { alertEmail: "owner@example.com", bufferThreshold: 2 };

	function lowSite(count: number, options: { settings?: Record<string, unknown> } = {}) {
		const w = world({ settings: options.settings ?? settings });
		for (let i = 0; i < count; i++) {
			const slug = `s${String(i).padStart(2, "0")}`;
			w.series(slug, { release_schedule: "Mon 09:00" });
			w.scheduled(`e${i}`, slug, Date.now() + DAY);
		}
		return w;
	}

	it("sends one digest a run, and every low series is alerted once a day", async () => {
		const w = lowSite(40);
		const alerted = new Set<string>();
		for (let runs = 0; runs < 10; runs++) {
			const { calls } = await hook(w, "cron", { name: "buffer-check" });
			within("buffer-check, 40 low series", calls);
		}
		for (const email of w.emails) {
			for (const match of email.text.matchAll(/^- (s\d+) /gm)) {
				expect(alerted.has(match[1] as string), `${match[1]} alerted twice`).toBe(false);
				alerted.add(match[1] as string);
			}
		}
		expect(alerted.size).toBe(40);
		// Fewer emails than series, and none once everyone was alerted.
		expect(w.emails.length).toBeLessThan(10);
		const sent = w.emails.length;
		await hook(w, "cron", { name: "buffer-check" });
		expect(w.emails).toHaveLength(sent);
		// One KV document for the alert marks.
		expect([...w.kv.keys()].filter((key) => key.startsWith("alert:"))).toEqual([]);
	});

	it("logs one line without an alert address", async () => {
		const w = lowSite(25, { settings: { bufferThreshold: 2 } });
		const { calls } = await hook(w, "cron", { name: "buffer-check" });
		within("buffer-check, 25 low series, no address", calls);
		expect(w.logs).toHaveLength(1);
		expect(w.logs[0]).toMatch(/^Running low: s00 \(1 scheduled\), s01/);
	});

	it("counts a series by its own entries however many others are queued (R-11)", async () => {
		const w = world({ settings });
		w.series("alpha", { release_schedule: "Mon 09:00" });
		w.series("beta", { release_schedule: "Tue 09:00" });
		// alpha's three entries are the oldest rows; 600 of beta's come after.
		for (let i = 0; i < 3; i++) w.scheduled(`a${i}`, "alpha", Date.now() + (i + 1) * DAY);
		for (let i = 0; i < 600; i++) w.scheduled(`b${i}`, "beta", Date.now() + (i + 1) * 3_600_000);
		const { calls } = await hook(w, "cron", { name: "buffer-check" });
		within("buffer-check, 603 scheduled", calls);
		expect(w.emails).toEqual([]);
		const overview = await run<{ buffers: Array<Record<string, unknown>> }>(w, "overview");
		within("overview", overview.calls);
		expect(overview.result.buffers).toEqual([
			expect.objectContaining({ series: "alpha", scheduled: 3, counted: true, low: false }),
			expect.objectContaining({ series: "beta", scheduled: 100, counted: true, low: false }),
		]);
	});

	it("doesn't alert on a count it couldn't finish (series field not indexed)", async () => {
		const w = world({ settings, seriesIndexed: false });
		w.series("alpha", { release_schedule: "Mon 09:00" });
		w.series("beta", { release_schedule: "Tue 09:00" });
		// Soonest first, 2,500 of beta's come before alpha's: more than one call can read.
		for (let i = 0; i < 2500; i++) w.scheduled(`b${i}`, "beta", Date.now() + (i + 1) * 60_000);
		for (let i = 0; i < 3; i++) w.scheduled(`a${i}`, "alpha", Date.now() + (100 + i) * DAY);
		const { calls } = await hook(w, "cron", { name: "buffer-check" });
		within("buffer-check, unindexed, 2,503 scheduled", calls);
		expect(w.emails).toEqual([]);
	});
});

describe("slots/reserve (R-10, R-11)", () => {
	type Reserve = { ok: boolean; slots: string[]; token: string; complete: boolean };
	const ask = { collection: "episodes", series: "alpha", count: 12 };

	it("stays within budget over expired holds with 250 entries scheduled", async () => {
		const w = world();
		w.series("alpha", { release_schedule: "daily 09:00" });
		w.series("beta", { release_schedule: "daily 10:00" });
		for (let i = 0; i < 250; i++) w.scheduled(`b${i}`, "beta", Date.now() + (i + 1) * DAY);
		const first = await run<Reserve>(w, "slots/reserve", { ...ask, minutes: 5 });
		const expired = iso(Date.now() - 1000);
		for (const at of first.result.slots) {
			w.seedStore("slots", `episodes:alpha:${at}`, {
				collection: "episodes",
				series: "alpha",
				at,
				token: "old",
				reservedAt: expired,
				expiresAt: expired,
			});
		}
		const second = await run<Reserve>(w, "slots/reserve", ask);
		within("slots/reserve, 12 over expired holds, 250 scheduled", second.calls);
		expect(second.result).toMatchObject({ ok: true, complete: true });
		expect(second.result.slots).toEqual(first.result.slots);
	});

	it("stays within budget past more than 100 live holds, and says when it has fewer", async () => {
		const w = world();
		w.series("alpha", { release_schedule: "daily 09:00" });
		// 100 expired holds long ago, and 130 live ones on the next 130 days.
		const expired = iso(Date.now() - 1000);
		const live = iso(Date.now() + 3_600_000);
		for (let i = 0; i < 100; i++) {
			const at = iso(Date.now() - (400 - i) * DAY);
			w.seedStore("slots", `episodes:alpha:${at}`, {
				collection: "episodes",
				series: "alpha",
				at,
				token: "old",
				reservedAt: expired,
				expiresAt: expired,
			});
		}
		const probe = await run<Reserve>(w, "slots/reserve", { ...ask, count: 1 });
		await run(w, "slots/release", { token: probe.result.token });
		const firstSlot = Date.parse(probe.result.slots[0] as string);
		for (let i = 0; i < 130; i++) {
			const at = iso(firstSlot + i * DAY);
			w.seedStore("slots", `episodes:alpha:${at}`, {
				collection: "episodes",
				series: "alpha",
				at,
				token: "other",
				reservedAt: expired,
				expiresAt: live,
			});
		}
		const r = await run<Reserve>(w, "slots/reserve", ask);
		within("slots/reserve, 12 past 130 live holds", r.calls);
		expect(r.result.ok).toBe(true);
		expect(r.result.slots.every((at) => Date.parse(at) >= firstSlot + 130 * DAY)).toBe(true);
		expect(r.result.complete).toBe(r.result.slots.length === 12);
	});

	it("hands back the token for every hold written when a write fails midway", async () => {
		let writes = 0;
		const w = world({
			failStorage: (collection, method) =>
				collection === "slots" && method === "compareAndSet" && ++writes === 4,
		});
		w.series("alpha", { release_schedule: "daily 09:00" });
		const r = await run<Reserve>(w, "slots/reserve", ask);
		expect(r.result).toMatchObject({ ok: true, complete: false });
		expect(r.result.slots).toHaveLength(3);
		const held = [...w.docs("slots").values()];
		expect(held).toHaveLength(3);
		expect(held.every((hold) => hold.token === r.result.token)).toBe(true);
	});

	it("never offers a time a scheduled entry of the series uses, past 500 newer entries", async () => {
		for (const seriesIndexed of [true, false]) {
			const w = world({ seriesIndexed });
			w.series("alpha", { release_schedule: "daily 09:00" });
			const probe = await run<Reserve>(w, "slots/reserve", { ...ask, count: 1, minutes: 5 });
			await run(w, "slots/release", { token: probe.result.token });
			const first = probe.result.slots[0] as string;
			// alpha's entry at that time is the oldest row; 500 others come after it.
			w.scheduled("a0", "alpha", Date.parse(first));
			for (let i = 1; i <= 500; i++)
				w.scheduled(`o${i}`, `other${i % 5}`, Date.parse(first) + i * 3_600_000);
			const again = await run<Reserve>(w, "slots/reserve", { ...ask, count: 3 });
			within(`slots/reserve, 501 scheduled, indexed: ${seriesIndexed}`, again.calls);
			expect(again.result.slots).not.toContain(first);
			if (seriesIndexed) expect(again.result).toMatchObject({ complete: true });
			// Unindexed, it reads soonest first and offers only what it read past.
			for (const at of again.result.slots)
				expect(Date.parse(at)).toBeGreaterThan(Date.parse(first));
			const status = await run<{ nextRelease: string | null }>(w, "status", { series: "alpha" });
			within(`status, 501 scheduled, indexed: ${seriesIndexed}`, status.calls);
			expect(status.result.nextRelease).toBe(first);
		}
	});
});

describe("status (R-11, R-21)", () => {
	it("doesn't confirm an unpublished series or its next scheduled time", async () => {
		const w = world();
		w.series("public-one", { release_schedule: "Mon 09:00" });
		const publicAt = Date.now() + 9 * DAY;
		w.scheduled("p1", "public-one", publicAt);
		const secretAt = Date.now() + 5 * DAY;
		// An entry of a series that isn't published, scheduled by an editor (which looks the series up).
		const secret = w.scheduled("e1", "secret-project", secretAt);
		await hook(w, "content:afterSchedule", eventOf(secret));
		const answer = await run(w, "status", { series: "secret-project" });
		const random = await run(w, "status", { series: "no-such-series" });
		expect(answer.result).toEqual({ series: "secret-project", found: false });
		expect(random.result).toEqual({ series: "no-such-series", found: false });
		// The site-wide countdown leaves the secret series' entry out.
		const site = await run(w, "status", {});
		within("status, site-wide", site.calls);
		expect(site.result).toMatchObject({ found: true, nextRelease: iso(publicAt) });
		const published = await run(w, "status", { series: "public-one" });
		within("status, one series", published.calls);
		expect(published.result).toMatchObject({ found: true, nextRelease: iso(publicAt) });
	});

	it("says when it couldn't read far enough", async () => {
		const w = world({ seriesIndexed: false });
		w.series("alpha", { release_schedule: "Mon 09:00" });
		for (let i = 0; i < 2000; i++) w.scheduled(`b${i}`, "beta", Date.now() + (i + 1) * 60_000);
		w.scheduled("a0", "alpha", Date.now() + 30 * DAY);
		const r = await run(w, "status", { series: "alpha" });
		within("status, unindexed, 2,001 scheduled", r.calls);
		expect(r.result).toMatchObject({ found: true, nextRelease: null, incomplete: true });
	});
});

describe("gated/list (R-20)", () => {
	it("lists the newest members-only entries first, filtered in the query", async () => {
		const w = world();
		const now = Date.now();
		const members = (i: number, collection: string, series = "alpha") => ({
			kind: "members",
			collection,
			id: `m${i}`,
			slug: `members-${i}`,
			series,
			title: `Members post ${i}`,
			earlyAccessAt: null,
			releaseAt: null,
			tier: "supporter",
			computed: null,
			openAt: iso(now - (1000 - i) * 60_000),
			updatedAt: iso(now),
		});
		for (let i = 0; i < 30; i++) w.seedStore("windows", `episodes:m${i}`, members(i, "episodes"));
		// Newer entries elsewhere: another collection, another series.
		for (let i = 100; i < 250; i++) w.seedStore("windows", `pages:m${i}`, members(i, "pages"));
		for (let i = 300; i < 400; i++)
			w.seedStore("windows", `episodes:m${i}`, members(i, "episodes", "beta"));

		const list = await run<{ items: Array<{ title: string; openAt: string }> }>(w, "gated/list", {
			collection: "episodes",
			series: "alpha",
		});
		within("gated/list", list.calls);
		const titles = list.result.items.map((item) => item.title);
		expect(titles).toHaveLength(20);
		expect(titles[0]).toBe("Members post 29");
		expect(titles.at(-1)).toBe("Members post 10");
	});
});

describe("every other route and hook (R-23)", () => {
	/** A site at its caps: 20 open early entries, members-only drafts and slots. */
	async function busySite() {
		const w = world({ settings: { alertEmail: "owner@example.com" } });
		w.series("alpha", { early_access_days: 30, release_schedule: "Mon 09:00" });
		for (let i = 0; i < 25; i++) w.scheduled(`e${i}`, "alpha", Date.now() + (5 + i) * DAY);
		await rebuildAll(w);
		return w;
	}

	it("gated/opened at its 20-entry page", async () => {
		const w = await busySite();
		const r = await run<{ items: unknown[] }>(w, "gated/opened", {
			since: iso(Date.now() - 365 * DAY),
			until: iso(Date.now()),
			limit: 20,
		});
		expect(r.result.items).toHaveLength(20);
		within("gated/opened, 20 entries", r.calls);
	});

	it("overview, gated/list and gated/entry", async () => {
		const w = await busySite();
		within("overview", (await run(w, "overview")).calls);
		within("gated/list", (await run(w, "gated/list", {})).calls);
		within(
			"gated/entry, open",
			(await run(w, "gated/entry", { collection: "episodes", slug: "episode-e0" })).calls,
		);
		// Published since its window was stored: closes it and finds the public URL.
		const entry = w.content.get("episodes")?.get("e1") as Entry;
		entry.status = "published";
		within(
			"gated/entry, released",
			(await run(w, "gated/entry", { collection: "episodes", slug: "episode-e1" })).calls,
		);
	});

	it("slots/release, status and plugin:activate", async () => {
		const w = await busySite();
		const held = await run<{ token: string }>(w, "slots/reserve", {
			collection: "episodes",
			series: "alpha",
			count: 12,
		});
		within("slots/reserve, 12", held.calls);
		within("slots/release", (await run(w, "slots/release", { token: held.result.token })).calls);
		within("status, cached series", (await run(w, "status", { series: "alpha" })).calls);
		// An unknown series once a minute re-reads the series.
		w.kv.delete("state:series-reread-at");
		within("status, unknown series", (await run(w, "status", { series: "nobody" })).calls);
		within("plugin:activate", (await hook(w, "plugin:activate", {})).calls);
	});

	it("content hooks, with a series cache miss", async () => {
		const w = await busySite();
		w.kv.clear();
		const entry = w.scheduled("new", "alpha", Date.now() + 40 * DAY);
		for (const name of [
			"content:afterSchedule",
			"content:afterSave",
			"content:afterUnschedule",
			"content:afterRestore",
			"content:afterUnpublish",
		]) {
			w.kv.clear();
			within(name, (await hook(w, name, eventOf(entry))).calls);
		}
		within("content:afterPublish", (await hook(w, "content:afterPublish", eventOf(entry))).calls);
		const series = w.content.get("series")?.get("s-alpha") as Entry;
		within(
			"content:afterPublish, series",
			(await hook(w, "content:afterPublish", eventOf(series, "series"))).calls,
		);
		within(
			"content:afterDelete",
			(await hook(w, "content:afterDelete", { collection: "episodes", id: "new" })).calls,
		);
	});
});
