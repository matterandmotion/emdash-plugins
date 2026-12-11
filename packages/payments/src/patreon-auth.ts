/**
 * The creator's Patreon token, renewed by the plugin.
 *
 * With all four renewal values pasted (client ID and secret, Creator's
 * Access Token and Creator's Refresh Token), the pair in use lives in one
 * record (`patreon-record.ts`), encrypted with a key derived from the client
 * secret. Patreon's refresh tokens are single use: every renewal returns a
 * new pair and the old refresh token stops working, so a renewal must never
 * run twice at once and the new pair must be saved before anything else.
 *
 * - **Pasting wins.** A keyed hash of the four pasted values is kept with
 *   the pair. Different values are imported as a new revision (clearing
 *   `needs_reconnect`) and renewed at once, which checks the client ID and
 *   secret and learns the token's lifetime. Saving the same values again
 *   changes nothing.
 * - **When:** the nightly check renews when under 7 days remain (an unknown
 *   expiry counts as due); after a 401 from the API a request re-reads the
 *   record first (another run may have renewed), then renews at most once
 *   (not within 10 minutes of the last attempt) and retries once.
 * - **Lease:** a run takes the lease with a compare-and-set on `revision`
 *   and marks the record `refreshing` before calling Patreon; a run that
 *   finds the lease taken keeps using the current token. A lease that
 *   expired while `refreshing` gets exactly one recovery attempt; a second
 *   lost lease means `needs_reconnect`, since the refresh token may be spent.
 * - **Saving:** the new pair is written in one guarded write straight after
 *   Patreon answers, retried up to three times; the exchange is never
 *   repeated.
 * - **Errors:** a 400 or 401 from the token endpoint means
 *   `needs_reconnect` (and a break, `patreon-hold.ts`): no more renewals
 *   until new values are pasted. A 429, a 5xx or a network error keeps the
 *   state for the next nightly check (after `retry_after_seconds`).
 *
 * Without the four values the plugin uses the pasted access token as is,
 * as before renewal existed.
 */
