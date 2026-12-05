import { describe, expect, expectTypeOf, it } from "vitest";
import {
	type EarlyAccessItem,
	type EarlyEntryResult,
	type GatedSummary,
	getEarlyEntry,
	listEarlyAccess,
} from "../astro/index.js";

/**
 * The `/astro` helpers against a fake hub: whatever the hub routes answer
 * (they're hub-only and may hold titles), a page only gets what an entry is
 * once the site's access check says yes.
 */

const SECRET = "Secret Title";
const SLUG = "secret-title";

/** A `gated/entry` or `gated/list` item as the hub returns it, title and slug included. */
const hubEntry = {
	kind: "early",
	collection: "episodes",
	id: "e1",
	slug: SLUG,
	series: "alpha",
	title: SECRET,
	tier: "supporter",
	earlyAccessAt: "2030-01-01T00:00:00.000Z",
	releaseAt: "2030-01-04T00:00:00.000Z",
	// A field a later plugin version might add: never passed on without access.
	extra: SECRET,
};

const summary: GatedSummary = {
	kind: "early",
	collection: "episodes",
	id: "e1",
	series: "alpha",
	tier: "supporter",
	earlyAccessAt: "2030-01-01T00:00:00.000Z",
	releaseAt: "2030-01-04T00:00:00.000Z",
};

/** An `Astro`-like object whose hub answers `answer` (or fails), recording the calls. */
function fakeAstro(answer: unknown, success = true) {
	const calls: Array<{ path: string; body: unknown }> = [];
	const astro = {
		locals: {
			emdash: {
				handlePluginApiRoute: async (
					_pluginId: string,
					_method: string,
					path: string,
					request: Request,
				) => {
					calls.push({ path, body: await request.json() });
					return { success, data: answer };
				},
			},
		},
	};
	return { astro, calls };
}

const yes = () => true;
const no = () => false;

describe("getEarlyEntry", () => {
	it("hands over the title, slug and fields only when the access check says yes", async () => {
		const { astro } = fakeAstro({ state: "open", ...hubEntry, data: { title: SECRET } });
		expect(
			await getEarlyEntry(astro, { collection: "episodes", slug: SLUG, canRead: yes }),
		).toEqual({
			state: "open",
			...summary,
			slug: SLUG,
			title: SECRET,
			data: { title: SECRET },
		});
	});

	it("says nothing about what a locked entry is", async () => {
		const { astro } = fakeAstro({ state: "open", ...hubEntry, data: { title: SECRET } });
		let checked: unknown;
		const result = await getEarlyEntry(astro, {
			collection: "episodes",
			slug: SLUG,
			canRead: (tier, entry) => {
				checked = { tier, entry };
				return false;
			},
		});
		expect(result).toEqual({ state: "locked", ...summary });
		expect(JSON.stringify(result)).not.toContain("ecret");
		// The access check gets the summary, not the title.
		expect(checked).toEqual({ tier: "supporter", entry: summary });

		// A JavaScript caller that leaves the check out gets the locked state.
		const unchecked = await getEarlyEntry(astro, {
			collection: "episodes",
			slug: SLUG,
		} as unknown as Parameters<typeof getEarlyEntry>[1]);
		expect(unchecked).toEqual({ state: "locked", ...summary });
	});

	it("says nothing about what an entry not open yet is, whatever the hub sends", async () => {
		const { astro } = fakeAstro({ state: "not-yet", ...hubEntry, data: { title: SECRET } });
		let called = false;
		const result = await getEarlyEntry(astro, {
			collection: "episodes",
			id: "e1",
			canRead: () => {
				called = true;
				return true;
			},
		});
		expect(result).toEqual({ state: "not-yet", ...summary });
		expect(JSON.stringify(result)).not.toContain("ecret");
		expect(called).toBe(false);
	});

	it("passes on released, not-found and unavailable", async () => {
		const released = fakeAstro({ state: "released", url: "/episodes/out", title: SECRET });
		expect(await getEarlyEntry(released.astro, { collection: "episodes", canRead: yes })).toEqual({
			state: "released",
			url: "/episodes/out",
		});
		const missing = fakeAstro({ state: "not-found", title: SECRET });
		expect(await getEarlyEntry(missing.astro, { collection: "episodes", canRead: yes })).toEqual({
			state: "not-found",
		});
		const failed = fakeAstro(null, false);
		expect(await getEarlyEntry(failed.astro, { collection: "episodes", canRead: yes })).toEqual({
			state: "unavailable",
		});
		const odd = fakeAstro({ state: "something-new", ...hubEntry });
		expect(await getEarlyEntry(odd.astro, { collection: "episodes", canRead: yes })).toEqual({
			state: "unavailable",
		});
	});

	it("asks the hub by slug or id", async () => {
		const { astro, calls } = fakeAstro({ state: "not-found" });
		await getEarlyEntry(astro, { collection: "episodes", slug: SLUG, canRead: yes });
		await getEarlyEntry(astro, { collection: "episodes", id: "e1", canRead: yes });
		expect(calls).toEqual([
			{ path: "/gated/entry", body: { collection: "episodes", slug: SLUG } },
			{ path: "/gated/entry", body: { collection: "episodes", id: "e1" } },
		]);
	});

	it("makes reading the title without access a type error", () => {
		type Locked = Extract<EarlyEntryResult, { state: "locked" }>;
		type NotYet = Extract<EarlyEntryResult, { state: "not-yet" }>;
		type Open = Extract<EarlyEntryResult, { state: "open" }>;
		expectTypeOf<Locked>().not.toHaveProperty("title");
		expectTypeOf<Locked>().not.toHaveProperty("slug");
		expectTypeOf<Locked>().not.toHaveProperty("data");
		expectTypeOf<NotYet>().not.toHaveProperty("title");
		expectTypeOf<Open>().toHaveProperty("title").toEqualTypeOf<string | null>();

		const titleOf = (result: EarlyEntryResult): string | null => {
			if (result.state === "locked" || result.state === "not-yet") {
				// @ts-expect-error: no title without access.
				return result.title;
			}
			if (result.state === "open") return result.title;
			// @ts-expect-error: nor before the state is known.
			return result.title;
		};
		expect(titleOf({ state: "locked", ...summary })).toBeUndefined();
	});
});

