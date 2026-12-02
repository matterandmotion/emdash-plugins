import {
	bumpCounterTo,
	type CollectionInfo,
	type ContractProblem,
	checkCollection,
	describeProblem,
	guardAfterHook,
	incrementCounter,
	TimeBudget,
} from "@matterandmotion/emdash-plugin-toolkit";
import type {
	ContentHookEvent,
	ContentPolicyEvent,
	PageMetadataEvent,
	PluginContext,
	SandboxedPlugin,
} from "emdash/plugin";
import { pluginResponse } from "emdash/plugin";
import { isManaged, requirementsFor, selectCollections } from "./collections.js";
import { scanCollection, summarizeSeries } from "./health.js";
import { loadNavigation, parseNavQuery } from "./navigation.js";
import { counterKey, decideNumbering, readNumber, readSeries } from "./numbering.js";
import {
	pathFromPattern,
	readEntry,
	readSeriesIndex,
	type SeriesIndex,
	updateSeriesIndex,
} from "./series-index.js";
import { loadSettings, type SeriesSettings } from "./settings.js";
import { absoluteUrl, buildStructuredData } from "./structured-data.js";

const JSON_LD_ID = "mm-series";
/**
 * Pages of 100 entries the health route scans, and pages of 100 series the
 * index rebuild reads. Sandboxed plugins get 30 bridge calls per invocation;
 * the health route's other calls take about ten.
 */
const HEALTH_SCAN_PAGES = 15;
const INDEX_PAGES = 3;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Checks the managed collections against an already-loaded schema list (no extra calls). */
function contractProblems(
	schema: readonly CollectionInfo[],
	collections: readonly string[],
	settings: SeriesSettings,
): ContractProblem[] {
	const bySlug = new Map(schema.map((info) => [info.slug, info]));
	return requirementsFor(collections, settings).flatMap((requirement) =>
		checkCollection(bySlug.get(requirement.collection) ?? null, requirement),
	);
}

function json(status: number, body: unknown) {
	return pluginResponse({
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
		body: { kind: "text", value: JSON.stringify(body) },
	});
}

// ── Numbering ──────────────────────────────────────────────────────────────

async function numberInstallment(event: ContentHookEvent, ctx: PluginContext) {
	// Numbering must never block a save: every failure is logged and the
	// entry is saved as submitted.
	try {
		const settings = await loadSettings(ctx.settings);
		if (!(await isManaged(event.collection, settings, ctx.schema))) return;

		const decision = decideNumbering(
			{ content: event.content, isNew: event.isNew, translationOf: event.translationOf },
			settings,
		);
		if (decision.kind === "skip") return;

		const counters = ctx.storage.counters;
		if (!counters) throw new Error("storage collection `counters` is not declared");
		const key = counterKey(event.collection, decision.series);
		if (decision.kind === "raise") {
			await bumpCounterTo(counters, key, decision.number);
			return;
		}
		const number = await incrementCounter(counters, key);
		return { ...event.content, [settings.numberField]: number };
	} catch (error) {
		ctx.log.error("Couldn't number the installment; it was saved without a new number", {
			collection: event.collection,
			error: errorMessage(error),
		});
		return;
	}
}

// ── Series slugs ───────────────────────────────────────────────────────────

/**
 * Refuses to publish or schedule a series whose slug is reserved. Series often
 * live at `/<slug>`, so a series called "archive" would shadow the archive page.
 * Save hooks don't see the slug, which is why this runs at publish time.
 */
async function guardSeriesSlug(event: ContentPolicyEvent, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (event.collection !== settings.seriesCollection || settings.reservedSlugs.length === 0) {
		return;
	}
	const { slug } = readEntry(event.content);
	if (slug && settings.reservedSlugs.includes(slug.toLowerCase())) {
		return {
			cancel: true as const,
			reason: `The slug "${slug}" is reserved by the site. Choose another slug for this series.`,
		};
	}
	return;
}

// ── Series index (for structured data) ────────────────────────────────────

async function seriesPathFor(
	ctx: PluginContext,
	settings: SeriesSettings,
	entry: { id: string; slug: string },
): Promise<string | null> {
	const info = await ctx.schema?.getCollection(settings.seriesCollection);
	return pathFromPattern(info?.urlPattern, entry);
}