import { fromHex, hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { Calls } from "./context.js";
import {
	blankConnection,
	CONNECTION_KEY,
	CONNECTION_TASK,
	type ConnectionState,
	connectionStore,
	HOLD_MS,
	holdOf,
	normalizeConnection,
	type PatreonConnection,
	rememberHold,
} from "./patreon-record.js";
import {
	type RefusalDecision,
	type RenewalResult,
	renewTokens,
	type TokenSource,
} from "./providers/patreon.js";
import {
	missingRenewalValues,
	type PatreonRenewalValues,
	type PaymentsSettings,
	patreonRenewal,
} from "./settings.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** How long a renewing run holds the lease. */
export const LEASE_MS = 2 * MINUTE;
/** The nightly check renews the token once fewer days than this remain. */
export const RENEW_WITHIN_MS = 7 * DAY;
/** The lifetime assumed when Patreon's answer has no `expires_in`. */
export const ASSUMED_LIFETIME_MS = 7 * DAY;
/** After a 401, no renewal within this long of the last attempt. */
export const COOLDOWN_MS = 10 * MINUTE;
/** Writes of a renewed pair (the write is retried once, never the exchange). */
const SAVE_ATTEMPTS = 2;
/**
 * Bridge calls a renewal may make: the lease, the exchange, two saves and a
 * re-read after a failed one, then a log line or scheduling the connection
 * task (which sends the alert, or checks the webhook after a fix).
 */
export const RENEWAL_CALLS = 6;

export interface TokenPair {
	accessToken: string;
	refreshToken: string;
}

export type RenewalOutcome =
	/** A new pair was saved. */
	| "renewed"
	/** A new pair arrived but couldn't be saved: this run uses it; the record keeps the old one. */
	| "unsaved"
	/** Patreon refused (a 400 or 401): the record is `needs_reconnect`. */
	| "refused"
	/** Patreon was busy or unreachable: tried again at the next nightly check. */
	| "failed"
	/** Another run holds the lease, or changed the record first. */
	| "busy"
	/** Patreon asked to wait (a 429's `retry_after_seconds`). */
	| "rate-limited"
	/** Patreon refused earlier; nothing is renewed until new values are pasted. */
	| "needs-reconnect"
	/** Not enough bridge calls left in this invocation. */
	| "no-budget"
	/** The site doesn't have the four renewal values. */
	| "unavailable";

type Reason = "import" | "scheduled" | "unauthorized" | "manual" | "recovery";

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function randomId(): string {
	return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

function within(stamp: string | null, ms: number, now: number): boolean {
	if (!stamp) return false;
	const at = Date.parse(stamp);
	return Number.isFinite(at) && now - at >= 0 && now - at < ms;
}

export function leaseExpired(doc: PatreonConnection, now = Date.now()): boolean {
	return !doc.leaseUntil || Date.parse(doc.leaseUntil) <= now;
}

/** True when the nightly check should renew: fewer than 7 days left, or the expiry is unknown. */
export function renewalDue(doc: PatreonConnection, now = Date.now()): boolean {
	return doc.expiresAt === null || Date.parse(doc.expiresAt) - now < RENEW_WITHIN_MS;
}

function pastedPair(values: PatreonRenewalValues): TokenPair {
	return { accessToken: values.accessToken, refreshToken: values.refreshToken };
}

// ---------------------------------------------------------------------------
// The pasted values' hash, and the sealed pair

/** A keyed hash (HMAC-SHA256 under the client secret) of the four pasted values. */
export async function pastedFingerprint(values: PatreonRenewalValues): Promise<string> {
	return toHex(
		await hmacSha256(
			values.clientSecret,
			`patreon-pasted\n${values.clientId}\n${values.accessToken}\n${values.refreshToken}`,
		),
	);
}

const SEAL_SALT = utf8("emdash-payments patreon tokens");
const SEAL_DATA = utf8("patreon token pair v1");

async function sealingKey(values: PatreonRenewalValues): Promise<CryptoKey> {
	const base = await crypto.subtle.importKey("raw", utf8(values.clientSecret), "HKDF", false, [
		"deriveKey",
	]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: SEAL_SALT, info: utf8(values.clientId) },
		base,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

/** Encrypts a pair: `v1.<iv hex>.<ciphertext hex>`. */
export async function sealPair(values: PatreonRenewalValues, pair: TokenPair): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = utf8(JSON.stringify({ a: pair.accessToken, r: pair.refreshToken }));
	const sealed = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: SEAL_DATA },
		await sealingKey(values),
		plain,
	);
	return `v1.${toHex(iv)}.${toHex(new Uint8Array(sealed))}`;
}

/** Decrypts a sealed pair; null when it can't be (another client secret, or damaged). */
export async function unsealPair(
	values: PatreonRenewalValues,
	sealed: string | null,
): Promise<TokenPair | null> {
	const [version, ivHex, dataHex] = sealed?.split(".") ?? [];
	if (version !== "v1" || !ivHex || !dataHex) return null;
	try {
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: fromHex(ivHex), additionalData: SEAL_DATA },
			await sealingKey(values),
			fromHex(dataHex),
		);
		const pair = JSON.parse(new TextDecoder().decode(plain)) as { a?: unknown; r?: unknown };
		return typeof pair.a === "string" && typeof pair.r === "string"
			? { accessToken: pair.a, refreshToken: pair.r }
			: null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Messages (shown in the overview and the alert; never a token or a secret)

function refusedMessage(result: Extract<RenewalResult, { ok: false }>): string {
	const code = result.code ?? `HTTP ${result.status}`;
	if (result.code === "invalid_client" || result.code === "unauthorized_client") {
		return `Patreon refused the client ID or secret (${code}). Check both on Patreon's client page and paste them again.`;
	}
	if (result.code === "invalid_grant") {
		return `Patreon refused the refresh token (${code}): it was already used or replaced, for example by "Refresh token" on Patreon's client page or by another tool using the same client. Paste the client's current Creator's Access Token and Creator's Refresh Token.`;
	}
	return `Patreon refused to renew the token (${code}). Paste the client's current Creator's Access Token and Creator's Refresh Token, and check the client ID and secret.`;
}

