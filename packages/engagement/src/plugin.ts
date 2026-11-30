import {
	guardAfterHook,
	type LimitDoc,
	pruneExpired,
	typedStore,
	withinLimit,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { CronEvent, PluginContext, SandboxedPlugin } from "emdash/plugin";
import {
	bumpAll,
	type Counter,
	type Metric,
	pruneWeeks,
	readCounts,
	topEntries,
} from "./counters.js";
import { dailySalt, isBot, utcDay, visitorHash } from "./visitors.js";

const CLEANUP_TASK = "cleanup";
const VIEWS_PER_HOUR = 300;
const LIKES_PER_HOUR = 60;
const MAX_IDS = 50;
const SLUG = /^[a-z][a-z0-9_]*$/;
const ENTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;

function stores(ctx: PluginContext) {
	return {
		counters: typedStore<Counter>(ctx.storage.counters),
		marks: typedStore<{ expiresAt: number }>(ctx.storage.marks),
		limits: typedStore<LimitDoc>(ctx.storage.limits),
	};
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** Query values arrive as strings or string arrays. */
function first(value: unknown): string | undefined {
	const item = Array.isArray(value) ? value[0] : value;
	return typeof item === "string" ? item : undefined;
}

async function countedCollections(ctx: PluginContext): Promise<string[]> {
	const raw = (await ctx.settings.get<string>("collections")) ?? "";
	return String(raw)
		.split(/[,\n]/)
		.map((slug) => slug.trim())
		.filter((slug) => SLUG.test(slug));
}

type Target = { collection: string; id: string };

/** Validates `{ collection, id }` against the settings. */
async function readTarget(input: unknown, ctx: PluginContext): Promise<Target | { error: string }> {
	const body = record(input);
	const collection = first(body.collection);
	const id = first(body.id);
	if (!collection || !SLUG.test(collection) || !id || !ENTRY_ID.test(id)) {
		return { error: "invalid-input" };
	}
	const allowed = await countedCollections(ctx);
	if (allowed.length > 0 && !allowed.includes(collection)) return { error: "not-counted" };
	return { collection, id };
}

/**
 * Shared steps of `view` and `like`: skip bots, accept only published entries,
 * and rate-limit each visitor. Returns the visitor hash, or why it stopped.
 */
async function admit(
	target: Target,
	routeCtx: { request: { headers: Record<string, string> }; requestMeta?: unknown },
	ctx: PluginContext,
	kind: Metric,
	now: Date,
): Promise<{ visitor: string } | { skip: "bot" | "limited" } | { error: "not-found" }> {
	const userAgent = routeCtx.request.headers["user-agent"] ?? null;
	if (isBot(userAgent)) return { skip: "bot" };
	const entry = await ctx.content?.get(target.collection, target.id);
	if (entry?.status !== "published") return { error: "not-found" };
	const meta = record(routeCtx.requestMeta);
	const ip = typeof meta.ip === "string" ? meta.ip : null;
	const visitor = await visitorHash(await dailySalt(ctx.kv, now), ip, userAgent);
	const limit = kind === "views" ? VIEWS_PER_HOUR : LIKES_PER_HOUR;
	if (
		!(await withinLimit(stores(ctx).limits, `${kind}:${visitor}`, limit, { now: now.getTime() }))
	) {
		return { skip: "limited" };
	}
	return { visitor };
}

async function cleanup(event: CronEvent, ctx: PluginContext) {
	if (event.name !== CLEANUP_TASK) return;
	const now = new Date();
	const { counters, marks, limits } = stores(ctx);
	const [deletedMarks, deletedLimits, deletedWeeks] = await Promise.all([
		pruneExpired(marks, now.getTime()),
		pruneExpired(limits, now.getTime()),
		pruneWeeks(counters, now),
	]);
	if (deletedMarks + deletedLimits + deletedWeeks > 0) {
		ctx.log.info("Engagement cleanup", { deletedMarks, deletedLimits, deletedWeeks });
	}
}

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("engagement activation", async (_event, ctx: PluginContext) => {
				await ctx.cron?.schedule(CLEANUP_TASK, { schedule: "17 * * * *" });
			}),
		},
		cron: {
			timeout: 10_000,
			errorPolicy: "continue",
			handler: guardAfterHook("engagement cleanup", cleanup),
		},
	},

	routes: {
		/** POST { collection, id } → { ok, counted, views? }. Call once per page view from the browser. */
		view: {
			public: true,
			methods: ["POST"],
			request: { body: "json", headers: ["user-agent"] },
			handler: async (routeCtx, ctx) => {
				const target = await readTarget(routeCtx.input, ctx);
				if ("error" in target) return { ok: false, error: target.error };
				const now = new Date();
				const admitted = await admit(target, routeCtx, ctx, "views", now);
				if ("error" in admitted) return { ok: false, error: admitted.error };
				if ("skip" in admitted) return { ok: true, counted: false };
				const views = await bumpAll(
					stores(ctx).counters,
					target.collection,
					target.id,
					"views",
					now,
				);
				return { ok: true, counted: true, views };
			},
		},

		/**
		 * POST { collection, id } → { ok, liked, likes }. One like per visitor, entry
		 * and day; the browser remembers the like so the button stays pressed.
		 */
		like: {
			public: true,
			methods: ["POST"],
			request: { body: "json", headers: ["user-agent"] },
			handler: async (routeCtx, ctx) => {
				const target = await readTarget(routeCtx.input, ctx);
				if ("error" in target) return { ok: false, error: target.error };
				const now = new Date();
				const admitted = await admit(target, routeCtx, ctx, "likes", now);
				if ("error" in admitted) return { ok: false, error: admitted.error };
				const { counters, marks } = stores(ctx);
				const current = async () =>
					(await readCounts(counters, target.collection, [target.id]))[target.id]?.likes ?? 0;
				if ("skip" in admitted) return { ok: true, liked: false, likes: await current() };
				const mark = await marks.compareAndSet(
					`${utcDay(now)}|${admitted.visitor}|${target.collection}|${target.id}`,
					null,
					{ expiresAt: now.getTime() + 2 * 86_400_000 },
				);
				if (!mark.applied) return { ok: true, liked: false, likes: await current() };
				const likes = await bumpAll(counters, target.collection, target.id, "likes", now);
				return { ok: true, liked: true, likes };
			},
		},

		/** GET ?collection=&ids=a,b,c → { counts: { [id]: { likes, views } } }. Up to 50 IDs. */
		counts: {
			public: true,
			methods: ["GET"],
			request: { body: "none" },
			cacheControl: "public, max-age=30",
			handler: async (routeCtx, ctx) => {
				const query = record(routeCtx.input);
				const collection = first(query.collection);
				const ids = [
					...new Set(
						(first(query.ids) ?? "")
							.split(",")
							.map((id) => id.trim())
							.filter((id) => ENTRY_ID.test(id)),
					),
				].slice(0, MAX_IDS);
				if (!collection || !SLUG.test(collection) || ids.length === 0) return { counts: {} };
				return { counts: await readCounts(stores(ctx).counters, collection, ids) };
			},
		},

		/**
		 * GET ?collection=&by=views|likes&period=all|week&limit=10 → { entries: [{ id, likes, views }] }.
		 * Entries may since have been unpublished: look each one up before showing it.
		 */
		top: {
			public: true,
			methods: ["GET"],
			request: { body: "none" },
			cacheControl: "public, max-age=300",
			handler: async (routeCtx, ctx) => {
				const query = record(routeCtx.input);
				const collection = first(query.collection);
				if (!collection || !SLUG.test(collection)) return { entries: [] };
				const by: Metric = first(query.by) === "likes" ? "likes" : "views";
				const period = first(query.period) === "week" ? "week" : "all";
				const limit = Math.min(Math.max(Number(first(query.limit)) || 10, 1), 50);
				return {
					entries: await topEntries(stores(ctx).counters, {
						collection,
						by,
						period,
						limit,
						now: new Date(),
					}),
				};
			},
		},

		/** Admin: POST { cursor? } → all-time counters, 100 per page. */
		export: {
			permission: "plugins:manage",
			handler: async (routeCtx, ctx) => {
				const cursor = first(record(routeCtx.input).cursor);
				const page = await stores(ctx).counters.query({
					where: { period: "all" },
					limit: 100,
					...(cursor ? { cursor } : {}),
				});
				return {
					items: page.items.map(({ data }) => ({
						collection: data.collection,
						id: data.entryId,
						likes: data.likes,
						views: data.views,
					})),
					cursor: page.hasMore ? (page.cursor ?? null) : null,
				};
			},
		},
	},
};

export default plugin;
