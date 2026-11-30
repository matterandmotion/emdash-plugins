import { describe, expect, it } from "vitest";
import { bumpCounterTo, type CounterStore, incrementCounter, once } from "../src/idempotency.js";

type Doc = Record<string, number>;
type Range = { gt?: number; gte?: number; lt?: number; lte?: number };

/**
 * In-memory stand-in for an EmDash plugin storage collection. Each operation is
 * atomic (as single SQL statements are) and yields before running, so concurrent
 * callers interleave between operations the way real requests do.
 */
class MemoryStore implements CounterStore {
	readonly docs = new Map<string, Doc>();

	async get(id: string) {
		await Promise.resolve();
		return this.docs.get(id) ?? null;
	}

	async compareAndSet(id: string, expectedRevision: string | null, data: Doc) {
		await Promise.resolve();
		if (expectedRevision !== null) throw new Error("MemoryStore only supports insert-if-absent");
		if (this.docs.has(id)) return { applied: false };
		this.docs.set(id, { ...data });
		return { applied: true };
	}

	async updateIf(
		id: string,
		args: {
			where: Record<string, Range>;
			set?: Doc;
			delta?: Record<string, { inc: number } | { dec: number }>;
		},
	) {
		await Promise.resolve();
		const doc = this.docs.get(id);
		if (!doc) return { applied: false } as const;
		for (const [field, range] of Object.entries(args.where)) {
			const value = doc[field];
			if (value === undefined) return { applied: false } as const;
			if (range.lt !== undefined && !(value < range.lt)) return { applied: false } as const;
			if (range.lte !== undefined && !(value <= range.lte)) return { applied: false } as const;
			if (range.gt !== undefined && !(value > range.gt)) return { applied: false } as const;
			if (range.gte !== undefined && !(value >= range.gte)) return { applied: false } as const;
		}
		const next = { ...doc, ...args.set };
		for (const [field, delta] of Object.entries(args.delta ?? {})) {
			const base = next[field] ?? 0;
			next[field] = "inc" in delta ? base + delta.inc : base - delta.dec;
		}
		this.docs.set(id, next);
		return { applied: true, data: next } as const;
	}
}

describe("once", () => {
	it("returns true only for the first caller, even concurrently", async () => {
		const store = new MemoryStore();
		const results = await Promise.all(
			Array.from({ length: 20 }, () => once(store, "evt_1", { at: 1 })),
		);
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await once(store, "evt_1", { at: 2 })).toBe(false);
		expect(await once(store, "evt_2", { at: 3 })).toBe(true);
	});
});

describe("incrementCounter", () => {
	it("creates the counter and counts sequentially", async () => {
		const store = new MemoryStore();
		expect(await incrementCounter(store, "series-a")).toBe(1);
		expect(await incrementCounter(store, "series-a")).toBe(2);
		expect(await incrementCounter(store, "series-a", { by: 5 })).toBe(7);
		expect(await incrementCounter(store, "series-a", { by: -2 })).toBe(5);
	});

	it("hands out unique values to concurrent callers starting from nothing", async () => {
		const store = new MemoryStore();
		const values = await Promise.all(
			Array.from({ length: 50 }, () => incrementCounter(store, "series-b")),
		);
		expect(new Set(values).size).toBe(50);
		expect(Math.max(...values)).toBe(50);
		expect(store.docs.get("series-b")?.value).toBe(50);
	});

	it("supports a custom field and rejects unsafe deltas", async () => {
		const store = new MemoryStore();
		expect(await incrementCounter(store, "likes", { field: "count" })).toBe(1);
		await expect(incrementCounter(store, "likes", { by: 0.5 })).rejects.toThrow(RangeError);
	});
});

describe("bumpCounterTo", () => {
	it("raises but never lowers", async () => {
		const store = new MemoryStore();
		expect(await bumpCounterTo(store, "s", 10)).toBe(10);
		expect(await bumpCounterTo(store, "s", 4)).toBe(10);
		expect(await bumpCounterTo(store, "s", 12)).toBe(12);
		expect(await incrementCounter(store, "s")).toBe(13);
	});

	it("ends at the maximum when bumps and increments race", async () => {
		const store = new MemoryStore();
		await Promise.all([
			bumpCounterTo(store, "s", 30),
			...Array.from({ length: 10 }, () => incrementCounter(store, "s")),
			bumpCounterTo(store, "s", 25),
		]);
		expect(store.docs.get("s")?.value).toBeGreaterThanOrEqual(30);
	});
});
