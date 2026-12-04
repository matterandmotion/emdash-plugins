/**
 * An in-memory stand-in for EmDash plugin/auth-provider storage, with the
 * conditional operations the package uses (revisions, compareAndSet,
 * compareAndDelete, updateIf with deltas).
 */
type Doc = Record<string, unknown>;

export class MemoryStore<T extends Doc = Doc> {
	readonly docs = new Map<string, { value: T; revision: number }>();
	#revision = 0;

	async get(id: string): Promise<T | null> {
		return structuredClone(this.docs.get(id)?.value ?? null);
	}
	async getVersioned(id: string): Promise<{ value: T; revision: string } | null> {
		const found = this.docs.get(id);
		return found ? { value: structuredClone(found.value), revision: String(found.revision) } : null;
	}
	async getMany(ids: string[]): Promise<Map<string, T>> {
		const out = new Map<string, T>();
		for (const id of ids) {
			const found = this.docs.get(id);
			if (found) out.set(id, structuredClone(found.value));
		}
		return out;
	}
	async put(id: string, data: T): Promise<void> {
		this.docs.set(id, { value: structuredClone(data), revision: ++this.#revision });
	}
	async putMany(items: Array<{ id: string; data: T }>): Promise<void> {
		for (const item of items) await this.put(item.id, item.data);
	}
	async compareAndSet(
		id: string,
		expectedRevision: string | null,
		data: T,
	): Promise<{ applied: boolean }> {
		const found = this.docs.get(id);
		if (expectedRevision === null ? found : String(found?.revision) !== expectedRevision)
			return { applied: false };
		await this.put(id, data);
		return { applied: true };
	}
	async compareAndDelete(id: string, expectedRevision: string): Promise<{ applied: boolean }> {
		const found = this.docs.get(id);
		if (!found || String(found.revision) !== expectedRevision) return { applied: false };
		this.docs.delete(id);
		return { applied: true };
	}
	async updateIf(
		id: string,
		args: {
			where: Record<string, unknown>;
			set?: Partial<T>;
			delta?: Record<string, { inc: number } | { dec: number }>;
		},
	): Promise<{ applied: true; data: T } | { applied: false }> {
		const found = this.docs.get(id);
		if (!found) return { applied: false };
		for (const [key, value] of Object.entries(args.where))
			if (found.value[key] !== value) return { applied: false };
		const next = { ...found.value, ...(args.set ?? {}) } as Record<string, unknown>;
		for (const [key, change] of Object.entries(args.delta ?? {})) {
			const current = Number(next[key] ?? 0);
			next[key] = "inc" in change ? current + change.inc : current - change.dec;
		}
		await this.put(id, next as T);
		return { applied: true, data: structuredClone(next as T) };
	}
	async query(
		options: { where?: Record<string, unknown>; limit?: number } = {},
	): Promise<{ items: Array<{ id: string; data: T }>; hasMore: boolean }> {
		const items: Array<{ id: string; data: T }> = [];
		for (const [id, { value }] of this.docs) {
			const ok = Object.entries(options.where ?? {}).every(([key, cond]) => {
				const v = value[key] as number;
				if (cond && typeof cond === "object" && "lt" in cond)
					return v < (cond as { lt: number }).lt;
				return v === cond;
			});
			if (ok) items.push({ id, data: structuredClone(value) });
		}
		const limit = options.limit ?? 50;
		return { items: items.slice(0, limit), hasMore: items.length > limit };
	}
	async deleteMany(ids: string[]): Promise<number> {
		let count = 0;
		for (const id of ids) if (this.docs.delete(id)) count++;
		return count;
	}
	async count(): Promise<number> {
		return this.docs.size;
	}
}
