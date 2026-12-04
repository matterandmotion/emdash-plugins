import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearGuest, GUEST_KEY, GUEST_LIMITS, mergeGuest, readGuest } from "../browser/index.js";

/**
 * The browser script's guest storage and merge loop, with a fake
 * localStorage and fetch (the buttons themselves are checked in a browser
 * against the demo site).
 */

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown[]> };

const store = new Map<string, string>();
let calls: Call[] = [];
let answer: (body: Record<string, unknown[]>, call: number) => { status: number; data?: unknown };

beforeEach(() => {
	store.clear();
	calls = [];
	(globalThis as { window?: unknown }).window = {
		localStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
			removeItem: (key: string) => store.delete(key),
		},
	};
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as Record<string, unknown[]>;
		calls.push({ url, headers: init.headers as Record<string, string>, body });
		const { status, data } = answer(body, calls.length);
		return new Response(JSON.stringify(data === undefined ? {} : { data }), { status });
	}) as typeof fetch;
});

afterEach(() => {
	delete (globalThis as { window?: unknown }).window;
});

function save(data: unknown) {
	store.set(GUEST_KEY, JSON.stringify(data));
}

const at = "2026-12-01T00:00:00.000Z";
const bookmark = (id: string) => ({ collection: "chapters", id, at });

describe("guest storage", () => {
	it("reads only well-formed version 1 data", () => {
		expect(readGuest()).toEqual({ v: 1, bookmarks: [], progress: [], follows: [] });
		store.set(GUEST_KEY, "{not json");
		expect(readGuest().bookmarks).toEqual([]);
		save({ v: 2, bookmarks: [bookmark("a")] });
		expect(readGuest().bookmarks).toEqual([]);
		save({
			v: 1,
			bookmarks: [bookmark("a"), { collection: "chapters" }, null, { collection: "x", id: "b" }],
			progress: [{ collection: "chapters", id: "a", series: "s", position: "2", at: "nope" }],
			follows: [{ collection: "chapters", series: "s" }, { series: "s" }],
		});
		const data = readGuest();
		expect(data.bookmarks.map((item) => item.id)).toEqual(["a", "b"]);
		expect(data.progress[0]).toMatchObject({ series: "s", position: null });
		expect(typeof data.progress[0]?.at).toBe("string");
		expect(data.follows).toHaveLength(1);
	});

	it("keeps at most the guest limits", () => {
		save({
			v: 1,
			bookmarks: Array.from({ length: GUEST_LIMITS.bookmarks + 5 }, (_, i) => bookmark(`e${i}`)),
		});
		expect(readGuest().bookmarks).toHaveLength(GUEST_LIMITS.bookmarks);
		clearGuest();
		expect(store.has(GUEST_KEY)).toBe(false);
	});
});

describe("merge after sign-in", () => {
	it("sends small batches with the CSRF header and clears what was merged", async () => {
		save({
			v: 1,
			bookmarks: Array.from({ length: 8 }, (_, i) => bookmark(`e${i}`)),
			follows: [{ collection: "chapters", series: "s", at }],
		});
		answer = (body) => ({
			status: 200,
			data: {
				ok: true,
				merged: {
					bookmarks: body.bookmarks?.length ?? 0,
					progress: 0,
					follows: body.follows?.length ?? 0,
				},
				unchanged: 0,
				skipped: [],
			},
		});
		const result = await mergeGuest({ endpoint: "/x" });
		expect(calls.map((call) => call.url)).toEqual(["/x/merge", "/x/merge"]);
		expect(calls[0]?.headers["X-EmDash-Request"]).toBe("1");
		expect(calls.map((call) => Object.values(call.body).flat().length)).toEqual([6, 3]);
		expect(result).toEqual({ merged: { bookmarks: 8, progress: 0, follows: 1 }, skipped: [] });
		expect(store.has(GUEST_KEY)).toBe(false);
	});

	it("keeps items the account was too busy to take, and drops refused ones", async () => {
		save({ v: 1, bookmarks: [bookmark("a"), bookmark("b"), bookmark("c")] });
		answer = () => ({
			status: 200,
			data: {
				ok: true,
				merged: { bookmarks: 1, progress: 0, follows: 0 },
				unchanged: 0,
				skipped: [
					{ kind: "bookmarks", index: 1, reason: "busy" },
					{ kind: "bookmarks", index: 2, reason: "not-found" },
				],
			},
		});
		const result = await mergeGuest();
		expect(calls).toHaveLength(1);
		expect(result?.skipped).toEqual([{ kind: "bookmarks", index: 2, reason: "not-found" }]);
		expect(readGuest().bookmarks.map((item) => item.id)).toEqual(["b"]);
	});

	it("leaves guest data alone when signed out or when the request fails", async () => {
		save({ v: 1, bookmarks: [bookmark("a")] });
		answer = () => ({ status: 401 });
		expect(await mergeGuest()).toBeNull();
		answer = () => ({ status: 503 });
		expect(await mergeGuest()).toEqual({
			merged: { bookmarks: 0, progress: 0, follows: 0 },
			skipped: [],
		});
		expect(readGuest().bookmarks).toHaveLength(1);
	});
});
