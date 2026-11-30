import type { Store } from "./store.js";

/**
 * Hourly per-IP counters for the public subscribe route. The IP is stored only
 * as a keyed hash, and counters expire after two hours (a cron task deletes them).
 */

export interface LimitDoc {
	count: number;
	expiresAt: number;
}

export const SUBSCRIBE_LIMIT_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;

/** Counts one request and returns whether it's within the hourly limit. */
export async function withinLimit(
	store: Store<LimitDoc>,
	key: string,
	now: number,
	limit = SUBSCRIBE_LIMIT_PER_HOUR,
): Promise<boolean> {
	const hour = Math.floor(now / HOUR_MS);
	const id = `${key}:${hour}`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await store.updateIf(id, { where: {}, delta: { count: { inc: 1 } } });
		if (updated.applied) return updated.data.count <= limit;
		const created = await store.compareAndSet(id, null, {
			count: 1,
			expiresAt: (hour + 2) * HOUR_MS,
		});
		if (created.applied) return true;
	}
	return false;
}

/** Deletes expired counters, at most 100 per call. */
export async function pruneLimits(store: Store<LimitDoc>, now: number): Promise<number> {
	const { items } = await store.query({ where: { expiresAt: { lt: now } }, limit: 100 });
	if (items.length === 0) return 0;
	return store.deleteMany(items.map((item) => item.id));
}
