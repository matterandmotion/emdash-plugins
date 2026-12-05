import type { PluginContext } from "emdash/plugin";
import { afterAll, describe, expect, it } from "vitest";
import plugin from "../src/plugin.js";
import { CAP_CEILINGS } from "../src/settings.js";

/**
 * Bridge-call budgets (review R-23). Sandboxed plugins get 30 bridge calls
 * per invocation and call 31 throws (P4); the plugin test host doesn't
 * enforce that, so each route runs here against an in-memory context where
 * every storage, settings, content and log call counts as one. With
 * `contended`, the first conditional write to each document loses to a
 * concurrent writer, which drives the retry loops to their worst case.
 */

const LIMIT = 30;

type Doc = Record<string, unknown>;
type Where = Record<string, unknown>;

function matches(doc: Doc, where: Where): boolean {
	return Object.entries(where).every(([field, condition]) => {
		const value = doc[field] as number | string | null | undefined;
		if (condition !== null && typeof condition === "object") {
			const c = condition as Record<string, unknown>;
			if (Array.isArray(c.in)) return c.in.includes(value);
			if (value === null || value === undefined) return false;
			if ("lt" in c && !(value < (c.lt as number | string))) return false;
			if ("lte" in c && !(value <= (c.lte as number | string))) return false;
			if ("gt" in c && !(value > (c.gt as number | string))) return false;
			if ("gte" in c && !(value >= (c.gte as number | string))) return false;
			return true;
		}
		return (value ?? null) === condition;
	});
}

function world(options: { contended?: boolean; settings?: Doc } = {}) {
	const counter = { calls: 0 };
	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			if (counter.calls > LIMIT) throw new Error(`bridge call ${counter.calls} over the limit`);
			return await fn(...args);
		};
	const lost = new Set<string>();
	const collections = new Map<string, Map<string, Doc>>();
	const docsOf = (name: string) => {
		let docs = collections.get(name);
		if (!docs) {
			docs = new Map();
			collections.set(name, docs);
		}
		return docs;
	};
	function collection(name: string) {
		const store = docsOf(name);
		const loses = (id: string) => {
			if (!options.contended || lost.has(`${name}:${id}`)) return false;
			lost.add(`${name}:${id}`);
			return true;
		};
		return {
			get: counted((id: string) => store.get(id) ?? null),
			getMany: counted(
				(ids: string[]) =>
					new Map(ids.flatMap((id) => (store.has(id) ? [[id, store.get(id) as Doc]] : []))),
			),
			put: counted((id: string, data: Doc) => {
				store.set(id, data);
			}),
			putMany: counted((items: Array<{ id: string; data: Doc }>) => {
				for (const item of items) store.set(item.id, item.data);
			}),
			compareAndSet: counted((id: string, revision: string | null, data: Doc) => {
				if (revision !== null || store.has(id)) return { applied: false };
				store.set(id, data);
				// A concurrent writer created it first.
				if (loses(id)) return { applied: false };
				return { applied: true };
			}),
			updateIf: counted(
				(
					id: string,
					args: {
						where: Where;
						set?: Doc;
						delta?: Record<string, { inc?: number; dec?: number }>;
					},
				) => {
					const doc = store.get(id);
					if (!doc || !matches(doc, args.where)) return { applied: false };
					if (loses(id)) return { applied: false };
					const next = { ...doc, ...args.set };
					for (const [field, change] of Object.entries(args.delta ?? {})) {
						next[field] = ((next[field] as number) ?? 0) + (change.inc ?? 0) - (change.dec ?? 0);
					}
					store.set(id, next);
					return { applied: true, data: next };
				},
			),
			query: counted((query: { where?: Where; limit?: number; cursor?: string } = {}) => {
				const all = [...store].filter(([, doc]) => matches(doc, query.where ?? {}));
				const start = query.cursor ? Number(query.cursor) : 0;
				const limit = query.limit ?? 50;
				const items = all.slice(start, start + limit).map(([id, data]) => ({ id, data }));
				const hasMore = start + limit < all.length;
				return { items, hasMore, cursor: hasMore ? String(start + limit) : undefined };
			}),
			count: counted(
				(where: Where = {}) => [...store.values()].filter((d) => matches(d, where)).length,
			),
			deleteMany: counted((ids: string[]) => ids.filter((id) => store.delete(id)).length),
		};
	}
	const storage = new Map<string, ReturnType<typeof collection>>();
	const settings = Object.entries(options.settings ?? {}).map(([key, value]) => ({ key, value }));
	const log = counted(() => undefined);
	const published = (id: string) => ({ id, status: "published", data: { series: "alpha" } });
	const ctx = {
		storage: new Proxy(
			{},
			{
				get: (_t, name) => {
					const key = String(name);
					let s = storage.get(key);
					if (!s) {
						s = collection(key);
						storage.set(key, s);
					}
					return s;
				},
			},
		),
		settings: { list: counted(() => settings) },
		content: {
			get: counted((_c: string, id: string) => published(id)),
			list: counted(() => ({ items: [published("x")], hasMore: false })),
		},
		log: { debug: log, info: log, warn: log, error: log },
	};
	return {
		ctx: ctx as unknown as PluginContext,
		counter,
		seed: (name: string, id: string, data: Doc) => docsOf(name).set(id, data),
		docs: docsOf,
	};
}

