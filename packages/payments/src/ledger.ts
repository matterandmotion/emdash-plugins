/**
 * The ledger: webhook events, customers and grants in plugin storage. Every
 * write is safe under concurrent and repeated webhooks: events are recorded
 * with an insert-if-absent, customers are merged field by field, and grants
 * only move forward in time (`sourceUpdatedAt`).
 */
import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { Revocation } from "./tombstones.js";

/** Payment providers, plus `manual` for access an admin grants by hand. */
export type Provider = "stripe" | "patreon" | "kofi" | "manual";

export type EventState = "received" | "applied" | "ignored";

/** One provider webhook event (`events` collection), keyed `<provider>:<event id>`. */
export interface EventRecord {
	provider: Provider;
	eventId: string;
	type: string;
	state: EventState;
	receivedAt: string;
	appliedAt: string | null;
	/** Deliveries handled, including retries after a failure. */
	attempts: number;
	/** The provider object the event was about, such as a subscription ID. */
	object: string | null;
	/** Why the event was ignored, or what it changed. */
	note: string | null;
	/** The last failure, while the provider retries. */
	lastError: string | null;
}

/**
 * A provider customer (`customers` collection), keyed `<provider>:<customer id>`.
 * Ko-fi has no customer IDs: its supporters are `kofi:<first 32 hex digits of
 * the SHA-256 of their email>`. Readers an admin grants access by hand are
 * `manual:user-<user id>` or `manual:email-<first 32 hex digits of the SHA-256
 * of the email>`.
 */
export interface Customer {
	provider: Provider;
	providerId: string;
	/** Lowercased email the provider has for them, if any. */
	email: string | null;
	/** The site user who started the checkout, if known. */
	userId: string | null;
	createdAt: string;
	updatedAt: string;
}

export type GrantStatus = "active" | "ended";

/**
 * What a customer pays for (`grants` collection), keyed `<provider>:<source id>`:
 * a Stripe subscription (`stripe:sub_…`), a Stripe one-off purchase
 * (`stripe:pi_…`), a Patreon membership (`patreon:<member id>`), a Ko-fi
 * membership (`kofi:member-<email hash>`), a Ko-fi shop order
 * (`kofi:<transaction id>`), or access an admin granted by hand
 * (`manual:<customer id>.tier-<slug>` or `.product-<slug>`).
 */
export interface Grant {
	provider: Provider;
	kind: "subscription" | "membership" | "product";
	sourceId: string;
	/** The customer document's key. */
	customer: string;
	/**
	 * Provider references (such as `stripe:price_123` or `patreon:<tier id>`);
	 * tiers map them to access. A manual grant names its tier or product
	 * directly (`tier:<slug>`, `product:<slug>`).
	 */
	refs: string[];
	status: GrantStatus;
	/** The provider's own status, such as `active`, `past_due`, `canceled` or `active_patron`. */
	providerStatus: string;
	/** Access ends at this time; null never ends. */
	validUntil: string | null;
	/** End of the paid period, for "renews on" and "ends on". */
	periodEnd: string | null;
	/** True when the supporter cancelled and the grant ends with the period. */
	cancelAtPeriodEnd: boolean;
	/** When the provider state was read (ms); older state never overwrites newer. */
	sourceUpdatedAt: number;
	/**
	 * Why access was taken away (`refunded`, `disputed`, or an admin's reason).
	 * Sticky: provider events and the reconcile never write it, so only an
	 * admin clears it (`grants/clear-revocation`). Absent or null: not revoked.
	 */
	revokedReason?: string | null;
	revokedAt?: string | null;
	/** Manual grants: the admin's note, and the admin who granted it. */
	note?: string | null;
	grantedBy?: string | null;
	createdAt: string;
	updatedAt: string;
}

export type OrderKind = "tip" | "product" | "donation" | "shop" | "commission";

export type OrderStatus = "paid" | "partially_refunded" | "refunded" | "disputed";

/**
 * One completed one-off payment (`orders` collection), keyed
 * `<provider>:<payment id>` (`stripe:pi_…`, `kofi:<transaction id>`). No card
 * or address data. `account/purge` replaces a reader's orders with anonymised
 * totals keyed `anon:<random>`.
 */
export interface Order {
	provider: Provider;
	/** The provider's payment ID; null once anonymised. */
	paymentId: string | null;
	kind: OrderKind;
	/** In the currency's smallest unit (cents). */
	amount: number;
	/** Lowercase ISO 4217 code. */
	currency: string;
	status: OrderStatus;
	/** Refunded so far, in the smallest unit. */
	amountRefunded: number;
	/** What was bought (`stripe:price_…`, `kofi:shop:<code>`); empty for tips and donations. */
	refs: string[];
	/** The customer document's key, the site user and the email, when known. */
	customer: string | null;
	userId: string | null;
	email: string | null;
	/**
	 * `public` when the supporter made the payment public (Ko-fi's `is_public`):
	 * the opt-in supporter wall lists those, with name and message.
	 */
	visibility: "public" | "private";
	name: string | null;
	message: string | null;
	paidAt: string;
	createdAt: string;
	updatedAt: string;
	/** True for the anonymised totals `account/purge` keeps. */
	anonymised?: boolean;
}

