/**
 * Typed views of plugin storage collections. `ctx.storage.<name>` holds
 * `unknown` documents; `typedStore<T>()` narrows it to the shape a plugin
 * stores, without depending on EmDash's types.
 */

type Range = {
	gt?: number | string;
	gte?: number | string;
	lt?: number | string;
	lte?: number | string;
};
export type StoreWhereValue =
	| string
	| number
	| boolean
	| null
	| Range
	| { in: Array<string | number> };

export interface StoreQueryOptions {
	where?: Record<string, StoreWhereValue>;
	orderBy?: Record<string, "asc" | "desc">;
	limit?: number;
	cursor?: string;
}

export interface TypedStore<T> {
	get(id: string): Promise<T | null>;
	getMany(ids: string[]): Promise<Map<string, T>>;
	put(id: string, data: T): Promise<void>;
	putMany(items: Array<{ id: string; data: T }>): Promise<void>;
	compareAndSet(
		id: string,
		expectedRevision: string | null,
		data: T,
	): Promise<{ applied: boolean }>;
	updateIf(
		id: string,
		args: {
			where: Record<string, StoreWhereValue>;
			set?: Partial<T>;
			delta?: Record<string, { inc: number } | { dec: number }>;
		},
	): Promise<{ applied: true; data: T } | { applied: false }>;
	query(options?: StoreQueryOptions): Promise<{
		items: Array<{ id: string; data: T }>;
		cursor?: string;
		hasMore: boolean;
	}>;
	deleteMany(ids: string[]): Promise<number>;
	count(where?: Record<string, StoreWhereValue>): Promise<number>;
}

/** Narrows `ctx.storage.<name>`; throws when the collection isn't declared in the manifest. */
export function typedStore<T>(collection: unknown): TypedStore<T> {
	if (!collection) throw new Error("A storage collection this plugin needs isn't declared");
	return collection as TypedStore<T>;
}
