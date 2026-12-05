/**
 * An in-memory plugin context that counts bridge calls, for the budget and
 * scale tests. Sandboxed plugins get 30 bridge calls per invocation and call
 * 31 throws (P4); the plugin test host doesn't enforce that, so handlers run
 * here, where every storage, KV, settings, content, schema, cron, email and
 * log call counts as one. With `limit`, the call after it throws, as on
 * Cloudflare, which also cuts a handler short at any chosen step.
 *
 * Content follows EmDash 1.7.0: lists default to newest created first, take
 * at most 100 a page, order by `scheduledAt` on request, and filter by a field
 * (`fieldFilters`) only when the schema marks it indexed.
 */
import type { PluginContext } from "emdash/plugin";
import plugin from "../src/plugin.js";

export const DAY = 86_400_000;
export const LIMIT = 30;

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

/** SQLite's order: NULLs first ascending, last descending. */
function compare(a: unknown, b: unknown): number {
	if (a === b) return 0;
	if (a === null || a === undefined) return -1;
	if (b === null || b === undefined) return 1;
	return String(a) < String(b) ? -1 : 1;
}

export interface Entry {
	id: string;
	slug: string;
	status: string;
	scheduledAt: string | null;
	draftRevisionId: string | null;
	createdAt: string;
	data: Doc;
	revision?: Doc;
}

const EPISODE_FIELDS = (seriesIndexed: boolean) => [
	{ slug: "title", type: "string" },
	{ slug: "series", type: "string", indexed: seriesIndexed },
	{ slug: "early_access_at", type: "datetime", indexed: true },
	{ slug: "access_tier", type: "string" },
	{ slug: "members_only", type: "boolean" },
];
const SERIES_FIELDS = [
	{ slug: "title", type: "string" },
	{ slug: "early_access_days", type: "integer" },
	{ slug: "early_access_tier", type: "string" },
	{ slug: "release_schedule", type: "string" },
];

export interface WorldOptions {
	settings?: Record<string, unknown>;
	/** Calls allowed; the next throws. Default: no limit (the handlers' own meters apply). */
	limit?: number;
	/** Whether the episodes' series field is indexed (default true). */
	seriesIndexed?: boolean;
	/** Makes a storage call fail: return true to throw. */
	failStorage?: (collection: string, method: string, id: unknown) => boolean;
}