type World = ReturnType<typeof world>;
type Route = { handler: (routeCtx: unknown, ctx: PluginContext) => Promise<unknown> };

async function run(w: World, name: string, input: unknown, user = { id: "u1" }) {
	const route = (plugin.routes as Record<string, Route>)[name];
	if (!route) throw new Error(`No route ${name}`);
	w.counter.calls = 0;
	const result = await route.handler({ input, user, request: {}, requestMeta: {} }, w.ctx);
	return { result, calls: w.counter.calls };
}

/** The most calls measured per case, printed at the end for the record. */
const measured = new Map<string, number>();
function within(name: string, calls: number) {
	measured.set(name, Math.max(measured.get(name) ?? 0, calls));
	expect(calls, name).toBeLessThanOrEqual(LIMIT);
}
afterAll(() => {
	console.log(
		[...measured].map(([name, calls]) => `${String(calls).padStart(3)}  ${name}`).join("\n"),
	);
});

const ceilings = {
	maxBookmarks: CAP_CEILINGS.maxBookmarks,
	maxProgress: CAP_CEILINGS.maxProgress,
	maxFollows: CAP_CEILINGS.maxFollows,
};

describe("bookmarks bridge-call budget (R-23)", () => {
	it("merge of a full batch, for a first-time reader, contended or not", async () => {
		for (const contended of [false, true]) {
			const w = world({ contended });
			const r = await run(w, "merge", {
				bookmarks: [
					{ collection: "episodes", id: "e1" },
					{ collection: "episodes", id: "e2" },
				],
				progress: [
					{ collection: "episodes", id: "e3" },
					{ collection: "other", id: "e4" },
				],
				follows: [{ collection: "episodes", series: "alpha" }, { collection: "episodes" }],
			});
			within(`merge, six items${contended ? ", contended" : ""}`, r.calls);
			expect(r.result).toMatchObject({ ok: true });
		}
	});

	it("bookmarks/add at the cap, with a count that drifted", async () => {
		for (const contended of [false, true]) {
			const w = world({ contended, settings: { maxBookmarks: 3 } });
			for (let i = 0; i < 2; i++) {
				w.seed("bookmarks", `u1:episodes:b${i}`, {
					userId: "u1",
					collection: "episodes",
					entryId: `b${i}`,
					createdAt: "2026",
				});
			}
			w.seed("readers", "u1", { bookmarks: 3, progress: 0, follows: 0, updatedAt: "x" });
			const r = await run(w, "bookmarks/add", { collection: "episodes", id: "new1" });
			within(`bookmarks/add at the cap${contended ? ", contended" : ""}`, r.calls);
		}
	});

	it("account/export and account/purge at the cap ceilings", async () => {
		const w = world({ settings: ceilings });
		for (let i = 0; i < ceilings.maxBookmarks; i++)
			w.seed("bookmarks", `u1:c:${i}`, { userId: "u1", createdAt: String(i) });
		for (let i = 0; i < ceilings.maxProgress; i++)
			w.seed("progress", `u1:c:e:${i}`, { userId: "u1", updatedAt: String(i) });
		for (let i = 0; i < ceilings.maxFollows; i++)
			w.seed("follows", `u1:c:${i}`, { userId: "u1", createdAt: String(i) });
		const exported = await run(w, "account/export", { userId: "u1" });
		within("account/export at the ceilings", exported.calls);
		expect(exported.result).toMatchObject({ ok: true });

		// Purge takes as many calls as it needs, each within budget, until it's done.
		let done = false;
		for (let i = 0; i < 5 && !done; i++) {
			const purged = await run(w, "account/purge", { userId: "u1" });
			within("account/purge at the ceilings", purged.calls);
			done = (purged.result as { ok: boolean }).ok;
		}
		expect(done).toBe(true);
		for (const kind of ["bookmarks", "progress", "follows"]) {
			expect([...w.docs(kind).values()].filter((doc) => doc.userId === "u1")).toEqual([]);
		}
	});

	it("every other route", async () => {
		const w = world({ settings: ceilings });
		const cases: Array<[string, unknown]> = [
			["bookmarks/add", { collection: "episodes", id: "e1" }],
			["bookmarks/list", { limit: 100 }],
			["bookmarks/remove", { collection: "episodes", id: "e1" }],
			["progress/set", { collection: "episodes", id: "e2", position: 3 }],
			["progress/get", { collection: "episodes", series: "alpha" }],
			["progress/list", { limit: 100 }],
			["progress/remove", { collection: "episodes", series: "alpha" }],
			["follows/add", { collection: "episodes", series: "alpha" }],
			["follows/list", { limit: 100 }],
			["follows/remove", { collection: "episodes", series: "alpha" }],
			[
				"state",
				{
					collection: "episodes",
					id: "e1",
					ids: Array.from({ length: 50 }, (_, i) => `e${i}`),
					series: "alpha",
				},
			],
			["overview", {}],
		];
		for (const [name, input] of cases) {
			const r = await run(w, name, input);
			// Real work, not an early refusal.
			expect((r.result as { ok?: boolean }).ok, name).not.toBe(false);
			within(name, r.calls);
		}
	});
});