async function indexPublishedSeries(
	event: { content: Record<string, unknown>; collection: string },
	ctx: PluginContext,
) {
	const settings = await loadSettings(ctx.settings);
	if (event.collection !== settings.seriesCollection) return;
	const { id, slug, title } = readEntry(event.content);
	if (!id || !slug) return;
	const path = await seriesPathFor(ctx, settings, { id, slug });
	await updateSeriesIndex(ctx.kv, (index) => ({ ...index, [slug]: { title, path } }));
}

async function unindexSeries(
	event: { content: Record<string, unknown>; collection: string },
	ctx: PluginContext,
) {
	const settings = await loadSettings(ctx.settings);
	if (event.collection !== settings.seriesCollection) return;
	const { slug } = readEntry(event.content);
	if (!slug) return;
	await updateSeriesIndex(ctx.kv, (index) => {
		const { [slug]: _removed, ...rest } = index;
		return rest;
	});
}

/**
 * Rebuilds the series index from the published series entries. `remember` is a
 * series slug to record even if it isn't published, so a page that names an
 * unknown series doesn't trigger a rebuild on every view; publishing that series
 * later overwrites the entry.
 */
async function rebuildSeriesIndex(
	ctx: PluginContext,
	settings: SeriesSettings,
	budget: TimeBudget,
	remember?: string,
): Promise<{ index: SeriesIndex; complete: boolean }> {
	if (!ctx.content || !ctx.schema) return { index: {}, complete: false };
	const info = await ctx.schema.getCollection(settings.seriesCollection);

	const index: SeriesIndex = {};
	let complete = !info;
	let cursor: string | undefined;
	for (let page = 0; info && page < INDEX_PAGES && !budget.exhausted(1000); page++) {
		const result = await ctx.content.list(settings.seriesCollection, {
			limit: 100,
			where: { status: "published" },
			...(cursor === undefined ? {} : { cursor }),
		});
		for (const item of result.items) {
			if (!item.slug) continue;
			index[item.slug] = {
				title: readEntry(item as unknown as Record<string, unknown>).title,
				path: pathFromPattern(info.urlPattern, { id: item.id, slug: item.slug }),
			};
		}
		if (!result.hasMore || !result.cursor) {
			complete = true;
			break;
		}
		cursor = result.cursor;
	}
	if (remember !== undefined && !(remember in index)) index[remember] = { title: null, path: null };
	// A complete read replaces the index; a partial one merges without dropping the rest.
	await updateSeriesIndex(ctx.kv, (current) => (complete ? index : { ...current, ...index }));
	return { index, complete };
}

// ── Structured data ────────────────────────────────────────────────────────

async function structuredData(event: PageMetadataEvent, ctx: PluginContext) {
	const page = event.page;
	if (!page.content || !ctx.content) return null;
	const settings = await loadSettings(ctx.settings);
	const { collection, id } = page.content;
	if (collection === settings.seriesCollection) return null;
	if (settings.collections.length > 0 && !settings.collections.includes(collection)) return null;

	const item = await ctx.content.get(collection, id);
	if (item?.status !== "published") return null;
	const series = readSeries(item.data[settings.seriesField]);
	const number = readNumber(item.data[settings.numberField]);
	if (series === undefined || number === undefined) return null;
	// Auto-detection: confirm the collection really holds installments.
	if (settings.collections.length === 0 && !(await isManaged(collection, settings, ctx.schema))) {
		return null;
	}

	let index = await readSeriesIndex(ctx.kv);
	if (!(series in index)) {
		// Series published before the plugin was installed, or by a seed (which
		// fires no hooks): refill the index once.
		index = (await rebuildSeriesIndex(ctx, settings, new TimeBudget(3000), series)).index;
	}
	const summary = index[series];
	const title = item.data.title;
	return {
		kind: "jsonld" as const,
		id: JSON_LD_ID,
		graph: buildStructuredData({
			profile: settings.schemaProfile,
			// The page URL is absolute; a canonical URL may be a path.
			url: page.canonical ? absoluteUrl(page.canonical, page.url) : page.url,
			number,
			title: typeof title === "string" ? title : page.pageTitle,
			datePublished: item.publishedAt,
			series: {
				slug: series,
				title: summary?.title,
				url: summary?.path ? ctx.url(summary.path) : null,
			},
		}),
	};
}