export function world(options: WorldOptions = {}) {
	const counter = { calls: 0, limit: options.limit ?? Number.POSITIVE_INFINITY };
	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			if (counter.calls > counter.limit)
				throw new Error(`bridge call ${counter.calls} over the limit`);
			return await fn(...args);
		};
	const content = new Map<string, Map<string, Entry>>([
		["episodes", new Map()],
		["series", new Map()],
	]);
	const collections = new Map<string, Map<string, Doc>>();
	const docsOf = (name: string) => {
		let docs = collections.get(name);
		if (!docs) {
			docs = new Map();
			collections.set(name, docs);
		}
		return docs;
	};
	const fail = (name: string, method: string, id: unknown) => {
		if (options.failStorage?.(name, method, id)) throw new Error(`storage ${method} failed`);
	};
	function collection(name: string) {
		const store = docsOf(name);
		return {
			get: counted((id: string) => store.get(id) ?? null),
			getMany: counted(
				(ids: string[]) =>
					new Map(ids.flatMap((id) => (store.has(id) ? [[id, store.get(id) as Doc]] : []))),
			),
			put: counted((id: string, data: Doc) => {
				fail(name, "put", id);
				store.set(id, data);
			}),
			putMany: counted((items: Array<{ id: string; data: Doc }>) => {
				for (const item of items) store.set(item.id, item.data);
			}),
			compareAndSet: counted((id: string, revision: string | null, data: Doc) => {
				fail(name, "compareAndSet", id);
				if (revision !== null || store.has(id)) return { applied: false };
				store.set(id, data);
				return { applied: true };
			}),
			updateIf: counted((id: string, args: { where: Where; set?: Doc }) => {
				fail(name, "updateIf", id);
				const doc = store.get(id);
				if (!doc || !matches(doc, args.where)) return { applied: false };
				const next = { ...doc, ...args.set };
				store.set(id, next);
				return { applied: true, data: next };
			}),
			query: counted(
				(
					query: {
						where?: Where;
						limit?: number;
						cursor?: string;
						orderBy?: Record<string, "asc" | "desc">;
					} = {},
				) => {
					let all = [...store].filter(([, doc]) => matches(doc, query.where ?? {}));
					const order = query.orderBy ? Object.entries(query.orderBy)[0] : undefined;
					if (order) {
						const [field, dir] = order;
						all = all.sort(
							([ia, a], [ib, b]) =>
								(dir === "asc" ? 1 : -1) * (compare(a[field], b[field]) || compare(ia, ib)),
						);
					}
					const start = query.cursor ? Number(query.cursor) : 0;
					const limit = query.limit ?? 50;
					const items = all.slice(start, start + limit).map(([id, data]) => ({ id, data }));
					const hasMore = start + limit < all.length;
					return { items, hasMore, cursor: hasMore ? String(start + limit) : undefined };
				},
			),
			count: counted(
				(where: Where = {}) => [...store.values()].filter((d) => matches(d, where)).length,
			),
			deleteMany: counted((ids: string[]) => ids.filter((id) => store.delete(id)).length),
		};
	}
	const storage = new Map<string, ReturnType<typeof collection>>();
	const kv = new Map<string, { value: unknown; revision: number }>();
	let rev = 0;
	const settingsList = Object.entries(options.settings ?? {}).map(([key, value]) => ({
		key,
		value,
	}));
	const emails: Array<{ to: string; subject: string; text: string }> = [];
	const logs: string[] = [];
	const log = counted((message: string) => {
		logs.push(message);
	});
	const itemOf = (collectionName: string, e: Entry) => ({
		id: e.id,
		type: collectionName,
		slug: e.slug,
		status: e.status,
		data: { ...e.data },
		scheduledAt: e.scheduledAt,
		draftRevisionId: e.draftRevisionId,
		createdAt: e.createdAt,
	});
	const seriesIndexed = options.seriesIndexed ?? true;
	const schemaOf = (slug: string) =>
		slug === "episodes"
			? { slug, fields: EPISODE_FIELDS(seriesIndexed), urlPattern: "/episodes/{slug}" }
			: slug === "series"
				? { slug, fields: SERIES_FIELDS, urlPattern: "/{slug}" }
				: null;
	const ctx = {
		plugin: { id: "mm-releases", version: "0.0.0" },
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
		kv: {
			get: counted((key: string) => kv.get(key)?.value ?? null),
			set: counted((key: string, value: unknown) => {
				kv.set(key, { value, revision: ++rev });
			}),
			getVersioned: counted((key: string) => {
				const found = kv.get(key);
				return found ? { value: found.value, revision: String(found.revision) } : null;
			}),
			compareAndSet: counted((key: string, revision: string | null, value: unknown) => {
				const found = kv.get(key);
				if ((found ? String(found.revision) : null) !== revision) return { applied: false };
				kv.set(key, { value, revision: ++rev });
				return { applied: true };
			}),
		},
		settings: { list: counted(() => settingsList) },
		cron: { schedule: counted(() => undefined) },
		email: {
			send: counted((message: { to: string; subject: string; text: string }) => {
				emails.push(message);
			}),
		},
		content: {
			get: counted((c: string, id: string) => {
				const e = content.get(c)?.get(id);
				return e ? itemOf(c, e) : null;
			}),
			list: counted(
				(
					c: string,
					opts: {
						limit?: number;
						cursor?: string;
						where?: { status?: string; fieldFilters?: Record<string, unknown> };
						orderBy?: Record<string, "asc" | "desc">;
					} = {},
				) => {
					const filters = Object.entries(opts.where?.fieldFilters ?? {});
					for (const [field] of filters) {
						const info = schemaOf(c)?.fields.find((f) => f.slug === field);
						if (!(info as { indexed?: boolean } | undefined)?.indexed)
							throw new Error(`Cannot filter by field "${field}"`);
					}
					const [field, dir] = Object.entries(opts.orderBy ?? { createdAt: "desc" })[0] as [
						string,
						"asc" | "desc",
					];
					const all = [...(content.get(c)?.values() ?? [])]
						.filter((e) => !opts.where?.status || e.status === opts.where.status)
						.filter((e) => filters.every(([f, value]) => e.data[f] === value))
						.sort(
							(a, b) =>
								(dir === "asc" ? 1 : -1) *
								(compare(
									(a as unknown as Doc)[field] ?? a.data[field],
									(b as unknown as Doc)[field] ?? b.data[field],
								) || compare(a.id, b.id)),
						);
					const start = opts.cursor ? Number(opts.cursor) : 0;
					const limit = Math.max(1, Math.min(opts.limit ?? 50, 100));
					const items = all.slice(start, start + limit).map((e) => itemOf(c, e));
					const more = start + limit < all.length;
					return { items, hasMore: more, cursor: more ? String(start + limit) : undefined };
				},
			),
			getRevision: counted((c: string, id: string) => {
				const e = content.get(c)?.get(id);
				return e?.revision ? { data: { ...e.revision } } : null;
			}),
			update: counted((c: string, id: string, data: Doc) => {
				const e = content.get(c)?.get(id);
				if (e) e.revision = { ...(e.revision ?? e.data), ...data };
				return e ? itemOf(c, e) : null;
			}),
			getPublicUrl: counted(() => null),
		},
		schema: {
			getCollection: counted((slug: string) => schemaOf(slug)),
			listCollections: counted(() => [schemaOf("episodes"), schemaOf("series")]),
		},
		log: { debug: log, info: log, warn: log, error: log },
		site: { name: "Demo", url: "https://example.com", locale: "en" },
	};

	let created = 0;
	const stamp = () => new Date(Date.UTC(2026, 0, 1) + created++ * 1000).toISOString();
	return {
		ctx: ctx as unknown as PluginContext,
		counter,
		content,
		kv,
		emails,
		logs,
		docs: docsOf,
		seedStore(name: string, id: string, data: Doc) {
			docsOf(name).set(id, data);
		},
		/** A published series. */
		series(slug: string, data: Doc = {}) {
			content.get("series")?.set(`s-${slug}`, {
				id: `s-${slug}`,
				slug,
				status: "published",
				scheduledAt: null,
				draftRevisionId: null,
				createdAt: stamp(),
				data: { title: slug, ...data },
			});
		},
		/** A scheduled episode (created after every earlier one), with a draft revision. */
		scheduled(id: string, series: string, at: number, data: Doc = {}) {
			const fields = { title: `Episode ${id}`, series, ...data };
			const entry: Entry = {
				id,
				slug: `episode-${id}`,
				status: "scheduled",
				scheduledAt: new Date(at).toISOString(),
				draftRevisionId: `r-${id}`,
				createdAt: stamp(),
				data: fields,
				revision: { ...fields },
			};
			content.get("episodes")?.set(id, entry);
			return entry;
		},
		reset(limit?: number) {
			counter.calls = 0;
			counter.limit = limit ?? options.limit ?? Number.POSITIVE_INFINITY;
		},
	};
}