function retryMessage(result: Extract<RenewalResult, { ok: false }>): string {
	if (result.status === 429) {
		return `Patreon is limiting requests${result.retryAfterSeconds ? ` (it asked to wait ${result.retryAfterSeconds} s)` : ""}; the renewal is tried again at the next nightly check.`;
	}
	if (result.status === 0) {
		return "Couldn't reach Patreon to renew the token; it's tried again at the next nightly check.";
	}
	if (result.status >= 500) {
		return `Patreon answered ${result.status} to the renewal; it's tried again at the next nightly check.`;
	}
	return `Patreon's answer to the renewal couldn't be read (${result.status}); it's tried again at the next nightly check.`;
}

const LOST_TWICE =
	"A renewal was interrupted twice, so Patreon may already have used the refresh token. Paste the client's current Creator's Access Token and Creator's Refresh Token.";

// ---------------------------------------------------------------------------

/**
 * The token for one invocation (a webhook delivery, a cron run, an admin
 * request). It is the `TokenSource` of `patreonClient`: it reads the record
 * once, imports newly pasted values, recovers a lost lease, and decides what
 * to do after a 401. It renews at most once per invocation, and counts its
 * bridge calls on `calls`, leaving `reserve` of them for the caller.
 */
export class PatreonAuth implements TokenSource {
	readonly values: PatreonRenewalValues | null;
	/** The record as last read or written. */
	doc: PatreonConnection | null = null;
	private pair: TokenPair | null = null;
	private loading: Promise<void> | null = null;
	private attempted = false;
	/** Newly pasted values another run's write beat: used as pasted, not renewed here. */
	private importLost = false;
	/** What this invocation's renewal did, once it made one. */
	renewal: RenewalOutcome | null = null;

	constructor(
		private readonly ctx: PluginContext,
		private readonly settings: PaymentsSettings,
		readonly calls: Calls = new Calls(Number.POSITIVE_INFINITY),
		private readonly reserve = 0,
	) {
		this.values = patreonRenewal(settings);
	}

	/** Calls this object may still use. */
	private get spare(): number {
		return this.calls.left - this.reserve;
	}

	/** True when the site has the four values, so the plugin renews the token itself. */
	get renews(): boolean {
		return this.values !== null;
	}

	async current(): Promise<string | null> {
		await this.load();
		if (!this.values) return this.settings.patreonAccessToken;
		return this.pair?.accessToken ?? null;
	}

	/** Reads the record (once per invocation), imports new values, and recovers a lost lease. */
	load(): Promise<void> {
		this.loading ??= this.loadOnce();
		return this.loading;
	}

	private async loadOnce(): Promise<void> {
		this.calls.use();
		this.doc = normalizeConnection(await connectionStore(this.ctx).get(CONNECTION_KEY));
		rememberHold(this.doc);
		const values = this.values;
		if (!values) return;
		const fingerprint = await pastedFingerprint(values);
		if (this.doc?.pasted !== fingerprint) {
			const imported = await this.importPasted(values, fingerprint);
			if (imported === "imported") {
				// Renewing at once checks the client ID and secret and learns the expiry.
				await this.renew("import");
				return;
			}
			if (imported === "lost") {
				this.importLost = true;
				this.pair = pastedPair(values);
				return;
			}
		}
		const stored = await unsealPair(values, this.doc?.sealed ?? null);
		this.pair = stored ?? pastedPair(values);
		if (this.doc?.state === "refreshing" && leaseExpired(this.doc)) await this.recover();
	}

	/**
	 * Writes newly pasted values as a new revision (one try): `imported`;
	 * `theirs` when another run imported the same values first; `lost` when
	 * the record changed otherwise meanwhile.
	 */
	private async importPasted(
		values: PatreonRenewalValues,
		fingerprint: string,
	): Promise<"imported" | "theirs" | "lost"> {
		const store = connectionStore(this.ctx);
		const stamp = new Date().toISOString();
		const fields = {
			sealed: await sealPair(values, pastedPair(values)),
			pasted: fingerprint,
			expiresAt: null,
			state: "ok" as ConnectionState,
			leaseUntil: null,
			leaseId: null,
			recovery: 0,
			importedAt: stamp,
			refreshedAt: null,
			attemptedAt: null,
			retryAfter: null,
			lastError: null,
			lastErrorAt: null,
			updatedAt: stamp,
		};
		const doc = this.doc;
		this.calls.use();
		if (!doc) {
			const fresh: PatreonConnection = { ...blankConnection(stamp), ...fields, revision: 1 };
			if ((await store.compareAndSet(CONNECTION_KEY, null, fresh)).applied) {
				this.doc = fresh;
				this.pair = pastedPair(values);
				return "imported";
			}
		} else {
			const updated = await store.updateIf(CONNECTION_KEY, {
				where: { revision: doc.revision },
				set: { ...fields, revision: doc.revision + 1 },
			});
			if (updated.applied) {
				this.doc = normalizeConnection(updated.data);
				this.pair = pastedPair(values);
				return "imported";
			}
		}
		this.calls.use();
		this.doc = normalizeConnection(await store.get(CONNECTION_KEY));
		rememberHold(this.doc);
		return this.doc?.pasted === fingerprint ? "theirs" : "lost";
	}

