/**
 * Typed views of plugin storage collections. `ctx.storage.<name>` is untyped
 * (`unknown` documents); `typed()` narrows it to the document shape we store.
 */

type Range = {
	gt?: number | string;
	gte?: number | string;
	lt?: number | string;
	lte?: number | string;
};
type WhereValue = string | number | boolean | null | Range | { in: Array<string | number> };

export interface QueryOptions {
	where?: Record<string, WhereValue>;
	orderBy?: Record<string, "asc" | "desc">;
	limit?: number;
	cursor?: string;
}

export interface Store<T> {
	get(id: string): Promise<T | null>;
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
			where: Record<string, WhereValue>;
			set?: Partial<T>;
			delta?: Record<string, { inc: number } | { dec: number }>;
		},
	): Promise<{ applied: true; data: T } | { applied: false }>;
	query(options?: QueryOptions): Promise<{
		items: Array<{ id: string; data: T }>;
		cursor?: string;
		hasMore: boolean;
	}>;
	deleteMany(ids: string[]): Promise<number>;
	count(where?: Record<string, WhereValue>): Promise<number>;
}

export function typed<T>(collection: unknown): Store<T> {
	if (!collection) throw new Error("A storage collection this plugin needs isn't declared");
	return collection as Store<T>;
}