export type World = ReturnType<typeof world>;

type Route = { handler: (routeCtx: unknown, ctx: PluginContext) => Promise<unknown> };
type Hook = { handler: (event: unknown, ctx: PluginContext) => Promise<unknown> };

/** Runs a route with a fresh count (and `limit`, if given); returns its result and calls. */
export async function run<T = Record<string, unknown>>(
	w: World,
	name: string,
	input: unknown = {},
	limit?: number,
) {
	const route = (plugin.routes as Record<string, Route>)[name];
	if (!route) throw new Error(`No route ${name}`);
	w.reset(limit);
	const result = (await route.handler({ input, request: {}, requestMeta: {} }, w.ctx)) as T;
	return { result, calls: w.counter.calls };
}

/** Runs a hook with a fresh count; returns the calls it made. */
export async function hook(w: World, name: string, event: unknown, limit?: number) {
	const entry = (plugin.hooks as Record<string, Hook>)[name];
	if (!entry) throw new Error(`No hook ${name}`);
	w.reset(limit);
	await entry.handler(event, w.ctx);
	return { calls: w.counter.calls };
}

/** A hook event for a content entry, as EmDash sends it. */
export function eventOf(entry: Entry, collection = "episodes") {
	return {
		collection,
		content: {
			id: entry.id,
			slug: entry.slug,
			status: entry.status,
			scheduledAt: entry.scheduledAt,
			draftRevisionId: entry.draftRevisionId,
			data: { ...entry.data },
		},
	};
}
