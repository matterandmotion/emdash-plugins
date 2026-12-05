import type { PluginContext } from "emdash/plugin";

/**
 * An in-memory plugin context that counts bridge calls. Sandboxed plugins on
 * Cloudflare get 30 per invocation and call 31 throws; the plugin test host
 * enforces neither, so budget tests run handlers here. With `limit`, every
 * call past it throws "Too many subrequests", as on Cloudflare. Log calls
 * count but never throw (the sandbox doesn't await them).
 */

export type Doc = Record<string, unknown>;
type Where = Record<string, unknown>;

export function matches(doc: Doc, where: Where = {}): boolean {
	return Object.entries(where).every(([field, condition]) => {
		const value = doc[field] as string | number | null;
		if (condition !== null && typeof condition === "object") {
			const filter = condition as Record<string, unknown>;
			if (Array.isArray(filter.in)) return filter.in.includes(value);
			if (value === null || value === undefined) return false;
			if ("gt" in filter && !(value > (filter.gt as string | number))) return false;
			if ("gte" in filter && !(value >= (filter.gte as string | number))) return false;
			if ("lt" in filter && !(value < (filter.lt as string | number))) return false;
			if ("lte" in filter && !(value <= (filter.lte as string | number))) return false;
			return true;
		}
		return value === condition;
	});
}

export const LINK_KEY = "a".repeat(64);

export interface CountingOptions {
	siteEmail?: boolean;
	/** Calls past this throw. */
	limit?: number;
	/** Start without a link key, so the first run creates it (three more calls). */
	noLinkKey?: boolean;
	fetch?: (url: string, init?: RequestInit) => Promise<Response> | Response;
	/** The site's email; throws to fail a send. */
	send?: (message: SentEmail) => void | Promise<void>;
}

export interface SentEmail {
	to: string;
	subject: string;
	text: string;
}

