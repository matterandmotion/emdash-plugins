import type { TypedStore as Store } from "@matterandmotion/emdash-plugin-toolkit";
import { subscriptionId } from "./tokens.js";

export type SubscriptionStatus = "pending" | "active" | "unsubscribed" | "bounced" | "complained";

export interface Subscription {
	email: string;
	scope: string;
	status: SubscriptionStatus;
	createdAt: string;
	updatedAt: string;
	confirmedAt: string | null;
	confirmationSentAt: string | null;
	/**
	 * `supporters` records only: the keyed hash of the site user whose address
	 * this is (`userKey`), when site code named one, so account deletion finds
	 * the reader's other addresses.
	 */
	user?: string | null;
}

/** A confirmation email isn't sent again for the same subscription within this window. */
export const CONFIRMATION_INTERVAL_MS = 10 * 60 * 1000;

export type SubscribeOutcome = "send-confirmation" | "already-active" | "throttled";

/**
 * Records a subscription request. New and inactive subscriptions become
 * pending and need a confirmation email; active ones are left alone.
 */
export async function requestSubscription(
	store: Store<Subscription>,
	email: string,
	scope: string,
	now: Date,
): Promise<{ id: string; outcome: SubscribeOutcome }> {
	const id = await subscriptionId(email, scope);
	const iso = now.toISOString();
	const existing = await store.get(id);
	if (!existing) {
		const created = await store.compareAndSet(id, null, {
			email,
			scope,
			status: "pending",
			createdAt: iso,
			updatedAt: iso,
			confirmedAt: null,
			confirmationSentAt: iso,
		});
		// A concurrent request created it first and sent the email.
		return { id, outcome: created.applied ? "send-confirmation" : "throttled" };
	}
	if (existing.status === "active") return { id, outcome: "already-active" };
	const lastSent = existing.confirmationSentAt ? Date.parse(existing.confirmationSentAt) : 0;
	if (now.getTime() - lastSent < CONFIRMATION_INTERVAL_MS) return { id, outcome: "throttled" };
	await store.put(id, { ...existing, status: "pending", updatedAt: iso, confirmationSentAt: iso });
	return { id, outcome: "send-confirmation" };
}

/** Activates a subscription. Clicking a confirmation link is consent, whatever the earlier status. */
export async function activate(
	store: Store<Subscription>,
	id: string,
	now: Date,
): Promise<Subscription | null> {
	const existing = await store.get(id);
	if (!existing) return null;
	if (existing.status === "active") return existing;
	const iso = now.toISOString();
	const active: Subscription = { ...existing, status: "active", confirmedAt: iso, updatedAt: iso };
	await store.put(id, active);
	return active;
}

/** Creates or reactivates a subscription the reader proved they own (from a manage link). */
export async function subscribeConfirmed(
	store: Store<Subscription>,
	email: string,
	scope: string,
	now: Date,
): Promise<void> {
	const id = await subscriptionId(email, scope);
	const iso = now.toISOString();
	const existing = await store.get(id);
	if (existing?.status === "active") return;
	await store.put(id, {
		email,
		scope,
		status: "active",
		createdAt: existing?.createdAt ?? iso,
		updatedAt: iso,
		confirmedAt: iso,
		confirmationSentAt: existing?.confirmationSentAt ?? null,
	});
}

export async function listForEmail(
	store: Store<Subscription>,
	email: string,
): Promise<Array<{ id: string; data: Subscription }>> {
	const { items } = await store.query({ where: { email }, limit: 100 });
	return items;
}

/** Sets a status on the given subscriptions, skipping ones already in it. */
export async function setStatus(
	store: Store<Subscription>,
	items: ReadonlyArray<{ id: string; data: Subscription }>,
	status: SubscriptionStatus,
	now: Date,
): Promise<number> {
	const changed = items
		.filter((item) => item.data.status !== status)
		.map((item) => ({ id: item.id, data: { ...item.data, status, updatedAt: now.toISOString() } }));
	if (changed.length > 0) await store.putMany(changed);
	return changed.length;
}
