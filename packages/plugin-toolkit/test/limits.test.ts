import { describe, expect, it } from "vitest";
import { type LimitDoc, pruneExpired, withinLimit } from "../src/limits.js";
import type { TypedStore } from "../src/store.js";

/** Enough of a plugin storage collection for the limit helpers. */
function memoryStore() {
	const docs = new Map<string, LimitDoc>();
	const store = {
		async updateIf(
			id: string,
			args: { delta?: Record<string, { inc: number } | { dec: number }> },
		) {
			const doc = docs.get(id);
			if (!doc) return { applied: false as const };
			const delta = args.delta?.count;
			doc.count += delta && "inc" in delta ? delta.inc : 0;
			return { applied: true as const, data: { ...doc } };
		},
		async compareAndSet(id: string, _revision: string | null, data: LimitDoc) {
			if (docs.has(id)) return { applied: false };
			docs.set(id, { ...data });
			return { applied: true };
		},
		async query(options: { where?: { expiresAt?: { lt: number } } }) {
			const before = options.where?.expiresAt?.lt ?? Number.POSITIVE_INFINITY;
			const items = [...docs]
				.filter(([, doc]) => doc.expiresAt < before)
				.map(([id, data]) => ({ id, data }));
			return { items, hasMore: false };
		},
		async deleteMany(ids: string[]) {
			for (const id of ids) docs.delete(id);
			return ids.length;
		},
	};
	return { docs, store: store as unknown as TypedStore<LimitDoc> };
}

describe("withinLimit", () => {
	const now = Date.parse("2026-12-01T12:00:00Z");

	it("allows up to the limit per window", async () => {
		const { store } = memoryStore();
		const results = [];
		for (let i = 0; i < 4; i++) results.push(await withinLimit(store, "ip:x", 3, { now }));
		expect(results).toEqual([true, true, true, false]);
		expect(await withinLimit(store, "ip:y", 3, { now })).toBe(true);
	});

	it("starts again in the next window", async () => {
		const { store } = memoryStore();
		for (let i = 0; i < 3; i++) await withinLimit(store, "ip:x", 3, { now });
		expect(await withinLimit(store, "ip:x", 3, { now })).toBe(false);
		expect(await withinLimit(store, "ip:x", 3, { now: now + 60 * 60 * 1000 })).toBe(true);
		expect(await withinLimit(store, "ip:x", 1, { now: now + 60_000, windowMs: 60_000 })).toBe(true);
	});
});

describe("pruneExpired", () => {
	it("deletes windows two windows old", async () => {
		const { docs, store } = memoryStore();
		const now = Date.parse("2026-12-01T12:00:00Z");
		await withinLimit(store, "ip:x", 3, { now });
		expect(await pruneExpired(store, now + 60 * 60 * 1000)).toBe(0);
		expect(await pruneExpired(store, now + 2 * 60 * 60 * 1000 + 1)).toBe(1);
		expect(docs.size).toBe(0);
	});
});