export function countingContext(settings: Record<string, unknown>, options: CountingOptions = {}) {
	const counter = { calls: 0, limit: options.limit ?? Number.POSITIVE_INFINITY };
	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			if (counter.calls > counter.limit)
				throw new Error(`Too many subrequests (call ${counter.calls})`);
			return await fn(...args);
		};
	const collections = new Map<string, Map<string, Doc>>();
	let revisions = 0;
	const revs = new Map<string, string>();
	function docs(name: string) {
		let map = collections.get(name);
		if (!map) {
			map = new Map();
			collections.set(name, map);
		}
		return map;
	}
	function collection(name: string) {
		const store = docs(name);
		return {
			get: counted((id: string) => structuredClone(store.get(id) ?? null)),
			getMany: counted(
				(ids: string[]) =>
					new Map(
						ids.flatMap((id) => (store.has(id) ? [[id, structuredClone(store.get(id))]] : [])),
					),
			),
			put: counted((id: string, data: Doc) => {
				store.set(id, structuredClone(data));
				revs.set(`${name}/${id}`, String(++revisions));
			}),
			putMany: counted((items: Array<{ id: string; data: Doc }>) => {
				for (const item of items) store.set(item.id, structuredClone(item.data));
			}),
			deleteMany: counted((ids: string[]) => ids.filter((id) => store.delete(id)).length),
			count: counted(
				(where?: Where) => [...store.values()].filter((d) => matches(d, where)).length,
			),
			compareAndSet: counted((id: string, expected: string | null, data: Doc) => {
				const current = store.has(id) ? (revs.get(`${name}/${id}`) ?? "0") : null;
				if (current !== expected) return { applied: false };
				store.set(id, structuredClone(data));
				revs.set(`${name}/${id}`, String(++revisions));
				return { applied: true };
			}),
			updateIf: counted(
				(
					id: string,
					args: { where: Where; set?: Doc; delta?: Record<string, { inc: number }> },
				) => {
					const current = store.get(id);
					if (!current || !matches(current, args.where)) return { applied: false };
					const next = { ...current, ...(args.set ?? {}) };
					for (const [field, change] of Object.entries(args.delta ?? {})) {
						next[field] = Number(next[field] ?? 0) + change.inc;
					}
					store.set(id, next);
					return { applied: true, data: structuredClone(next) };
				},
			),
			query: counted(
				(
					opts: {
						where?: Where;
						orderBy?: Record<string, "asc" | "desc">;
						limit?: number;
						cursor?: string;
					} = {},
				) => {
					const all = [...store.entries()]
						.filter(([, data]) => matches(data, opts.where))
						.map(([id, data]) => ({ id, data: structuredClone(data) }));
					const [field, direction] = Object.entries(opts.orderBy ?? {})[0] ?? [];
					all.sort((a, b) => {
						if (field) {
							const left = String(a.data[field]);
							const right = String(b.data[field]);
							if (left !== right) return (left < right ? -1 : 1) * (direction === "desc" ? -1 : 1);
						}
						return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
					});
					const start = opts.cursor ? Number(opts.cursor) : 0;
					const size = Math.min(opts.limit ?? 50, 100);
					const hasMore = start + size < all.length;
					return {
						items: all.slice(start, start + size),
						hasMore,
						...(hasMore ? { cursor: String(start + size) } : {}),
					};
				},
			),
		};
	}
	const kv = new Map<string, { value: unknown; revision: string }>();
	if (!options.noLinkKey) kv.set("state:link-key", { value: LINK_KEY, revision: "k1" });
	const logged: string[] = [];
	const log = (message: string, data?: unknown) => {
		counter.calls++;
		logged.push(`${message} ${JSON.stringify(data ?? null)}`);
	};
	const sent: SentEmail[] = [];
	const requests: Array<{ url: string; body: unknown; key: string | undefined }> = [];
	const tasks: Array<{ name: string; schedule: string }> = [];
	const ctx = {
		plugin: { id: "mm-notify", version: "0.0.0" },
		storage: new Proxy({}, { get: (_target, name) => collection(String(name)) }),
		kv: {
			get: counted((key: string) => kv.get(key)?.value ?? null),
			getVersioned: counted((key: string) => kv.get(key) ?? null),
			set: counted((key: string, value: unknown) => {
				kv.set(key, { value, revision: String(++revisions) });
			}),
			compareAndSet: counted((key: string, revision: string | null, value: unknown) => {
				const current = kv.get(key);
				if ((current?.revision ?? null) !== revision) return { applied: false };
				const next = String(++revisions);
				kv.set(key, { value, revision: next });
				return { applied: true, revision: next };
			}),
		},
		settings: {
			list: counted(() => Object.entries(settings).map(([key, value]) => ({ key, value }))),
		},
		cron: {
			list: counted(() => tasks),
			schedule: counted((name: string, opts: { schedule: string }) => {
				tasks.push({ name, schedule: opts.schedule });
			}),
		},
		http: {
			fetch: counted(async (url: string, init?: RequestInit) => {
				const headers = (init?.headers ?? {}) as Record<string, string>;
				requests.push({
					url,
					body: JSON.parse(String(init?.body)),
					key: headers["Idempotency-Key"],
				});
				return (
					(await options.fetch?.(url, init)) ??
					new Response(JSON.stringify({ data: [] }), { status: 200 })
				);
			}),
		},
		content: {
			get: counted((_collection: string, id: string) => ({ id, status: "published" })),
			getPublicUrl: counted(() => null),
		},
		...(options.siteEmail
			? {
					email: {
						send: counted(async (message: SentEmail) => {
							await options.send?.(message);
							sent.push(message);
						}),
					},
				}
			: {}),
		log: { debug: log, info: log, warn: log, error: log },
		site: { name: "Demo", url: "https://example.com", locale: "en" },
		url: (path: string) => `https://example.com${path}`,
	};
	return {
		ctx: ctx as unknown as PluginContext,
		counter,
		docs,
		sent,
		requests,
		logged,
		/** Drops the link key without counting, so the next run creates it (its worst case). */
		forgetLinkKey: () => kv.delete("state:link-key"),
	};
}

/** Every address Resend was asked to send to, from the recorded batch and single requests. */
export function resendRecipients(requests: Array<{ url: string; body: unknown }>): string[] {
	return requests.flatMap((request) => {
		const emails = Array.isArray(request.body) ? request.body : [request.body];
		return emails.flatMap((email) => (email as { to: string[] }).to);
	});
}
