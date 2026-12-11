/**
 * An in-memory plugin context that counts bridge calls, for the budget
 * tests. Sandboxed plugins get 30 bridge calls per invocation (P4), and the
 * plugin test host doesn't enforce that, so each route runs here and every
 * storage, KV, settings, cron, HTTP, email and log call counts as one. With
 * `contended`, the first conditional write to each document loses to a
 * concurrent writer (an `updateIf` that misses, or a `compareAndSet` that
 * finds the document another writer just created), which drives the retry
 * loops in rate limits, merges, grant writes and event records to their
 * realistic worst case.
 */
import type { PluginContext } from "emdash/plugin";
import plugin from "../src/plugin.js";
import { KOFI_TOKEN } from "./kofi-samples.js";

export const LIMIT = 30;
/** Values one `in` list may hold before D1 refuses the statement (about 100 parameters, P43). */
export const IN_LIMIT = 90;
export const DAY = 86_400_000;
export const WEBHOOK_SECRET = "whsec_budgetSecret";
export const USER = { id: "user-1", email: "reader@example.com", name: null, role: 10 };

export type Doc = Record<string, unknown>;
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

/** A fake HTTP answer; `throws` fails the request like a network error. */
export type Answer = { status?: number | undefined; body: unknown; throws?: boolean };

export interface Options {
	contended?: boolean;
	settings?: Record<string, unknown>;
	/** Answers by URL; a list is answered in order, its last answer repeating. */
	responses?: Map<string, Answer | Answer[]>;
	/** `updateIf` throws while this says so (a failed write); it sees the collection and the arguments. */
	failUpdate?: (collection: string, args: { where: Where; set?: Doc }) => boolean;
	/** Site users `ctx.users.get` finds (capability users:read). */
	users?: Array<{ id: string; email: string; name?: string | null; role: number }>;
}