	/** Reads the record again (another run may have renewed or broken it). */
	private async reread(): Promise<void> {
		this.calls.use();
		this.doc = normalizeConnection(await connectionStore(this.ctx).get(CONNECTION_KEY));
		rememberHold(this.doc);
		if (this.values && this.doc?.sealed) {
			const pair = await unsealPair(this.values, this.doc.sealed);
			if (pair) this.pair = pair;
		}
	}

	/** A retry with another token (counted: it's one more request). */
	private retryWith(token: string): RefusalDecision {
		this.calls.use();
		return { retry: token };
	}

	/**
	 * After a 401: re-read the record (another run may have renewed), renew
	 * at most once (not within the cooldown), and say whether to retry.
	 */
	async refused(token: string): Promise<RefusalDecision> {
		if (!this.values) return { conclusive: true };
		if (this.spare < 2) return { conclusive: false };
		await this.reread();
		if (this.pair && this.pair.accessToken !== token) return this.retryWith(this.pair.accessToken);
		const doc = this.doc;
		if (!doc) return { conclusive: false };
		const now = Date.now();
		if (doc.state === "needs_reconnect") return { conclusive: true };
		let outcome: RenewalOutcome;
		if (doc.state === "refreshing") {
			if (!leaseExpired(doc, now)) return { conclusive: false };
			outcome = await this.recover();
		} else {
			// Renewed a moment ago and still refused: renewing again won't help.
			if (this.attempted || within(doc.refreshedAt, COOLDOWN_MS, now)) {
				return { conclusive: true };
			}
			// A renewal was tried a moment ago and failed: wait for the cooldown.
			if (within(doc.attemptedAt, COOLDOWN_MS, now)) return { conclusive: false };
			outcome = await this.renew("unauthorized");
		}
		if (this.pair && this.pair.accessToken !== token && this.spare >= 1) {
			return this.retryWith(this.pair.accessToken);
		}
		return { conclusive: outcome === "refused" || outcome === "needs-reconnect" };
	}

	/** The nightly check: renews when under 7 days remain (or the expiry is unknown). */
	async renewIfDue(now = Date.now()): Promise<RenewalOutcome | null> {
		await this.load();
		if (!this.values || !this.doc) return null;
		if (this.attempted) return this.renewal;
		if (this.doc.state !== "ok" || !renewalDue(this.doc, now)) return null;
		return this.renew("scheduled");
	}

	/** "Renew now" on the overview: renews whatever the expiry and the cooldown. */
	async renewNow(): Promise<RenewalOutcome> {
		await this.load();
		if (!this.values || !this.doc) return "unavailable";
		if (this.attempted) return this.renewal ?? "busy";
		if (this.doc.state === "refreshing") {
			return leaseExpired(this.doc) ? this.recover() : "busy";
		}
		return this.renew("manual");
	}

	private async recover(): Promise<RenewalOutcome> {
		const doc = this.doc;
		if (!doc) return "unavailable";
		if (doc.recovery < 1) return this.renew("recovery");
		// The one recovery attempt was lost too.
		if (this.attempted) return this.renewal ?? "busy";
		this.attempted = true;
		const stamp = new Date().toISOString();
		this.calls.use();
		const marked = await connectionStore(this.ctx).updateIf(CONNECTION_KEY, {
			where: { revision: doc.revision },
			set: {
				...this.brokenFields(doc, stamp),
				state: "needs_reconnect",
				leaseUntil: null,
				leaseId: null,
				recovery: 0,
				revision: doc.revision + 1,
				lastError: LOST_TWICE,
				lastErrorAt: stamp,
				updatedAt: stamp,
			},
		});
		if (!marked.applied) {
			await this.reread();
			this.renewal = "busy";
			return "busy";
		}
		this.doc = normalizeConnection(marked.data);
		rememberHold(this.doc);
		await this.connectionTask(stamp);
		this.renewal = "refused";
		return "refused";
	}

