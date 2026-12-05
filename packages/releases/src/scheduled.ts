/**
 * Reading scheduled entries: what `slots/reserve`, `status` and the buffer
 * counts need. Entries are read in release-time order, and of one series
 * when the collection's series field is indexed (EmDash's `fieldFilters` only
 * filter indexed fields), so a large queue can't push a series' entries out of
 * the read. For unpublished entries the row holds the values they were
 * created with, and entries rarely change series once scheduled.
 */
import type { CollectionInfo } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { hasEarlyAccessField, readSeriesSlug, readTimestamp } from "./fields.js";
import type { ReleasesSettings } from "./settings.js";

/** A collection the plugin manages, and whether entries can be read by series. */
export interface ManagedCollection {
	slug: string;
	seriesIndexed: boolean;
}

function seriesIndexed(info: CollectionInfo | undefined, settings: ReleasesSettings): boolean {
	return Boolean(
		info?.fields.some((field) => field.slug === settings.seriesField && field.indexed === true),
	);
}

/** The managed collections, from `ctx.schema.listCollections()`. */
export function managedCollections(
	schema: readonly CollectionInfo[],
	settings: ReleasesSettings,
): ManagedCollection[] {
	const bySlug = new Map(schema.map((info) => [info.slug, info]));
	const slugs =
		settings.collections.length > 0
			? settings.collections
			: schema
					.filter((info) => info.slug !== settings.seriesCollection && hasEarlyAccessField(info))
					.map((info) => info.slug);
	return slugs.map((slug) => ({ slug, seriesIndexed: seriesIndexed(bySlug.get(slug), settings) }));
}

/**
 * One managed collection, from `ctx.schema.getCollection()`; null when the
 * plugin doesn't manage it.
 */
export function managedCollection(
	slug: string,
	info: CollectionInfo | null,
	settings: ReleasesSettings,
): ManagedCollection | null {
	if (settings.collections.length > 0) {
		return settings.collections.includes(slug)
			? { slug, seriesIndexed: seriesIndexed(info ?? undefined, settings) }
			: null;
	}
	if (!info || slug === settings.seriesCollection) return null;
	if (!hasEarlyAccessField(info)) return null;
	return { slug, seriesIndexed: seriesIndexed(info, settings) };
}

export interface ScheduledEntry {
	collection: string;
	series: string | null;
	at: number;
}

export interface ScheduledPage {
	entries: ScheduledEntry[];
	/** The next page, or null when this was the last. */
	cursor: string | null;
	/** True when the read was filtered to the series asked for. */
	bySeries: boolean;
}

/**
 * One page (one bridge call) of a collection's scheduled entries, in
 * release-time order. With `series`, only that series' entries when the
 * series field is indexed; otherwise every series' (filter them yourself).
 */
export async function scheduledPage(
	ctx: PluginContext,
	settings: ReleasesSettings,
	collection: ManagedCollection,
	options: { series?: string | null; order: "asc" | "desc"; limit: number; cursor?: string | null },
): Promise<ScheduledPage> {
	if (!ctx.content) return { entries: [], cursor: null, bySeries: false };
	const bySeries = Boolean(options.series) && collection.seriesIndexed;
	const page = await ctx.content.list(collection.slug, {
		limit: options.limit,
		where: {
			status: "scheduled",
			...(bySeries ? { fieldFilters: { [settings.seriesField]: options.series as string } } : {}),
		},
		orderBy: { scheduledAt: options.order },
		...(options.cursor ? { cursor: options.cursor } : {}),
	});
	const entries: ScheduledEntry[] = [];
	for (const item of page.items) {
		const at = readTimestamp(item.scheduledAt);
		if (!at) continue;
		entries.push({
			collection: collection.slug,
			series: readSeriesSlug(item.data[settings.seriesField]),
			at: Date.parse(at),
		});
	}
	return { entries, cursor: page.hasMore && page.cursor ? page.cursor : null, bySeries };
}
