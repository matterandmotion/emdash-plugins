import type { PluginContext } from "emdash/plugin";
import { describe, expect, it, vi } from "vitest";
import plugin from "../src/plugin.js";

/**
 * Sandboxed plugins on Cloudflare get 30 bridge calls per invocation, and the
 * plugin test host doesn't enforce that, so the supporter-email route and
 * cron task are run here against an in-memory context that counts every
 * storage, KV, settings, cron, HTTP, email and log call.
 */

type Doc = Record<string, unknown>;
type Where = Record<string, unknown>;

function matches(doc: Doc, where: Where = {}): boolean {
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

function countingContext(settings: Record<string, unknown>, options: { siteEmail?: boolean } = {}) {
	const counter = { calls: 0 };
	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			return await fn(...args);
		};
	const collections = new Map<string, Map<string, Doc>>();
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
			deleteMany: counted((ids: string[]) => ids.filter((id) => store.delete(id)).length),
			count: counted(
				(where?: Where) => [...store.values()].filter((d) => matches(d, where)).length,
			),
			query: counted(
				(
					options: {
						where?: Where;
						orderBy?: Record<string, "asc" | "desc">;
						limit?: number;
						cursor?: string;
					} = {},
				) => {
					let items = [...store.entries()]
						.filter(([, data]) => matches(data, options.where))
						.map(([id, data]) => ({ id, data }));
					const [field, direction] = Object.entries(options.orderBy ?? {})[0] ?? [];
					if (field) {
						items.sort((a, b) => {
							const left = String(a.data[field]);
							const right = String(b.data[field]);
							return (left < right ? -1 : left > right ? 1 : 0) * (direction === "desc" ? -1 : 1);
						});
					}
					const start = options.cursor ? Number(options.cursor) : 0;
					const limit = options.limit ?? 50;
					const page = items.slice(start, start + limit);
					items = page;
					const hasMore = start + limit < store.size;
					return { items, hasMore, ...(hasMore ? { cursor: String(start + limit) } : {}) };
				},
			),
		};
	}
	const kv = new Map<string, { value: unknown; revision: string }>();
	let revisions = 0;
	const log = counted(() => undefined);
	const sent: unknown[] = [];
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
			fetch: counted((_url: string, init?: RequestInit) => {
				sent.push(...(JSON.parse(String(init?.body)) as unknown[]));
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			}),
		},
		...(options.siteEmail
			? {
					email: {
						send: counted((message: unknown) => {
							sent.push(message);
						}),
					},
				}
			: {}),
		log: { debug: log, info: log, warn: log, error: log },
		site: { name: "Demo", url: "https://example.com", locale: "en" },
		url: (path: string) => `https://example.com${path}`,
	};
	return { ctx: ctx as unknown as PluginContext, counter, docs, sent };
}

const RESEND = {
	resendApiKey: "re_test_key",
	fromAddress: "Demo <news@example.com>",
};

type Handler = (routeCtx: unknown, ctx: PluginContext) => Promise<unknown>;
const routes = plugin.routes as Record<string, { handler: Handler }>;
const hooks = plugin.hooks as Record<
	string,
	{ handler: (event: unknown, ctx: PluginContext) => Promise<void> }
>;
const queueRoute = (routes["supporters/queue"] as { handler: Handler }).handler;
const cron = (hooks.cron as { handler: (event: unknown, ctx: PluginContext) => Promise<void> })
	.handler;

function queueBody(key: string, from: number, count: number) {
	return {
		input: {
			message: { key, title: "Part One", url: "/early/part-one" },
			recipients: Array.from({ length: count }, (_, i) => ({
				email: `reader${from + i}@example.com`,
				userId: `user-${from + i}`,
			})),
		},
		request: { url: "https://example.com/", method: "POST", headers: {} },
	};
}

async function runSupportersTask(ctx: PluginContext) {
	await cron({ name: "supporters", scheduledAt: new Date().toISOString() }, ctx);
}

describe("supporter email call budget", () => {
	it("queues 50 supporters (with their user IDs) in a handful of calls", async () => {
		const { ctx, counter, docs } = countingContext(RESEND);
		const result = (await queueRoute(queueBody("early:episodes:e1", 0, 50), ctx)) as {
			queued: number;
		};
		expect(result.queued).toBe(50);
		expect(counter.calls).toBeLessThanOrEqual(12);
		// 50 deliveries and 50 user aliases.
		expect(docs("deliveries").size).toBe(100);
	});

	it("sends two Resend batches of 100 in one run, within 30 calls", async () => {
		const { ctx, counter, sent } = countingContext(RESEND);
		for (let page = 0; page < 5; page++) {
			await queueRoute(queueBody("early:episodes:e1", page * 50, 50), ctx);
		}
		counter.calls = 0;
		await runSupportersTask(ctx);
		expect(counter.calls).toBeLessThanOrEqual(30);
		expect(sent).toHaveLength(200);

		counter.calls = 0;
		await runSupportersTask(ctx);
		expect(counter.calls).toBeLessThanOrEqual(30);
		expect(sent).toHaveLength(250);
	});

	it("sends ten emails a run through the site's email, within 30 calls", async () => {
		const { ctx, counter, sent } = countingContext({}, { siteEmail: true });
		await queueRoute(queueBody("early:episodes:e1", 0, 25), ctx);
		counter.calls = 0;
		await runSupportersTask(ctx);
		expect(counter.calls).toBeLessThanOrEqual(30);
		expect(sent).toHaveLength(10);
	});

	it("costs one call a minute when there's nothing to send, three once an hour", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { ctx, counter } = countingContext(RESEND);
			vi.setSystemTime(new Date("2030-01-01T10:06:00.000Z"));
			await runSupportersTask(ctx);
			expect(counter.calls).toBe(1);
			// Minute 7 of each hour also prunes old deliveries and messages.
			counter.calls = 0;
			vi.setSystemTime(new Date("2030-01-01T10:07:00.000Z"));
			await runSupportersTask(ctx);
			expect(counter.calls).toBeLessThanOrEqual(5);
		} finally {
			vi.useRealTimers();
		}
	});
});
