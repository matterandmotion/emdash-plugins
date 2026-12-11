/**
 * The Patreon connection record: one document (`connections`, key
 * `patreon`) holding the creator's current token pair, the renewal state
 * machine, and the break (when the connection stopped working) with the hold
 * that keeps patrons' access meanwhile.
 *
 * Writes are `updateIf`s on single fields, so the token code (guarded by
 * `revision` and the lease) and the break code (guarded by its own fields)
 * never overwrite each other. `revision` only changes with the tokens and
 * their state.
 */
import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import { typedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";

export const CONNECTION_KEY = "patreon";
const DAY = 86_400_000;
/** How long patrons keep access after the connection breaks, at most. */
export const HOLD_MS = 14 * DAY;

/**
 * `ok`: the pair works as far as the plugin knows. `refreshing`: a run holds
 * the lease and is renewing it. `needs_reconnect`: Patreon refused to renew
 * it; nothing is renewed until new values are pasted.
 */
export type ConnectionState = "ok" | "refreshing" | "needs_reconnect";

/**
 * Why the connection is broken: `reconnect` (Patreon refused to renew the
 * token) or `refused` (Patreon refused the token when the nightly check read
 * the members, and renewing didn't help or wasn't possible).
 */
export type BreakCause = "reconnect" | "refused";

export interface PatreonConnection {
	/**
	 * The access and refresh tokens in use, encrypted (AES-GCM, with a key
	 * derived from the client secret); null when the site has no renewal
	 * values (the record then only holds a break).
	 */
	sealed: string | null;
	/** A keyed hash of the four pasted values this pair descends from. */
	pasted: string | null;
	/** When the access token expires; null when unknown (pasted, not renewed yet). */
	expiresAt: string | null;
	/** Bumped by every change to the tokens and their state (compare-and-set). */
	revision: number;
	state: ConnectionState;
	/** While `refreshing`: until when the renewing run holds the lease, and its ID. */
	leaseUntil: string | null;
	leaseId: string | null;
	/** 1 while the one recovery attempt of a lost lease runs. */
	recovery: number;
	importedAt: string | null;
	/** The last successful renewal. */
	refreshedAt: string | null;
	/** The last renewal attempt (successful or not). */
	attemptedAt: string | null;
	/** Patreon asked to wait until then (a 429). */
	retryAfter: string | null;
	lastError: string | null;
	lastErrorAt: string | null;
	/** When the break started; null while the connection works. */
	brokenAt: string | null;
	breakCause: BreakCause | null;
	/** Patreon grants valid when it broke stay valid until then. */
	holdUntil: string | null;
	/** When the connection worked again; the hold ends after the next full check. */
	fixedAt: string | null;
	/** The day (UTC) the last alert went out. */
	alertedOn: string | null;
	/** What the check of the Patreon webhook after reconnecting found. */
	webhookCheck: { at: string; result: string } | null;
	createdAt: string;
	updatedAt: string;
}

/** A record with nothing in it yet. */
export function blankConnection(now: string): PatreonConnection {
	return {
		sealed: null,
		pasted: null,
		expiresAt: null,
		revision: 0,
		state: "ok",
		leaseUntil: null,
		leaseId: null,
		recovery: 0,
		importedAt: null,
		refreshedAt: null,
		attemptedAt: null,
		retryAfter: null,
		lastError: null,
		lastErrorAt: null,
		brokenAt: null,
		breakCause: null,
		holdUntil: null,
		fixedAt: null,
		alertedOn: null,
		webhookCheck: null,
		createdAt: now,
		updatedAt: now,
	};
}

export function connectionStore(ctx: PluginContext): TypedStore<PatreonConnection> {
	return typedStore<PatreonConnection>(ctx.storage.connections);
}

/** The record with every field present (older or partial documents filled in). */
export function normalizeConnection(value: unknown): PatreonConnection | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const doc = value as Partial<PatreonConnection>;
	return { ...blankConnection(doc.createdAt ?? new Date(0).toISOString()), ...doc };
}

export async function readConnection(ctx: PluginContext): Promise<PatreonConnection | null> {
	return normalizeConnection(await connectionStore(ctx).get(CONNECTION_KEY));
}

/** The hold in force: Patreon grants valid at `brokenAt` stay valid until `until`. */
export interface PatreonHold {
	brokenAt: string;
	until: string;
	/** Set once the connection works again (the hold then ends after a full check). */
	fixedAt: string | null;
}

export function holdOf(doc: PatreonConnection | null, now: number): PatreonHold | null {
	if (!doc?.brokenAt || !doc.holdUntil) return null;
	if (Date.parse(doc.holdUntil) <= now) return null;
	return { brokenAt: doc.brokenAt, until: doc.holdUntil, fixedAt: doc.fixedAt };
}

/** True while a break is open: broken and not working again yet. */
export function brokenNow(doc: PatreonConnection | null): boolean {
	return Boolean(doc?.brokenAt && !doc.fixedAt);
}

/**
 * The one-shot task that follows a change of the connection: the alert
 * when it broke; the webhook check and a fresh full check when it works again.
 */
export const CONNECTION_TASK = "patreon-connection";

// ---------------------------------------------------------------------------
// The hold, cached in memory for access checks

/**
 * How long access checks keep the hold in memory (per process, or per
 * sandbox isolate). A check reads the record only when the reader has a
 * Patreon grant past its end that is still marked active, and at most this
 * often; this plugin's own writes to the record refresh it at once.
 */
export const HOLD_CACHE_MS = 60_000;

let cachedHold: { hold: PatreonHold | null; at: number } | null = null;

/** Remembers the hold a freshly read or written record gives (only the hold, never the tokens). */
export function rememberHold(doc: PatreonConnection | null, now = Date.now()): PatreonHold | null {
	const hold = holdOf(doc, now);
	cachedHold = { hold, at: now };
	return hold;
}

/** Forgets the cached hold (tests). */
export function forgetHold(): void {
	cachedHold = null;
}

/**
 * The hold in force, from memory when read in the last `HOLD_CACHE_MS`,
 * otherwise from the record (one bridge call, taken from `calls` when
 * given; without a call left there's no hold).
 */
export async function currentHold(
	ctx: PluginContext,
	now = Date.now(),
	calls?: { take(count?: number): boolean },
): Promise<PatreonHold | null> {
	const age = cachedHold ? now - cachedHold.at : -1;
	if (cachedHold && age >= 0 && age < HOLD_CACHE_MS) {
		const hold = cachedHold.hold;
		return hold && Date.parse(hold.until) > now ? hold : null;
	}
	if (calls && !calls.take()) return null;
	return rememberHold(await readConnection(ctx), now);
}
