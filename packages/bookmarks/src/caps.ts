/**
 * Per-reader caps. Each reader has one `readers` document counting what they
 * store; counts change only through guarded `updateIf` deltas, so concurrent
 * requests can't take a reader past a cap.
 *
 * Adding one item stores it first (`compareAndSet`, so a repeat is a no-op)
 * and then counts it; if the count is full, the item is deleted again. A crash
 * between the two steps leaves the count low, never high, so nobody is locked
 * out. When a reader reaches a cap, the count is checked against the stored
 * documents and corrected (`heal`), which also repairs any earlier drift.
 */

import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { Kind, ReaderDoc } from "./model.js";

function emptyReader(now: string): ReaderDoc {
	return { bookmarks: 0, progress: 0, follows: 0, updatedAt: now };
}

/** The reader's counts, created at zero on first use. */
export async function readerCounts(
	readers: TypedStore<ReaderDoc>,
	userId: string,
	now: string,
): Promise<ReaderDoc> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const doc = await readers.get(userId);
		if (doc) return doc;
		const fresh = emptyReader(now);
		const created = await readers.compareAndSet(userId, null, fresh);
		if (created.applied) return fresh;
	}
	throw new Error("Couldn't read the reader's counts");
}

/** Counts one more item of `kind` if the reader is under `cap`. */
export async function countOne(
	readers: TypedStore<ReaderDoc>,
	userId: string,
	kind: Kind,
	cap: number,
	now: string,
): Promise<boolean> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const counted = await readers.updateIf(userId, {
			where: { [kind]: { lt: cap } },
			delta: { [kind]: { inc: 1 } },
			set: { updatedAt: now },
		});
		if (counted.applied) return true;
		// No document yet (first item ever), or the cap is reached.
		const created = await readers.compareAndSet(userId, null, {
			...emptyReader(now),
			[kind]: 1,
		});
		if (created.applied) return cap >= 1;
		if (attempt === 0) {
			const doc = await readers.get(userId);
			if (doc && doc[kind] >= cap) return false;
		}
	}
	return false;
}

/** Uncounts `count` items of `kind` (never below zero). */
export async function release(
	readers: TypedStore<ReaderDoc>,
	userId: string,
	kind: Kind,
	count: number,
	now: string,
): Promise<void> {
	if (count <= 0) return;
	const released = await readers.updateIf(userId, {
		where: { [kind]: { gte: count } },
		delta: { [kind]: { dec: count } },
		set: { updatedAt: now },
	});
	if (released.applied) return;
	// The count had drifted below what is stored; floor it at zero.
	await readers.updateIf(userId, { where: { [kind]: { lt: count } }, set: { [kind]: 0 } });
}

export type KindCounts = Record<Kind, number>;

/**
 * Takes up to `wanted[kind]` slots of each kind in one guarded write, as room
 * under each cap allows. Returns how many of each were taken, and `busy` when
 * concurrent writes kept the counts moving (nothing taken then).
 */
export async function reserveAll(
	readers: TypedStore<ReaderDoc>,
	userId: string,
	wanted: KindCounts,
	caps: KindCounts,
	now: string,
): Promise<{ taken: KindCounts; busy: boolean }> {
	const none: KindCounts = { bookmarks: 0, progress: 0, follows: 0 };
	const kinds = (Object.keys(wanted) as Kind[]).filter((kind) => wanted[kind] > 0);
	if (kinds.length === 0) return { taken: none, busy: false };
	for (let attempt = 0; attempt < 2; attempt++) {
		const doc = await readerCounts(readers, userId, now);
		const taken: KindCounts = { ...none };
		const where: Record<string, { lte: number }> = {};
		const delta: Record<string, { inc: number }> = {};
		for (const kind of kinds) {
			const take = Math.max(0, Math.min(wanted[kind], caps[kind] - doc[kind]));
			if (take === 0) continue;
			taken[kind] = take;
			where[kind] = { lte: caps[kind] - take };
			delta[kind] = { inc: take };
		}
		if (Object.keys(delta).length === 0) return { taken, busy: false };
		const reserved = await readers.updateIf(userId, { where, delta, set: { updatedAt: now } });
		if (reserved.applied) return { taken, busy: false };
	}
	return { taken: none, busy: true };
}

/**
 * Recounts the reader's stored `kind` documents and corrects their count.
 * Returns the true count.
 */
export async function heal(
	readers: TypedStore<ReaderDoc>,
	store: TypedStore<{ userId: string }>,
	userId: string,
	kind: Kind,
	now: string,
): Promise<number> {
	const [actual, doc] = await Promise.all([
		store.count({ userId }),
		readerCounts(readers, userId, now),
	]);
	if (doc[kind] !== actual) {
		await readers.updateIf(userId, {
			where: { [kind]: doc[kind] },
			set: { [kind]: actual, updatedAt: now },
		});
	}
	return actual;
}
