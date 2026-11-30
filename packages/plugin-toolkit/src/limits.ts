import type { TypedStore } from "./store.js";

/**
 * Fixed-window rate limits on plugin storage. Each window is one document
 * (`<key>:<window>`), counted with an atomic `updateIf`, and expires two
 * windows later so `pruneExpired()` (from a cron task) can delete it.
 *
 * Declare the collection with an `expiresAt` index:
 * `"limits": { "indexes": ["expiresAt"] }`. Hash identifying keys (IP
 * addresses) before passing them in.
 */

export interface LimitDoc {
	count: number;
	expiresAt: number;
}

/**
 * Counts one request against `key` and returns whether it's within `limit`
 * for the current window (default: one hour).
 */
export async function withinLimit(
	store: TypedStore<LimitDoc>,
	key: string,
	limit: number,
	{ now = Date.now(), windowMs = 60 * 60 * 1000 } = {},
): Promise<boolean> {
	const window = Math.floor(now / windowMs);
	const id = `${key}:${window}`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await store.updateIf(id, { where: {}, delta: { count: { inc: 1 } } });
		if (updated.applied) return updated.data.count <= limit;
		const created = await store.compareAndSet(id, null, {
			count: 1,
			expiresAt: (window + 2) * windowMs,
		});
		if (created.applied) return limit >= 1;
	}
	return false;
}

/** Deletes up to 100 documents whose `expiresAt` has passed; returns how many. */
export async function pruneExpired(
	store: TypedStore<{ expiresAt: number }>,
	now: number = Date.now(),
): Promise<number> {
	const { items } = await store.query({ where: { expiresAt: { lt: now } }, limit: 100 });
	if (items.length === 0) return 0;
	return store.deleteMany(items.map((item) => item.id));
}