	/** Schedules the connection task (the alert, or the webhook check after a fix). */
	private async connectionTask(stamp: string): Promise<void> {
		this.calls.use();
		await this.ctx.cron?.schedule(CONNECTION_TASK, { schedule: stamp });
	}

	/** The break fields a `needs_reconnect` write sets (an open break keeps its start and hold). */
	private brokenFields(doc: PatreonConnection, stamp: string) {
		return {
			breakCause: "reconnect" as const,
			brokenAt: doc.brokenAt ?? stamp,
			holdUntil: doc.brokenAt ? doc.holdUntil : iso(Date.parse(stamp) + HOLD_MS),
			fixedAt: null,
		};
	}

	private async renew(reason: Reason): Promise<RenewalOutcome> {
		const values = this.values;
		const doc = this.doc;
		const pair = this.pair;
		if (!values || !doc || !pair || !this.ctx.http) return "unavailable";
		if (this.attempted) return this.renewal ?? "busy";
		if (this.importLost) return "busy";
		const now = Date.now();
		if (doc.state === "needs_reconnect") return "needs-reconnect";
		if (doc.state === "refreshing" && (reason !== "recovery" || !leaseExpired(doc, now))) {
			return "busy";
		}
		if (doc.retryAfter && Date.parse(doc.retryAfter) > now) return "rate-limited";
		if (this.spare < RENEWAL_CALLS + (reason === "unauthorized" ? 1 : 0)) return "no-budget";
		this.attempted = true;
		this.renewal = await this.exchange(values, doc, pair, reason, now);
		return this.renewal;
	}

	private async exchange(
		values: PatreonRenewalValues,
		doc: PatreonConnection,
		pair: TokenPair,
		reason: Reason,
		now: number,
	): Promise<RenewalOutcome> {
		const store = connectionStore(this.ctx);
		const leaseId = randomId();
		this.calls.use();
		const taken = await store.updateIf(CONNECTION_KEY, {
			where: { revision: doc.revision },
			set: {
				state: "refreshing",
				leaseUntil: iso(now + LEASE_MS),
				leaseId,
				recovery: reason === "recovery" ? 1 : 0,
				revision: doc.revision + 1,
				attemptedAt: iso(now),
				updatedAt: iso(now),
			},
		});
		if (!taken.applied) {
			// Another run renewed, imported or took the lease first: use what it left.
			await this.reread();
			return "busy";
		}
		const held = normalizeConnection(taken.data) ?? doc;
		this.doc = held;
		this.calls.use();
		const result = await renewTokens(this.ctx.http as NonNullable<PluginContext["http"]>, {
			clientId: values.clientId,
			clientSecret: values.clientSecret,
			refreshToken: pair.refreshToken,
		});
		const stamp = new Date().toISOString();
		const released = {
			leaseUntil: null,
			leaseId: null,
			recovery: 0,
			revision: held.revision + 1,
			updatedAt: stamp,
		};
		if (result.ok) {
			const next = {
				accessToken: result.accessToken,
				refreshToken: result.refreshToken ?? pair.refreshToken,
			};
			// This run uses the new token whatever happens to the write.
			this.pair = next;
			const fixes = held.brokenAt !== null && !held.fixedAt && held.breakCause === "reconnect";
			const lifetime = result.expiresIn !== null ? result.expiresIn * 1000 : ASSUMED_LIFETIME_MS;
			const saved = await this.save(held, leaseId, {
				...released,
				sealed: await sealPair(values, next),
				expiresAt: iso(Date.now() + lifetime),
				state: "ok",
				refreshedAt: stamp,
				retryAfter: null,
				lastError: null,
				lastErrorAt: null,
				...(fixes ? { fixedAt: stamp } : {}),
			});
			if (saved === "saved") {
				if (fixes) await this.connectionTask(stamp);
				return "renewed";
			}
			if (saved === "failed") {
				this.calls.use();
				this.ctx.log.error(
					"Patreon renewed the access token, but the plugin couldn't save the new pair. It's used for this request only; the next renewal will probably need new values pasted.",
				);
			}
			return "unsaved";
		}
		if (result.kind === "refused") {
			const saved = await this.save(held, leaseId, {
				...released,
				...this.brokenFields(held, stamp),
				state: "needs_reconnect",
				lastError: refusedMessage(result),
				lastErrorAt: stamp,
			});
			if (saved === "saved") await this.connectionTask(stamp);
			return "refused";
		}
		await this.save(held, leaseId, {
			...released,
			state: "ok",
			lastError: retryMessage(result),
			lastErrorAt: stamp,
			retryAfter: result.retryAfterSeconds
				? iso(Date.now() + result.retryAfterSeconds * 1000)
				: null,
		});
		return "failed";
	}

