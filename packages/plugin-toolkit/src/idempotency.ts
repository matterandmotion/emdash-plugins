/**
 * Idempotency and counter helpers built on EmDash plugin storage's conditional
 * writes. The interfaces are structural, so `ctx.storage.<collection>` and
 * `ctx.kv` satisfy them without this package depending on EmDash.
 */

export type ConditionalWriteResult = { applied: boolean };

/** Anything with an insert-if-absent `compareAndSet` (plugin storage collections, KV, settings). */
export interface ConditionalStore<T = unknown> {
	compareAndSet(
		id: string,
		expectedRevision: string | null,
		data: T,
	): Promise<ConditionalWriteResult>;
}

/**
 * Records `key` and returns true the first time it is seen, false on every later
 * call, even under concurrency. Use the provider's event ID or an entry ID as the key.
 */
export async function once<T>(store: ConditionalStore<T>, key: string, data: T): Promise<boolean> {
	const result = await store.compareAndSet(key, null, data);
	return result.applied;
}

type Delta = { inc: number } | { dec: number };
type Range = { gt?: number; gte?: number; lt?: number; lte?: number };

/** The subset of a plugin storage collection the counter helpers need. */
export interface CounterStore {
	get(id: string): Promise<unknown>;
	compareAndSet(
		id: string,
		expectedRevision: string | null,
		data: Record<string, number>,
	): Promise<ConditionalWriteResult>;
	updateIf(
		id: string,
		args: {
			where: Record<string, Range>;
			set?: Record<string, number>;
			delta?: Record<string, Delta>;
		},
	): Promise<{ applied: true; data: unknown } | { applied: false }>;
}

const DEFAULT_ATTEMPTS = 5;

function readField(doc: unknown, field: string): number | undefined {
	if (doc && typeof doc === "object" && field in doc) {
		const value = (doc as Record<string, unknown>)[field];
		if (typeof value === "number") return value;
	}
	return undefined;
}

/**
 * Atomically adds `by` to a counter and returns the new value. Creates the
 * counter document on first use. Safe under concurrent callers.
 */
export async function incrementCounter(
	store: CounterStore,
	id: string,
	{ field = "value", by = 1, attempts = DEFAULT_ATTEMPTS } = {},
): Promise<number> {
	if (!Number.isSafeInteger(by))
		throw new RangeError("incrementCounter: `by` must be a safe integer");
	for (let attempt = 0; attempt < attempts; attempt++) {
		const delta: Delta = by >= 0 ? { inc: by } : { dec: -by };
		const updated = await store.updateIf(id, { where: {}, delta: { [field]: delta } });
		if (updated.applied) {
			const value = readField(updated.data, field);
			if (value === undefined) throw new Error(`incrementCounter: "${field}" missing after update`);
			return value;
		}
		// The counter doesn't exist yet: try to create it. If another caller won
		// that race, loop and increment theirs.
		const created = await store.compareAndSet(id, null, { [field]: by });
		if (created.applied) return by;
	}
	throw new Error(`incrementCounter: gave up after ${attempts} attempts on "${id}"`);
}

/**
 * Raises a counter to at least `value` and returns the counter's value afterwards.
 * Never lowers it. Used when an entry arrives with an explicit number so later
 * automatic numbers can't collide with it.
 */
export async function bumpCounterTo(
	store: CounterStore,
	id: string,
	value: number,
	{ field = "value", attempts = DEFAULT_ATTEMPTS } = {},
): Promise<number> {
	if (!Number.isSafeInteger(value))
		throw new RangeError("bumpCounterTo: `value` must be a safe integer");
	for (let attempt = 0; attempt < attempts; attempt++) {
		const raised = await store.updateIf(id, {
			where: { [field]: { lt: value } },
			set: { [field]: value },
		});
		if (raised.applied) return value;
		const created = await store.compareAndSet(id, null, { [field]: value });
		if (created.applied) return value;
		// Either the counter is already at or above `value`, or it was created
		// concurrently. Read it: if it's high enough we're done, otherwise retry.
		const current = readField(await store.get(id), field);
		if (current !== undefined && current >= value) return current;
	}
	throw new Error(`bumpCounterTo: gave up after ${attempts} attempts on "${id}"`);
}
