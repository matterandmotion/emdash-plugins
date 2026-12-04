/**
 * The ledger: webhook events, customers and grants in plugin storage. Every
 * write is safe under concurrent and repeated webhooks: events are recorded
 * with an insert-if-absent, customers are merged field by field, and grants
 * only move forward in time (`sourceUpdatedAt`).
 */
import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";

export type Provider = "stripe" | "patreon";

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

/** A provider customer (`customers` collection), keyed `<provider>:<customer id>`. */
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
 * a Stripe subscription (`stripe:sub_…`) or a Patreon membership
 * (`patreon:<member id>`).
 */
export interface Grant {
	provider: Provider;
	kind: "subscription" | "membership";
	sourceId: string;
	/** The customer document's key. */
	customer: string;
	/**
	 * Provider references (such as `stripe:price_123` or `patreon:<tier id>`);
	 * tiers map them to access.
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
	createdAt: string;
	updatedAt: string;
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

/**
 * Writes a grant unless the stored one was read from the provider later.
 * Returns what happened.
 */
export async function writeGrant(
	grants: TypedStore<Grant>,
	key: string,
	grant: Grant,
): Promise<"created" | "updated" | "stale"> {
	const { createdAt: _createdAt, ...changes } = grant;
	for (let attempt = 0; attempt < 3; attempt++) {
		const updated = await grants.updateIf(key, {
			where: { sourceUpdatedAt: { lt: grant.sourceUpdatedAt } },
			set: changes,
		});
		if (updated.applied) return "updated";
		const created = await grants.compareAndSet(key, null, grant);
		if (created.applied) return "created";
		const current = await grants.get(key);
		if (current && current.sourceUpdatedAt >= grant.sourceUpdatedAt) return "stale";
	}
	throw new Error(`Couldn't write ${key}`);
}
