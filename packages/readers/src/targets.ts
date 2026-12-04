/**
 * Purge targets: plugins that hold per-reader data and implement the shared
 * hub-only routes
 *
 *   POST account/export { userId, email? } → { ok: true, data }
 *   POST account/purge  { userId, email? } → { ok: true, deleted: { <collection>: n } }
 *                                           or { ok: false, error: "<code>" }
 *
 * Site code calls them in-process (`handlePluginApiRoute`), which doesn't
 * check route permissions, so readers can't reach them over HTTP while the
 * site can. A purge answering `{ ok: false, error: "incomplete" }` ran out of
 * its call budget and is called again; the older `{ deleted: n }` answer
 * (no `ok`) counts as success.
 */

/** EmDash's answer from `handlePluginApiRoute`. */
export interface RouteEnvelope {
	success: boolean;
	data?: unknown;
	error?: { code?: string; message?: string };
	status?: number;
}

/** The part of EmDash's runtime that calls plugin routes in-process. */
export interface PluginCaller {
	handlePluginApiRoute(
		pluginId: string,
		method: string,
		path: string,
		request: Request,
	): Promise<RouteEnvelope>;
}

/** Who the account is: `email` only when the reader has proven it (lowercase). */
export interface AccountRef {
	userId: string;
	email: string | null;
}

export type CallOutcome =
	| { kind: "data"; data: unknown }
	/** The plugin isn't installed or enabled, or has no such route. */
	| { kind: "missing"; code: string }
	/** The route failed (an error envelope, or the call threw). */
	| { kind: "error"; code: string; status?: number };

/** How many times a purge answering `incomplete` is called before giving up. */
export const MAX_PURGE_ATTEMPTS = 20;

