/**
 * Orders and revocations. An order is written once per payment
 * (insert-if-absent), so a repeated delivery never counts a payment twice.
 * Refunds and disputes only move an order forward (more refunded, or
 * disputed). A revocation is a field of its own on the grant, which provider
 * syncs never write, so it sticks until an admin clears it.
 */
import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { Grant, Order, OrderStatus } from "./ledger.js";

/** Writes an order unless one exists for the payment. */
export async function writeOrder(
	orders: TypedStore<Order>,
	key: string,
	order: Order,
): Promise<"created" | "exists"> {
	const created = await orders.compareAndSet(key, null, order);
	return created.applied ? "created" : "exists";
}

/**
 * Records a refund or dispute on an order: the refunded amount only grows,
 * and a disputed order stays disputed. Returns whether anything changed.
 */
export async function markOrder(
	orders: TypedStore<Order>,
	key: string,
	change: { status: OrderStatus; amountRefunded: number },
	now: Date,
): Promise<boolean> {
	const updatedAt = now.toISOString();
	if (change.status === "disputed") {
		const updated = await orders.updateIf(key, {
			where: { status: { in: ["paid", "partially_refunded", "refunded"] } },
			set: { status: "disputed", updatedAt },
		});
		return updated.applied;
	}
	const updated = await orders.updateIf(key, {
		where: {
			status: { in: ["paid", "partially_refunded"] },
			amountRefunded: { lt: change.amountRefunded },
		},
		set: { status: change.status, amountRefunded: change.amountRefunded, updatedAt },
	});
	if (updated.applied) return true;
	// Disputed, or a later refund was recorded first: keep the larger amount only.
	const amount = await orders.updateIf(key, {
		where: { amountRefunded: { lt: change.amountRefunded } },
		set: { amountRefunded: change.amountRefunded, updatedAt },
	});
	return amount.applied;
}

/**
 * Takes access away: sets `revokedReason` on the grant. When the grant isn't
 * stored yet and a `stub` is given, writes the stub (no access, revoked), so
 * the grant a later event writes stays revoked too.
 */
export async function revokeGrant(
	grants: TypedStore<Grant>,
	key: string,
	reason: string,
	now: Date,
	stub?: Grant,
): Promise<"revoked" | "stubbed" | "missing"> {
	const stamp = now.toISOString();
	const set = { revokedReason: reason, revokedAt: stamp, updatedAt: stamp };
	const updated = await grants.updateIf(key, { where: {}, set });
	if (updated.applied) return "revoked";
	if (!stub) return "missing";
	const created = await grants.compareAndSet(key, null, { ...stub, ...set });
	if (created.applied) return "stubbed";
	// Written meanwhile.
	return (await grants.updateIf(key, { where: {}, set })).applied ? "revoked" : "missing";
}

/** The stand-in for a subscription grant revoked before the plugin saw the subscription. */
export function revokedStub(
	provider: Grant["provider"],
	kind: Grant["kind"],
	sourceId: string,
	customer: string,
	now: Date,
): Grant {
	const stamp = now.toISOString();
	return {
		provider,
		kind,
		sourceId,
		customer,
		refs: [],
		status: "ended",
		providerStatus: "unknown",
		validUntil: stamp,
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 0,
		createdAt: stamp,
		updatedAt: stamp,
	};
}

/** Parses a grant key from the admin (`stripe:sub_…`, `patreon:<id>`, `kofi:<id>`, `manual:<id>`). */
export function parseGrantKey(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const key = value.trim();
	return /^(stripe|patreon|kofi|manual):[A-Za-z0-9_.:-]{1,200}$/.test(key) ? key : null;
}

/** An order as `account/export` and the admin show it. */
export function orderView(order: Order) {
	return {
		provider: order.provider,
		paymentId: order.paymentId,
		kind: order.kind,
		amount: order.amount,
		currency: order.currency,
		status: order.status,
		amountRefunded: order.amountRefunded,
		refs: order.refs,
		email: order.email,
		visibility: order.visibility,
		name: order.name,
		message: order.message,
		paidAt: order.paidAt,
	};
}

/** What `account/purge` keeps of an order: totals, with nothing that names the reader. */
export function anonymisedOrder(order: Order, now: Date): Order {
	return {
		provider: order.provider,
		paymentId: null,
		kind: order.kind,
		amount: order.amount,
		currency: order.currency,
		status: order.status,
		amountRefunded: order.amountRefunded,
		refs: [],
		customer: null,
		userId: null,
		email: null,
		visibility: "private",
		name: null,
		message: null,
		// The day only, so the time can't be matched against the provider's records.
		paidAt: `${order.paidAt.slice(0, 10)}T00:00:00.000Z`,
		createdAt: now.toISOString(),
		updatedAt: now.toISOString(),
		anonymised: true,
	};
}

/** A random key for an anonymised order (`anon:<32 hex digits>`). */
export function anonymousKey(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return `anon:${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
