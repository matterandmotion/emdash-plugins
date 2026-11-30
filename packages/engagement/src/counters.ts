import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";

/**
 * Counters per entry and period: "all" for totals, and an ISO week
 * (`2026-W49`) for "popular this week". Each like or view bumps both.
 */

export type Metric = "likes" | "views";
export type PeriodName = "all" | "week";

export interface Counter {
	collection: string;
	entryId: string;
	period: string;
	likes: number;
	views: number;
	updatedAt: string;
}

/** ISO 8601 week of a date, in UTC: `2026-W49`. */
export function isoWeek(date: Date): string {
	const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
	// Thursday of this week decides the year.
	day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
	const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
	const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
	return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function periodKey(period: PeriodName, now: Date): string {
	return period === "all" ? "all" : isoWeek(now);
}

export function counterId(period: string, collection: string, entryId: string): string {
	return `${period}|${collection}|${entryId}`;
}

/** Adds one to a metric, creating the counter on first use. Returns the new value. */
export async function bump(
	store: TypedStore<Counter>,
	base: { collection: string; entryId: string; period: string },
	metric: Metric,
	now: Date,
): Promise<number> {
	const id = counterId(base.period, base.collection, base.entryId);
	const updatedAt = now.toISOString();
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await store.updateIf(id, {
			where: {},
			set: { updatedAt },
			delta: { [metric]: { inc: 1 } },
		});
		if (updated.applied) return updated.data[metric];
		const created = await store.compareAndSet(id, null, {
			...base,
			likes: metric === "likes" ? 1 : 0,
			views: metric === "views" ? 1 : 0,
			updatedAt,
		});
		if (created.applied) return 1;
	}
	throw new Error(`Couldn't update counter ${id}`);
}

/** Bumps the all-time and this week's counters together. Returns the all-time value. */
export async function bumpAll(
	store: TypedStore<Counter>,
	collection: string,
	entryId: string,
	metric: Metric,
	now: Date,
): Promise<number> {
	const [total] = await Promise.all([
		bump(store, { collection, entryId, period: "all" }, metric, now),
		bump(store, { collection, entryId, period: isoWeek(now) }, metric, now),
	]);
	return total;
}

/** All-time counts for up to 50 entries of one collection, in one read. */
export async function readCounts(
	store: TypedStore<Counter>,
	collection: string,
	entryIds: readonly string[],
): Promise<Record<string, { likes: number; views: number }>> {
	const found = await store.getMany(entryIds.map((id) => counterId("all", collection, id)));
	const counts: Record<string, { likes: number; views: number }> = {};
	for (const entryId of entryIds) {
		const counter = found.get(counterId("all", collection, entryId));
		counts[entryId] = { likes: counter?.likes ?? 0, views: counter?.views ?? 0 };
	}
	return counts;
}

/** Most-liked or most-viewed entries of a collection, all time or this week. */
export async function topEntries(
	store: TypedStore<Counter>,
	options: { collection: string; by: Metric; period: PeriodName; limit: number; now: Date },
): Promise<Array<{ id: string; likes: number; views: number }>> {
	const { items } = await store.query({
		where: { period: periodKey(options.period, options.now), collection: options.collection },
		orderBy: { [options.by]: "desc" },
		limit: options.limit,
	});
	return items
		.filter((item) => item.data[options.by] > 0)
		.map(({ data }) => ({ id: data.entryId, likes: data.likes, views: data.views }));
}

/** Deletes up to 100 weekly counters older than `weeks` weeks. */
export async function pruneWeeks(
	store: TypedStore<Counter>,
	now: Date,
	weeks = 8,
): Promise<number> {
	const cutoff = isoWeek(new Date(now.getTime() - weeks * 7 * 86_400_000));
	// ISO week keys sort as strings; "all" sorts after every year, so it's never matched.
	const { items } = await store.query({ where: { period: { lt: cutoff } }, limit: 100 });
	if (items.length === 0) return 0;
	return store.deleteMany(items.map((item) => item.id));
}
