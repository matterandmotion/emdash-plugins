/**
 * Bridge-call budgets. Sandboxed plugins on Cloudflare get 30 bridge calls per
 * invocation, and call 31 throws (P4). Every storage, KV, content, schema,
 * settings, email, cron and log call is one, whatever it does (`getMany` and
 * `putMany` included). `metered(ctx)` wraps the context so every such call is
 * counted, and loops check `meter.has(n)` before work that needs `n` more, so
 * a handler stops early and says so instead of failing halfway.
 */

/** Bridge calls per invocation on Cloudflare (P4). */
export const CALL_LIMIT = 30;

/**
 * Calls a handler keeps in hand for what it can't plan for: the error log
 * `guardAfterHook` writes, or a retried conditional write.
 */
export const SPARE_CALLS = 2;

export interface Meter {
	/** Calls made so far. */
	readonly used: number;
	/** Calls left before the spare ones. */
	left(): number;
	/** True when `calls` more fit, keeping the spare ones. */
	has(calls: number): boolean;
}

/** Plain data and local helpers on the context: reading them isn't a bridge call. */
const LOCAL = new Set(["site", "plugin", "url"]);

function wrap<T extends object>(target: T, count: () => void): T {
	return new Proxy(target, {
		get(object, property) {
			const value: unknown = Reflect.get(object, property, object);
			if (typeof value === "function") {
				return (...args: unknown[]) => {
					count();
					return (value as (...a: unknown[]) => unknown).apply(object, args);
				};
			}
			if (value !== null && typeof value === "object") return wrap(value, count);
			return value;
		},
	});
}

/**
 * The context with every bridge call counted, and its meter. Wrap once per
 * invocation (each route call, hook or cron run gets a fresh budget).
 */
export function metered<T extends object>(
	ctx: T,
	limit: number = CALL_LIMIT,
): { ctx: T; meter: Meter } {
	let used = 0;
	const count = () => {
		used += 1;
	};
	const proxy = new Proxy(ctx, {
		get(object, property) {
			const value: unknown = Reflect.get(object, property, object);
			if (typeof property === "string" && LOCAL.has(property)) return value;
			if (typeof value === "function") {
				return (...args: unknown[]) => {
					count();
					return (value as (...a: unknown[]) => unknown).apply(object, args);
				};
			}
			if (value !== null && typeof value === "object") return wrap(value, count);
			return value;
		},
	});
	const meter: Meter = {
		get used() {
			return used;
		},
		left: () => Math.max(0, limit - SPARE_CALLS - used),
		has: (calls: number) => limit - SPARE_CALLS - used >= calls,
	};
	return { ctx: proxy, meter };
}

/** A meter that never runs out, for code paths called without one. */
export const UNMETERED: Meter = {
	used: 0,
	left: () => Number.POSITIVE_INFINITY,
	has: () => true,
};