export function countingContext(options: Options = {}) {
	const counter = { calls: 0 };
	/** What the context saw: requests, log lines, emails and scheduled tasks. */
	const seen = {
		requests: [] as Array<{
			url: string;
			method: string;
			body: string | null;
			authorization: string | null;
		}>,
		logs: [] as string[],
		emails: [] as Array<Record<string, unknown>>,
		scheduled: [] as Array<{ name: string; schedule: string }>,
	};

	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			return await fn(...args);
		};
	const collections = new Map<string, Map<string, Doc>>();
	/** Documents whose first conditional write already lost to a concurrent writer. */
	const lost = new Set<string>();
	function collection(name: string) {
		let docs = collections.get(name);
		if (!docs) {
			docs = new Map();
			collections.set(name, docs);
		}
		const store = docs;
		const loses = (id: string) => {
			if (!options.contended || lost.has(`${name}:${id}`)) return false;
			lost.add(`${name}:${id}`);
			return true;
		};
		return {
			get: counted((id: string) => store.get(id) ?? null),
			getMany: counted(
				(ids: string[]) =>
					new Map(ids.flatMap((id) => (store.has(id) ? [[id, store.get(id)]] : []))),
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
					args: { where: Where; set?: Doc; delta?: Record<string, { inc: number }> },
				) => {
					if (options.failUpdate?.(name, args)) throw new Error("D1_ERROR: the write failed");
					const doc = store.get(id);
					if (!doc || !matches(doc, args.where)) return { applied: false };
					if (loses(id)) return { applied: false };
					const next = { ...doc, ...args.set };
					for (const [field, change] of Object.entries(args.delta ?? {})) {
						next[field] = ((next[field] as number) ?? 0) + change.inc;
					}
					store.set(id, next);
					return { applied: true, data: next };
				},
			),
			query: counted(
				(
					query: {
						where?: Where;
						orderBy?: Record<string, "asc" | "desc">;
						limit?: number;
						cursor?: string;
					} = {},
				) => {
					for (const condition of Object.values(query.where ?? {})) {
						const list = (condition as { in?: unknown[] } | null)?.in;
						// D1 allows about 100 bound parameters a statement (P43).
						if (Array.isArray(list) && list.length > IN_LIMIT) {
							throw new Error(`D1_ERROR: too many SQL variables (${list.length} in one list)`);
						}
					}
					const all = [...store].filter(([, doc]) => matches(doc, query.where ?? {}));
					for (const [field, direction] of Object.entries(query.orderBy ?? {}).reverse()) {
						const sign = direction === "desc" ? -1 : 1;
						all.sort(([, a], [, b]) => {
							const x = (a[field] ?? "") as string | number;
							const y = (b[field] ?? "") as string | number;
							return x < y ? -sign : x > y ? sign : 0;
						});
					}
					const start = query.cursor ? Number(query.cursor) : 0;
					// EmDash caps a query at 100 documents.
					const limit = Math.min(query.limit ?? 50, 100);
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
	const kv = new Map<string, unknown>();
	const settings = Object.entries({
		stripeSecretKey: "rk_test_budget123",
		stripeWebhookSecret: WEBHOOK_SECRET,
		kofiVerificationToken: KOFI_TOKEN,
		turnstileSecretKey: "1x0000000000000000000000000000000AA",
		supporterWall: true,
		...options.settings,
	}).map(([key, value]) => ({ key, value }));
	const responses = options.responses ?? new Map<string, Answer | Answer[]>();
	const log = counted((message: unknown) => {
		seen.logs.push(String(message));
	});
	const ctx = {
		plugin: { id: "mm-payments", version: "0.0.0" },
		storage: new Proxy(
			{},
			{
				get: (_target, name) => {
					const key = String(name);
					let store = storage.get(key);
					if (!store) {
						store = collection(key);
						storage.set(key, store);
					}
					return store;
				},
			},
		),
		kv: {
			get: counted((key: string) => kv.get(key) ?? null),
			set: counted((key: string, value: unknown) => {
				kv.set(key, value);
			}),
			compareAndSet: counted((key: string, revision: string | null, value: unknown) => {
				if (revision !== null || kv.has(key)) return { applied: false };
				kv.set(key, value);
				return { applied: true };
			}),
		},
		settings: { list: counted(() => settings) },
		cron: {
			schedule: counted((name: string, options: { schedule: string }) => {
				seen.scheduled.push({ name, schedule: options.schedule });
			}),
		},
		http: {
			fetch: counted((url: string, init: RequestInit = {}) => {
				const headers = new Headers(init.headers);
				seen.requests.push({
					url,
					method: init.method ?? "GET",
					body: typeof init.body === "string" ? init.body : init.body ? String(init.body) : null,
					authorization: headers.get("authorization"),
				});
				const queued = responses.get(url);
				const answer = Array.isArray(queued)
					? queued.length > 1
						? queued.shift()
						: queued[0]
					: queued;
				if (answer === undefined) throw new Error(`No response for ${url}`);
				if (answer.throws) throw new Error("network connection lost");
				return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
			}),
		},
		email: {
			send: counted((message: Record<string, unknown>) => {
				seen.emails.push(message);
			}),
		},
		users: {
			get: counted((id: string) => {
				const user = options.users?.find((item) => item.id === id);
				return user ? { name: null, createdAt: new Date(0).toISOString(), ...user } : null;
			}),
		},
		log: { debug: log, info: log, warn: log, error: log },
		site: { name: "Demo", url: "https://example.com", locale: "en" },
		url: (path: string) => `https://example.com${path}`,
	};
	return {
		ctx: ctx as unknown as PluginContext,
		counter,
		seen,
		doc: (name: string, id: string) => collections.get(name)?.get(id),
		seed(name: string, id: string, data: Doc) {
			let docs = collections.get(name);
			if (!docs) {
				docs = new Map();
				collections.set(name, docs);
			}
			docs.set(id, data);
		},
	};
}

type Route = {
	handler: (routeCtx: unknown, ctx: PluginContext) => Promise<unknown>;
};

/** Runs a route with a fresh count; returns its result and the calls it made. */
export async function run(
	world: ReturnType<typeof countingContext>,
	name: string,
	input: unknown,
	extra: {
		user?: typeof USER | undefined;
		ip?: string | null;
		headers?: Record<string, string>;
	} = {},
) {
	const route = (plugin.routes as Record<string, Route>)[name];
	if (!route) throw new Error(`No route ${name}`);
	world.counter.calls = 0;
	const result = await route.handler(
		{
			input,
			request: { url: `https://example.com/${name}`, method: "POST", headers: extra.headers ?? {} },
			requestMeta: { ip: extra.ip ?? null, userAgent: null, referer: null, geo: null },
			user: extra.user,
		},
		world.ctx,
	);
	return { result, calls: world.counter.calls };
}

type Hook = { handler: (event: unknown, ctx: PluginContext) => Promise<unknown> };

/** Runs a hook with a fresh count; returns its result and the calls it made. */
export async function hook(
	world: ReturnType<typeof countingContext>,
	name: string,
	event: unknown,
) {
	const entry = (plugin.hooks as Record<string, Hook>)[name];
	if (!entry) throw new Error(`No hook ${name}`);
	world.counter.calls = 0;
	const result = await entry.handler(event, world.ctx);
	return { result, calls: world.counter.calls };
}

/** Runs `scenario` normally and contended; returns the larger count. */
export async function worst(
	scenario: (options: Options) => Promise<{ calls: number; result?: unknown }>,
): Promise<number> {
	const normal = await scenario({});
	const contended = await scenario({ contended: true });
	return Math.max(normal.calls, contended.calls);
}

export const responses = (entries: Array<[string, unknown, number?]>) =>
	new Map(entries.map(([url, body, status]) => [url, { body, status }]));
