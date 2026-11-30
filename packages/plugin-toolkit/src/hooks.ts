/**
 * Hook helpers. Every EmDash hook has a 5 s default timeout, after-hooks that
 * throw stop later plugins' after-hooks, and publish hooks fire more than once.
 */

/** Matches `ctx.log`. */
export interface Logger {
	warn(message: string, data?: unknown): void;
	error(message: string, data?: unknown): void;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Wraps an after-hook so a failure is logged instead of thrown, which keeps the
 * other plugins' after-hooks running. Use together with `errorPolicy: "continue"`.
 */
export function guardAfterHook<TEvent, TContext extends { log: Logger }>(
	name: string,
	handler: (event: TEvent, ctx: TContext) => Promise<void>,
): (event: TEvent, ctx: TContext) => Promise<void> {
	return async (event, ctx) => {
		try {
			await handler(event, ctx);
		} catch (error) {
			ctx.log.error(`${name} failed`, { error: errorMessage(error) });
		}
	};
}

/**
 * Tracks a time budget inside a handler, so batch loops can stop and schedule
 * the rest (for example as a cron one-shot) well before the hook timeout.
 */
export class TimeBudget {
	readonly #deadline: number;
	readonly #now: () => number;

	constructor(milliseconds: number, now: () => number = Date.now) {
		this.#now = now;
		this.#deadline = now() + milliseconds;
	}

	/** Milliseconds left, never negative. */
	remaining(): number {
		return Math.max(0, this.#deadline - this.#now());
	}

	/** True when less than `reserve` milliseconds are left. */
	exhausted(reserve = 0): boolean {
		return this.remaining() <= reserve;
	}
}

/** What a `content:beforeSave` hook returns to reject a save (EmDash's sandbox hook envelope, v1). */
export interface SaveRejection {
	__emdashSandboxHookResult: true;
	version: 1;
	error: { code: "SAVE_REJECTED"; reason: string };
}

/**
 * Rejects a save from a `content:beforeSave` hook with a reason the editor sees.
 * Works sandboxed and in-process, as long as the hook's `errorPolicy` stays
 * `"abort"` (the default); with `"continue"` EmDash drops the rejection.
 * EmDash accepts reasons of 1–500 characters.
 */
export function rejectSave(reason: string): SaveRejection {
	const trimmed = reason.trim().slice(0, 500);
	if (!trimmed) throw new Error("rejectSave: reason must not be empty");
	return {
		__emdashSandboxHookResult: true,
		version: 1,
		error: { code: "SAVE_REJECTED", reason: trimmed },
	};
}
