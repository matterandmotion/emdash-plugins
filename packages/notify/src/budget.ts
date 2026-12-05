/**
 * Bridge calls. Sandboxed plugins on Cloudflare get 30 per invocation, and
 * call 31 throws: every storage, KV, settings, content, cron, HTTP, email and
 * log call is one (`getMany` and `putMany` are one each). The cron tasks run
 * on a context that counts them (`metered`), so their send loops stop while
 * the calls they still need to save their place are left.
 */

/** Calls a sandboxed invocation may make. */
export const SANDBOX_CALLS = 30;
/** What a cron run plans to use: two below the limit, as a margin. */
export const RUN_CALLS = SANDBOX_CALLS - 2;

export class CallBudget {
	#used = 0;
	readonly limit: number;

	constructor(limit: number) {
		this.limit = limit;
	}

	get used(): number {
		return this.#used;
	}

	/** Calls left, never negative. */
	left(): number {
		return Math.max(0, this.limit - this.#used);
	}

	/** True when `calls` more still leave `reserve` for the run's last writes. */
	allows(calls: number, reserve = 0): boolean {
		return this.left() >= calls + reserve;
	}

	spend(calls = 1): void {
		this.#used += calls;
	}
}

/** A budget that never runs out, for code paths that aren't counted. */
export function unlimited(): CallBudget {
	return new CallBudget(Number.POSITIVE_INFINITY);
}

/** The parts of a plugin context whose methods are bridge calls. */
const BRIDGED = new Set([
	"kv",
	"settings",
	"content",
	"cron",
	"http",
	"email",
	"log",
	"media",
	"users",
	"comments",
]);

function countMethods<T>(target: T, calls: CallBudget): T {
	if (typeof target !== "object" || target === null) return target;
	return new Proxy(target, {
		get(object, name) {
			const value = Reflect.get(object, name) as unknown;
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				calls.spend();
				return (value as (...args: unknown[]) => unknown).apply(object, args);
			};
		},
	});
}

/**
 * The same context, counting every bridge call into `calls`. Storage
 * collections, KV, settings, content, cron, HTTP, email and log methods each
 * count one; `ctx.url()` and `ctx.site` are local and count nothing.
 */
export function metered<T extends object>(ctx: T, calls: CallBudget): T {
	return new Proxy(ctx, {
		get(object, name) {
			const value = Reflect.get(object, name) as unknown;
			if (name === "storage" && typeof value === "object" && value !== null) {
				return new Proxy(value, {
					get: (storage, collection) =>
						countMethods(Reflect.get(storage, collection) as unknown, calls),
				});
			}
			return typeof name === "string" && BRIDGED.has(name) ? countMethods(value, calls) : value;
		},
	});
}