describe("listEarlyAccess", () => {
	const members = { ...hubEntry, kind: "members", id: "e2", slug: "bonus", title: "Bonus" };
	const items = [hubEntry, { ...members, tier: "gold", earlyAccessAt: null, releaseAt: null }];

	it("names only the entries the access check lets in", async () => {
		const { astro, calls } = fakeAstro({ items });
		const canRead = (tier: string | null) => tier === "gold";
		const result = await listEarlyAccess(astro, { collection: "episodes", limit: 5, canRead });
		expect(result).toEqual([
			{ state: "locked", ...summary },
			{
				state: "open",
				kind: "members",
				collection: "episodes",
				id: "e2",
				series: "alpha",
				tier: "gold",
				earlyAccessAt: null,
				releaseAt: null,
				slug: "bonus",
				title: "Bonus",
			},
		]);
		expect(JSON.stringify(result)).not.toContain("ecret");
		// The check stays on the site; the hub gets the filter only.
		expect(calls).toEqual([{ path: "/gated/list", body: { collection: "episodes", limit: 5 } }]);
	});

	it("names none without an access check", async () => {
		const { astro } = fakeAstro({ items });
		const counted = await listEarlyAccess(astro, { canRead: no });
		expect(counted.map((item) => item.state)).toEqual(["locked", "locked"]);
		// A JavaScript caller that leaves the check out gets no titles either.
		const unchecked = await listEarlyAccess(
			astro,
			{} as unknown as Parameters<typeof listEarlyAccess>[1],
		);
		expect(unchecked.map((item) => item.state)).toEqual(["locked", "locked"]);
		expect(JSON.stringify(unchecked)).not.toContain("ecret");
		expect(JSON.stringify(unchecked)).not.toContain("Bonus");
	});

	it("is empty when the plugin can't be reached", async () => {
		const { astro } = fakeAstro(null, false);
		expect(await listEarlyAccess(astro, { canRead: yes })).toEqual([]);
	});

	it("makes reading a locked item's title a type error", () => {
		type LockedItem = Extract<EarlyAccessItem, { state: "locked" }>;
		expectTypeOf<LockedItem>().not.toHaveProperty("title");
		expectTypeOf<LockedItem>().not.toHaveProperty("slug");
		const names = (list: EarlyAccessItem[]) =>
			list.map((item) => {
				if (item.state === "open") return item.title;
				// @ts-expect-error: no title without access.
				return item.title;
			});
		expect(names([{ state: "locked", ...summary }])).toEqual([undefined]);
	});
});