// ── Plugin ─────────────────────────────────────────────────────────────────

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("series activation", async (_event, ctx: PluginContext) => {
				const settings = await loadSettings(ctx.settings);
				if (!ctx.schema) return;
				const schema = await ctx.schema.listCollections();
				const collections = selectCollections(schema, settings);
				if (collections.length === 0) {
					ctx.log.warn(
						`No collection has an indexed "${settings.seriesField}" field and an indexed "${settings.numberField}" field, so nothing will be numbered.`,
					);
				}
				for (const problem of contractProblems(schema, collections, settings)) {
					ctx.log.warn(describeProblem(problem));
				}
				await rebuildSeriesIndex(ctx, settings, new TimeBudget(3000));
			}),
		},

		"content:beforeSave": {
			priority: 50,
			timeout: 4000,
			// "abort" so a thrown error cancels the save; the handler catches its
			// own failures, so in practice it never throws.
			errorPolicy: "abort",
			handler: numberInstallment,
		},

		"content:beforePublish": { handler: guardSeriesSlug },
		"content:beforeSchedule": { handler: guardSeriesSlug },

		"content:afterPublish": {
			errorPolicy: "continue",
			handler: guardAfterHook("series index update", indexPublishedSeries),
		},
		"content:afterUnpublish": {
			errorPolicy: "continue",
			handler: guardAfterHook("series index update", unindexSeries),
		},

		"page:metadata": structuredData,
	},

	routes: {
		/**
		 * Public navigation for one installment:
		 * GET ?collection=<slug>&series=<slug>&number=<n> → { first, previous, next, latest }.
		 * Without `number`, only first and latest are returned.
		 */
		nav: {
			public: true,
			methods: ["GET"],
			response: "raw",
			cacheControl: "public, max-age=60",
			handler: async (routeCtx, ctx) => {
				const query = parseNavQuery(routeCtx.input);
				if ("error" in query) return json(400, { error: query.error });
				if (!ctx.content) return json(500, { error: "content access is unavailable" });
				const settings = await loadSettings(ctx.settings);
				if (
					query.collection === settings.seriesCollection ||
					!(await isManaged(query.collection, settings, ctx.schema))
				) {
					return json(404, { error: "not a series collection" });
				}
				return json(200, await loadNavigation(ctx.content, query, settings));
			},
		},

		/** Admin-only report: setup problems plus per-series counts, gaps and duplicates. */
		health: {
			permission: "plugins:manage",
			handler: async (_routeCtx, ctx) => {
				const budget = new TimeBudget(4000);
				const settings = await loadSettings(ctx.settings);
				if (!ctx.schema || !ctx.content) {
					return { ok: false, settings, problems: ["Schema or content access is unavailable."] };
				}
				const schema = await ctx.schema.listCollections();
				const collections = selectCollections(schema, settings);
				const problems = contractProblems(schema, collections, settings);

				const counters = new Map<string, number>();
				const stored = await ctx.storage.counters?.query({ limit: 100 });
				for (const { id, data } of stored?.items ?? []) {
					const value = (data as { value?: unknown } | null)?.value;
					if (typeof value === "number") counters.set(id, value);
				}

				const reports = [];
				let complete = true;
				let calls = 0;
				for (const collection of collections) {
					const scan = await scanCollection(
						ctx.content,
						collection,
						settings,
						budget,
						HEALTH_SCAN_PAGES - calls,
					);
					calls += scan.calls;
					complete &&= scan.complete;
					const prefix = `${collection}::`;
					const collectionCounters = new Map(
						[...counters]
							.filter(([key]) => key.startsWith(prefix))
							.map(([key, value]) => [key.slice(prefix.length), value] as const),
					);
					reports.push({ collection, series: summarizeSeries(scan.entries, collectionCounters) });
				}
				const index = await rebuildSeriesIndex(ctx, settings, budget);
				return {
					ok: problems.length === 0 && complete,
					settings,
					collections,
					problems: problems.map(describeProblem),
					reports,
					complete,
					seriesIndexed: Object.keys(index.index).length,
				};
			},
		},
	},
};

export default plugin;