const MISSING_CODES = new Set(["NOT_FOUND", "ROUTE_NOT_FOUND", "PLUGIN_NOT_FOUND"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Calls `route` on `pluginId` in-process with a JSON body. Never throws. */
export async function callTarget(
	caller: PluginCaller,
	pluginId: string,
	route: string,
	body: Record<string, unknown>,
): Promise<CallOutcome> {
	try {
		const request = new Request(`http://localhost/_emdash/api/plugins/${pluginId}/${route}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const result = await caller.handlePluginApiRoute(pluginId, "POST", `/${route}`, request);
		if (result.success) return { kind: "data", data: result.data };
		const code = result.error?.code ?? "ERROR";
		const message = result.error?.message ?? "";
		// A sandboxed plugin without the route throws "Route not found: …".
		if (MISSING_CODES.has(code) || result.status === 404 || /^Route not found/.test(message))
			return { kind: "missing", code };
		return {
			kind: "error",
			code,
			...(typeof result.status === "number" ? { status: result.status } : {}),
		};
	} catch (error) {
		console.error(`[emdash-readers] ${pluginId} ${route} threw:`, error);
		return { kind: "error", code: "EXCEPTION" };
	}
}

/** The body every target gets. */
function accountBody(account: AccountRef): Record<string, unknown> {
	return { userId: account.userId, email: account.email };
}

// ---------------------------------------------------------------------------
// Purge

export type PurgeStep =
	| {
			pluginId: string;
			ok: true;
			deleted: Record<string, number>;
			/** Extra counts a target reported (such as payments' `cancelled`). */
			extra: Record<string, number>;
			attempts: number;
	  }
	| {
			pluginId: string;
			ok: false;
			/** The target's error code, `missing-route`, `incomplete` or an EmDash code. */
			error: string;
			attempts: number;
	  };

export interface PurgeRun {
	ok: boolean;
	/** One step per target that ran, in order; a failed run ends with the failed step. */
	steps: PurgeStep[];
	/** The first target that failed. */
	failed: Extract<PurgeStep, { ok: false }> | null;
	/** Targets not called because an earlier one failed. */
	skipped: string[];
}

/** Non-negative integer counts from a `deleted` object (or the old notify number). */
function counts(value: unknown, fallbackKey: string): Record<string, number> {
	if (typeof value === "number" && Number.isFinite(value)) return { [fallbackKey]: value };
	if (!isRecord(value)) return {};
	const out: Record<string, number> = {};
	for (const [key, n] of Object.entries(value))
		if (typeof n === "number" && Number.isFinite(n)) out[key] = n;
	return out;
}

type PurgeAnswer =
	| { ok: true; deleted: Record<string, number>; extra: Record<string, number> }
	| { ok: false; error: string };

/** Reads one purge answer in the contract shape, or the old `{ deleted: n }` shape. */
export function readPurgeAnswer(data: unknown): PurgeAnswer {
	if (!isRecord(data)) return { ok: false, error: "unexpected-answer" };
	if (data.ok === true) {
		const extra: Record<string, number> = {};
		for (const [key, value] of Object.entries(data))
			if (key !== "ok" && key !== "deleted" && typeof value === "number") extra[key] = value;
		return { ok: true, deleted: counts(data.deleted, "items"), extra };
	}
	if (data.ok === false)
		return {
			ok: false,
			error: typeof data.error === "string" && data.error ? data.error : "failed",
		};
	// emdash-notify up to 0.2: `{ deleted: <number> }` and no `ok`.
	if (!("ok" in data) && typeof data.deleted === "number")
		return { ok: true, deleted: counts(data.deleted, "items"), extra: {} };
	return { ok: false, error: "unexpected-answer" };
}

/** Purges one target, calling it again while it answers `incomplete`. */
export async function purgeTarget(
	caller: PluginCaller,
	pluginId: string,
	account: AccountRef,
	maxAttempts = MAX_PURGE_ATTEMPTS,
): Promise<PurgeStep> {
	const total: Record<string, number> = {};
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const outcome = await callTarget(caller, pluginId, "account/purge", accountBody(account));
		if (outcome.kind === "missing")
			return { pluginId, ok: false, error: "missing-route", attempts: attempt };
		if (outcome.kind === "error")
			return { pluginId, ok: false, error: outcome.code, attempts: attempt };
		const answer = readPurgeAnswer(outcome.data);
		if (answer.ok) {
			for (const [key, n] of Object.entries(answer.deleted)) total[key] = (total[key] ?? 0) + n;
			return { pluginId, ok: true, deleted: total, extra: answer.extra, attempts: attempt };
		}
		if (answer.error !== "incomplete")
			return { pluginId, ok: false, error: answer.error, attempts: attempt };
		// Partial progress: some targets report what they deleted so far.
		const partial = isRecord(outcome.data) ? counts(outcome.data.deleted, "items") : {};
		for (const [key, n] of Object.entries(partial)) total[key] = (total[key] ?? 0) + n;
	}
	return { pluginId, ok: false, error: "incomplete", attempts: maxAttempts };
}

/**
 * Purges every target in order and stops at the first failure, so nothing
 * after it runs. Purges are idempotent: running the whole list again later
 * finishes the job.
 */
export async function runPurges(
	caller: PluginCaller,
	targets: readonly string[],
	account: AccountRef,
	maxAttempts = MAX_PURGE_ATTEMPTS,
): Promise<PurgeRun> {
	const steps: PurgeStep[] = [];
	for (const [index, pluginId] of targets.entries()) {
		const step = await purgeTarget(caller, pluginId, account, maxAttempts);
		steps.push(step);
		if (!step.ok) return { ok: false, steps, failed: step, skipped: targets.slice(index + 1) };
	}
	return { ok: true, steps, failed: null, skipped: [] };
}

// ---------------------------------------------------------------------------
// Export

export type ExportSection =
	| { status: "ok"; data: unknown }
	/** The plugin isn't there or has no `account/export` route. */
	| { status: "unavailable"; reason: "no-export-route" }
	| { status: "error"; error: string };

/** Reads one export answer. */
export function readExportAnswer(outcome: CallOutcome): ExportSection {
	if (outcome.kind === "missing") return { status: "unavailable", reason: "no-export-route" };
	if (outcome.kind === "error") return { status: "error", error: outcome.code };
	const data = outcome.data;
	if (isRecord(data) && data.ok === true) return { status: "ok", data: data.data ?? null };
	if (isRecord(data) && data.ok === false)
		return {
			status: "error",
			error: typeof data.error === "string" && data.error ? data.error : "failed",
		};
	return { status: "error", error: "unexpected-answer" };
}

/** Each target's `account/export`, keyed by plugin ID, in order. A failure never stops the rest. */
export async function collectExports(
	caller: PluginCaller,
	targets: readonly string[],
	account: AccountRef,
): Promise<Record<string, ExportSection>> {
	const out: Record<string, ExportSection> = {};
	for (const pluginId of targets)
		out[pluginId] = readExportAnswer(
			await callTarget(caller, pluginId, "account/export", accountBody(account)),
		);
	return out;
}