	/**
	 * Writes the outcome of an exchange, guarded by the lease: retried when
	 * the write fails (never the exchange). `lost` when the lease was taken
	 * over or new values were pasted meanwhile (theirs win).
	 */
	private async save(
		held: PatreonConnection,
		leaseId: string,
		set: Partial<PatreonConnection> & { updatedAt: string; revision: number },
	): Promise<"saved" | "lost" | "failed"> {
		const store = connectionStore(this.ctx);
		let threw = false;
		for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
			this.calls.use();
			try {
				const written = await store.updateIf(CONNECTION_KEY, {
					where: { revision: held.revision, leaseId },
					set,
				});
				if (written.applied) {
					this.doc = normalizeConnection(written.data);
					rememberHold(this.doc);
					return "saved";
				}
				if (!threw) return "lost";
				// A write that failed may have landed after all.
				this.calls.use();
				const current = normalizeConnection(await store.get(CONNECTION_KEY));
				if (current?.revision === set.revision && current.updatedAt === set.updatedAt) {
					this.doc = current;
					rememberHold(current);
					return "saved";
				}
				return "lost";
			} catch {
				threw = true;
			}
		}
		return "failed";
	}
}

// ---------------------------------------------------------------------------
// What the overview shows (never a token, a secret or the hash)

export interface ConnectionView {
	/** True when the site has the four values, so the plugin renews the token itself. */
	renews: boolean;
	/** Renewal values still missing, by their names on the settings page. */
	missing: string[];
	state: ConnectionState | null;
	/** True while a run holds the lease. */
	renewing: boolean;
	expiresAt: string | null;
	importedAt: string | null;
	refreshedAt: string | null;
	attemptedAt: string | null;
	retryAfter: string | null;
	lastError: string | null;
	lastErrorAt: string | null;
	/** The open or recently fixed break, with its hold. */
	broken: {
		since: string;
		cause: "reconnect" | "refused" | null;
		holdUntil: string | null;
		/** True while patrons' access is held. */
		holding: boolean;
		fixedAt: string | null;
	} | null;
	webhookCheck: { at: string; result: string } | null;
}

export function connectionView(
	settings: PaymentsSettings,
	doc: PatreonConnection | null,
	now = Date.now(),
): ConnectionView {
	const renews = patreonRenewal(settings) !== null;
	const tokens = renews && doc?.sealed ? doc : null;
	return {
		renews,
		missing: settings.patreonAccessToken ? missingRenewalValues(settings) : [],
		state: tokens?.state ?? null,
		renewing: tokens?.state === "refreshing" && !leaseExpired(tokens, now),
		expiresAt: tokens?.expiresAt ?? null,
		importedAt: tokens?.importedAt ?? null,
		refreshedAt: tokens?.refreshedAt ?? null,
		attemptedAt: tokens?.attemptedAt ?? null,
		retryAfter: tokens?.retryAfter ?? null,
		lastError: tokens?.lastError ?? null,
		lastErrorAt: tokens?.lastErrorAt ?? null,
		broken: doc?.brokenAt
			? {
					since: doc.brokenAt,
					cause: doc.breakCause,
					holdUntil: doc.holdUntil,
					holding: holdOf(doc, now) !== null,
					fixedAt: doc.fixedAt,
				}
			: null,
		webhookCheck: doc?.webhookCheck ?? null,
	};
}