export function eventKey(provider: Provider, eventId: string): string {
	return `${provider}:${eventId}`;
}

export function customerKey(provider: Provider, customerId: string): string {
	return `${provider}:${customerId}`;
}

export function grantKey(provider: Provider, sourceId: string): string {
	return `${provider}:${sourceId}`;
}

export function orderKey(provider: Provider, paymentId: string): string {
	return `${provider}:${paymentId}`;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** A lowercased, trimmed email address, or null. */
export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const email = value.trim().toLowerCase();
	return EMAIL.test(email) && email.length <= 254 ? email : null;
}

/**
 * Records a webhook delivery. Returns `new` the first time, `retry` when an
 * earlier delivery failed before it was applied, and `done` when it was
 * already applied or ignored.
 */
export async function recordEvent(
	events: TypedStore<EventRecord>,
	key: string,
	fresh: EventRecord,
): Promise<"new" | "retry" | "done"> {
	const created = await events.compareAndSet(key, null, fresh);
	if (created.applied) return "new";
	const retried = await events.updateIf(key, {
		where: { state: "received" },
		delta: { attempts: { inc: 1 } },
	});
	return retried.applied ? "retry" : "done";
}

/** Marks an event applied or ignored. Only a `received` event changes. */
export async function finishEvent(
	events: TypedStore<EventRecord>,
	key: string,
	state: Exclude<EventState, "received">,
	details: { object?: string | null; note?: string | null },
	now: Date,
): Promise<void> {
	await events.updateIf(key, {
		where: { state: "received" },
		set: {
			state,
			appliedAt: now.toISOString(),
			object: details.object ?? null,
			note: details.note ?? null,
			lastError: null,
		},
	});
}

/** Notes a failure on a received event; the provider retries the delivery. */
export async function failEvent(
	events: TypedStore<EventRecord>,
	key: string,
	error: string,
): Promise<void> {
	await events.updateIf(key, {
		where: { state: "received" },
		set: { lastError: error.slice(0, 500) },
	});
}

/**
 * Creates a document or merges `set` into it, field by field, so concurrent
 * writers never erase each other's fields. `fresh` holds the fields a new
 * document starts with.
 */
export async function mergeDocument<T extends object>(
	store: TypedStore<T>,
	key: string,
	fresh: T,
	set: Partial<T>,
): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await store.updateIf(key, { where: {}, set });
		if (updated.applied) return;
		const created = await store.compareAndSet(key, null, { ...fresh, ...set });
		if (created.applied) return;
	}
	throw new Error(`Couldn't write ${key}`);
}

/** Customer fields worth writing: only the ones we know, so unknowns never erase. */
export function customerChanges(
	known: { email?: string | null; userId?: string | null },
	now: Date,
): Partial<Customer> {
	const set: Partial<Customer> = { updatedAt: now.toISOString() };
	if (known.email) set.email = known.email;
	if (known.userId) set.userId = known.userId;
	return set;
}

/** A grant's fields a provider sync may write: never `createdAt` or a revocation. */
export function grantChanges(grant: Grant): Partial<Grant> {
	const { createdAt: _createdAt, revokedReason: _reason, revokedAt: _at, ...changes } = grant;
	return changes;
}

/** Where `writeGrant` finds a revocation to re-apply to a grant it creates. */
export interface RevivedRevocation {
	/** Looked up only when the grant has to be created (one bridge call). */
	lookup?: (key: string) => Promise<Revocation | null>;
	/** Already known: no lookup. */
	known?: Revocation | null;
}

/**
 * Writes a grant unless the stored one was read from the provider later.
 * A revocation on the stored grant stays. A grant created anew gets the
 * revocation a deleted account's grant of the same key had (`revived`, from
 * the tombstones), so deleting an account never lifts a revocation. Returns
 * what happened.
 */
export async function writeGrant(
	grants: TypedStore<Grant>,
	key: string,
	grant: Grant,
	revived: RevivedRevocation = {},
): Promise<"created" | "updated" | "stale"> {
	const changes = grantChanges(grant);
	let revocation: Revocation | null | undefined = revived.known;
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await grants.updateIf(key, {
			where: { sourceUpdatedAt: { lt: grant.sourceUpdatedAt } },
			set: changes,
		});
		if (updated.applied) return "updated";
		if (revocation === undefined) revocation = revived.lookup ? await revived.lookup(key) : null;
		const created = await grants.compareAndSet(
			key,
			null,
			revocation ? { ...grant, revokedReason: revocation.reason, revokedAt: revocation.at } : grant,
		);
		if (created.applied) return "created";
		const current = await grants.get(key);
		if (current && current.sourceUpdatedAt >= grant.sourceUpdatedAt) return "stale";
	}
	throw new Error(`Couldn't write ${key}`);
}
