/**
 * Stripe in the plugin: the webhook route and what each event changes.
 *
 * - Subscription events re-read the subscription and write its grant.
 * - A one-off checkout (`mode=payment`) re-reads the session, with its line
 *   items and the payment's latest charge, then writes the order and, for a
 *   purchase, a product grant. A payment refunded or disputed before this
 *   event arrived is recorded as such at once.
 * - `charge.refunded` and `charge.dispute.created` mark the payment's order
 *   and revoke the grant behind the payment: the product grant, or for an
 *   invoice payment the subscription's grant. Since API version
 *   `2025-03-31.basil` a Charge no longer names its invoice, so the invoice
 *   is found through the payment intent's invoice payments
 *   (`GET /v1/invoice_payments?payment[payment_intent]=…`, invoice expanded),
 *   whose invoice names the subscription under `parent.subscription_details`.
 *   Payloads from endpoints on older versions still carry `charge.invoice`,
 *   which is read with `GET /v1/invoices/:id`.
 */
import type { PluginContext } from "emdash/plugin";
import { errorMessage, stores, text } from "./context.js";
import {
	customerChanges,
	customerKey,
	eventKey,
	failEvent,
	finishEvent,
	type Grant,
	grantKey,
	mergeDocument,
	type Order,
	orderKey,
	recordEvent,
	writeGrant,
} from "./ledger.js";
import { markOrder, revokedStub, revokeGrant, writeOrder } from "./orders.js";
import {
	chargeOutcome,
	isCustomerId,
	readCharge,
	readInvoice,
	readInvoicePayments,
	readPaymentSession,
	readStripeEvent,
	readSubscription,
	type StripeCharge,
	type StripeClient,
	type StripeEvent,
	type StripePayment,
	stripeAction,
	stripeClient,
	subscriptionAccess,
	verifyStripeSignature,
} from "./providers/stripe.js";
import { loadSettings, type PaymentsSettings } from "./settings.js";
import { isPurgedCustomer, revival } from "./tombstones.js";

const DAY = 86_400_000;
const STALE_NOTE = "A newer state was already recorded.";

type Outcome = { state: "applied" | "ignored"; object: string | null; note: string };

export function stripe(ctx: PluginContext, settings: PaymentsSettings): StripeClient | null {
	if (!settings.stripeSecretKey || !ctx.http) return null;
	return stripeClient(ctx.http, settings.stripeSecretKey);
}

function requireStripe(ctx: PluginContext, settings: PaymentsSettings): StripeClient {
	const client = stripe(ctx, settings);
	if (!client) throw new Error("No Stripe API key, so Stripe can't be read.");
	return client;
}

/**
 * Creates the customer or merges what's known about it. Returns null, and
 * writes nothing, when the customer belonged to an account that was deleted
 * (a purge tombstone), so no later event writes the user ID or email back.
 */
async function saveCustomer(
	ctx: PluginContext,
	customerId: string,
	known: { email: string | null; userId: string | null },
	now: Date,
): Promise<string | null> {
	const key = customerKey("stripe", customerId);
	const { customers, tombstones } = stores(ctx);
	if (await isPurgedCustomer(tombstones, key)) return null;
	const stamp = now.toISOString();
	await mergeDocument(
		customers,
		key,
		{
			provider: "stripe",
			providerId: customerId,
			email: null,
			userId: null,
			createdAt: stamp,
			updatedAt: stamp,
		},
		customerChanges(known, now),
	);
	return key;
}

const PURGED_NOTE =
	"The customer belonged to an account that was deleted, so nothing about them is kept.";

// ---------------------------------------------------------------------------
// Subscriptions

/**
 * Re-reads a subscription from Stripe and writes its customer and grant. A
 * subscription that gives no access and that the ledger doesn't have (one
 * that ended before it was seen, or whose reader deleted their account)
 * writes nothing, as the Patreon reconcile does for past patrons.
 */
async function syncSubscription(
	ctx: PluginContext,
	settings: PaymentsSettings,
	subscriptionId: string,
	hints: { userId: string | null; email: string | null },
	now: Date,
): Promise<Outcome> {
	const fetched = await requireStripe(ctx, settings).getSubscription(subscriptionId);
	if (!fetched.ok) throw new Error(`Stripe: ${fetched.message}`);
	const readAt = Date.now();
	const subscription = readSubscription(fetched.data);
	if (!subscription || !isCustomerId(subscription.customerId)) {
		return { state: "ignored", object: subscriptionId, note: "Unreadable subscription." };
	}
	const { grants, tombstones } = stores(ctx);
	const key = grantKey("stripe", subscription.id);
	const access = subscriptionAccess(subscription, { graceDays: settings.graceDays, now });
	if (access.status === "ended" && !(await grants.get(key))) {
		return {
			state: "ignored",
			object: subscription.id,
			note: `${subscription.status}: no access, and no membership recorded, so nothing is kept.`,
		};
	}
	const customer = await saveCustomer(
		ctx,
		subscription.customerId,
		{
			email: subscription.customerEmail ?? hints.email,
			userId: hints.userId ?? subscription.userId,
		},
		now,
	);
	if (!customer) {
		const live = access.status === "active";
		if (live) ctx.log.warn(`Stripe ${subscription.id} is live for a deleted account's customer.`);
		return {
			state: "ignored",
			object: subscription.id,
			note: live ? `${PURGED_NOTE} Cancel the subscription in Stripe.` : PURGED_NOTE,
		};
	}
	const stamp = now.toISOString();
	const written = await writeGrant(
		grants,
		key,
		{
			provider: "stripe",
			kind: "subscription",
			sourceId: subscription.id,
			customer,
			refs: subscription.priceIds.map((price) => `stripe:${price}`),
			status: access.status,
			providerStatus: subscription.status,
			validUntil: access.validUntil,
			periodEnd:
				subscription.periodEnd === null ? null : new Date(subscription.periodEnd).toISOString(),
			cancelAtPeriodEnd: subscription.cancelAtPeriodEnd || subscription.cancelAt !== null,
			sourceUpdatedAt: readAt,
			createdAt: stamp,
			updatedAt: stamp,
		},
		revival(tombstones),
	);
	const note =
		written === "stale"
			? STALE_NOTE
			: `${subscription.status}: access ${access.status === "active" ? `until ${access.validUntil}` : "ended"}.`;
	return { state: "applied", object: subscription.id, note };
}

// ---------------------------------------------------------------------------
// One-off payments

/** A product grant's end: none, unless every price bought limits it (`access_days`). */
export function productValidUntil(payment: Pick<StripePayment, "prices">, paidAt: number) {
	const days = payment.prices.map((price) => price.accessDays);
	if (days.length === 0 || days.some((value) => value === null)) return null;
	return new Date(paidAt + Math.max(...(days as number[])) * DAY).toISOString();
}

/** Re-reads a one-off checkout and writes its customer, order and product grant. */
async function applyPayment(
	ctx: PluginContext,
	settings: PaymentsSettings,
	sessionId: string,
	now: Date,
): Promise<Outcome> {
	const fetched = await requireStripe(ctx, settings).getCheckoutSession(sessionId);
	if (!fetched.ok) {
		if (fetched.status === 404) {
			return { state: "ignored", object: sessionId, note: "Stripe has no such session." };
		}
		throw new Error(`Stripe: ${fetched.message}`);
	}
	const readAt = Date.now();
	const payment = readPaymentSession(fetched.data);
	if (!payment) return { state: "ignored", object: sessionId, note: "Unreadable session." };
	if (payment.paymentStatus === "unpaid") {
		return {
			state: "ignored",
			object: sessionId,
			note: "Not paid yet: checkout.session.async_payment_succeeded follows when it is.",
		};
	}
	if (!payment.currency) return { state: "ignored", object: sessionId, note: "No currency." };
	// A fully discounted checkout has no payment intent: the session stands for it.
	const paymentId = payment.paymentIntentId ?? payment.sessionId;
	const customer = payment.customerId
		? await saveCustomer(
				ctx,
				payment.customerId,
				{ email: payment.email, userId: payment.userId },
				now,
			)
		: null;
	// A deleted account's customer: the order keeps the amount, not the person.
	const purged = payment.customerId !== null && customer === null;
	const outcome = payment.charge
		? chargeOutcome(payment.charge)
		: { status: "paid" as const, revoke: null };
	const stamp = now.toISOString();
	const paidAt = payment.created ?? readAt;
	const refs =
		payment.kind === "product" ? payment.prices.map((price) => `stripe:${price.id}`) : [];
	const order: Order = {
		provider: "stripe",
		paymentId,
		kind: payment.kind,
		amount: payment.amount,
		currency: payment.currency,
		status: outcome.status,
		amountRefunded: payment.charge?.amountRefunded ?? 0,
		refs,
		customer,
		userId: purged ? null : payment.userId,
		email: purged ? null : payment.email,
		visibility: "private",
		name: null,
		message: purged ? null : payment.message,
		paidAt: new Date(paidAt).toISOString(),
		createdAt: stamp,
		updatedAt: stamp,
	};
	const { orders, grants } = stores(ctx);
	const written = await writeOrder(orders, orderKey("stripe", paymentId), order);
	const notes = [
		`${payment.kind === "tip" ? "Tip" : "Purchase"} of ${payment.amount} ${payment.currency}${outcome.status === "paid" ? "" : ` (${outcome.status})`}${written === "exists" ? " already recorded" : ""}.`,
	];
	if (purged) notes.push(PURGED_NOTE);
	if (payment.kind === "product" && refs.length > 0) {
		if (purged) {
			// No access for anyone: the account is gone.
		} else if (!customer) {
			notes.push("No Stripe customer, so no access: turn on customer creation.");
		} else {
			const key = grantKey("stripe", paymentId);
			const grant: Grant = {
				provider: "stripe",
				kind: "product",
				sourceId: paymentId,
				customer,
				refs,
				status: "active",
				providerStatus: "paid",
				validUntil: productValidUntil(payment, paidAt),
				periodEnd: null,
				cancelAtPeriodEnd: false,
				sourceUpdatedAt: readAt,
				createdAt: stamp,
				updatedAt: stamp,
			};
			const result = await writeGrant(grants, key, grant, revival(stores(ctx).tombstones));
			if (outcome.revoke) {
				await revokeGrant(grants, key, outcome.revoke, now);
				notes.push(`Access revoked: ${outcome.revoke}.`);
			} else if (result === "stale") {
				notes.push(STALE_NOTE);
			}
		}
	}
	return { state: "applied", object: paymentId, note: notes.join(" ") };
}

// ---------------------------------------------------------------------------
// Refunds and disputes

/** What a refund or dispute says about the payment. */
interface ChargeChange {
	paymentIntentId: string | null;
	invoiceId: string | null;
	amountRefunded: number;
	/** The disputed charge, to read when its order isn't recorded (disputes carry no metadata). */
	chargeId?: string | null;
	/** From the charge, when it was read (refunds carry it). */
	customerId?: string | null;
	checkoutKind?: StripeCharge["checkoutKind"];
}

/**
 * Marks the payment's order and revokes the grant behind it. Partial refunds
 * only mark the order.
 *
 * A charge made by the plugin's own one-off checkout (its metadata says so)
 * whose order isn't recorded yet is a refund or dispute that overtook the
 * checkout's own event (or arrived while it was being applied): it fails
 * with a 500, so Stripe sends it again once the order exists, and the order
 * and the access are both corrected through the normal path. A payment that
 * is neither the plugin's checkout nor an invoice payment (a charge the
 * plugin didn't make) is ignored.
 */
async function applyChargeChange(
	ctx: PluginContext,
	settings: PaymentsSettings,
	payment: ChargeChange,
	outcome: ReturnType<typeof chargeOutcome>,
	now: Date,
): Promise<Outcome> {
	const { orders, grants, tombstones } = stores(ctx);
	const pi = payment.paymentIntentId;
	if (pi) {
		const key = orderKey("stripe", pi);
		const order = await orders.get(key);
		if (order) {
			await markOrder(
				orders,
				key,
				{ status: outcome.status, amountRefunded: payment.amountRefunded },
				now,
			);
			let note = `Order ${outcome.status}.`;
			if (outcome.revoke && order.kind === "product") {
				const revoked = await revokeGrant(grants, grantKey("stripe", pi), outcome.revoke, now);
				if (revoked !== "missing") note += ` Access revoked: ${outcome.revoke}.`;
			}
			return { state: "applied", object: pi, note };
		}
	}
	let { checkoutKind, customerId } = payment;
	if (checkoutKind === undefined && payment.chargeId) {
		const fetched = await requireStripe(ctx, settings).getCharge(payment.chargeId);
		if (!fetched.ok) throw new Error(`Stripe: ${fetched.message}`);
		const charge = readCharge(fetched.data);
		checkoutKind = charge?.checkoutKind ?? null;
		customerId = charge?.customerId ?? null;
	}
	if (pi && checkoutKind) {
		if (customerId && (await isPurgedCustomer(tombstones, customerKey("stripe", customerId)))) {
			return { state: "ignored", object: pi, note: PURGED_NOTE };
		}
		throw new Error(
			`The ${checkoutKind === "tip" ? "tip" : "purchase"} behind ${pi} isn't recorded yet; Stripe sends this again.`,
		);
	}
	if (!outcome.revoke) {
		return { state: "ignored", object: pi, note: "A partial refund: access unchanged." };
	}
	// An invoice payment: find its subscription.
	const client = requireStripe(ctx, settings);
	let invoice: { subscriptionId: string | null; customerId: string | null } | null = null;
	if (payment.invoiceId) {
		const fetched = await client.getInvoice(payment.invoiceId);
		if (!fetched.ok && fetched.status !== 404) throw new Error(`Stripe: ${fetched.message}`);
		invoice = fetched.ok ? readInvoice(fetched.data) : null;
	} else if (pi) {
		const fetched = await client.listInvoicePayments(pi);
		if (!fetched.ok) throw new Error(`Stripe: ${fetched.message}`);
		invoice = readInvoicePayments(fetched.data);
	}
	if (!invoice?.subscriptionId) {
		return { state: "ignored", object: pi, note: "Not a payment the plugin recorded." };
	}
	const sub = invoice.subscriptionId;
	const customer = invoice.customerId ? customerKey("stripe", invoice.customerId) : "";
	if (customer && (await isPurgedCustomer(tombstones, customer))) {
		return { state: "ignored", object: sub, note: PURGED_NOTE };
	}
	const revoked = await revokeGrant(
		grants,
		grantKey("stripe", sub),
		outcome.revoke,
		now,
		revokedStub("stripe", "subscription", sub, customer, now),
	);
	return {
		state: "applied",
		object: sub,
		note: `Subscription access revoked: ${outcome.revoke}${revoked === "stubbed" ? " (before the subscription was seen)" : ""}.`,
	};
}

async function applyStripeEvent(
	ctx: PluginContext,
	settings: PaymentsSettings,
	event: StripeEvent,
	now: Date,
): Promise<Outcome> {
	const action = stripeAction(event);
	const { customers } = stores(ctx);
	switch (action.kind) {
		case "ignore":
			return { state: "ignored", object: null, note: action.note };
		case "customer": {
			const updated = await customers.updateIf(customerKey("stripe", action.customerId), {
				where: {},
				set: customerChanges({ email: action.email }, now),
			});
			return updated.applied
				? { state: "applied", object: action.customerId, note: "Customer details updated." }
				: { state: "ignored", object: action.customerId, note: "Not a supporter's customer." };
		}
		case "checkout": {
			const hints = { userId: action.userId, email: action.email };
			// The subscription's sync writes the customer (or, for one that gives no access, nothing).
			if (action.subscriptionId) {
				return syncSubscription(ctx, settings, action.subscriptionId, hints, now);
			}
			const saved = await saveCustomer(ctx, action.customerId, hints, now);
			return saved
				? { state: "applied", object: action.customerId, note: "Customer linked." }
				: { state: "ignored", object: action.customerId, note: PURGED_NOTE };
		}
		case "subscription":
			return syncSubscription(
				ctx,
				settings,
				action.subscriptionId,
				{ userId: null, email: null },
				now,
			);
		case "payment":
			return applyPayment(ctx, settings, action.sessionId, now);
		case "refund": {
			const { charge } = action;
			return applyChargeChange(ctx, settings, charge, chargeOutcome(charge), now);
		}
		case "dispute": {
			let change: ChargeChange = {
				paymentIntentId: action.paymentIntentId,
				invoiceId: null,
				amountRefunded: 0,
				chargeId: action.chargeId,
			};
			if (!change.paymentIntentId && action.chargeId) {
				const fetched = await requireStripe(ctx, settings).getCharge(action.chargeId);
				if (!fetched.ok) throw new Error(`Stripe: ${fetched.message}`);
				const charge = readCharge(fetched.data);
				change = {
					...change,
					paymentIntentId: charge?.paymentIntentId ?? null,
					customerId: charge?.customerId ?? null,
					checkoutKind: charge?.checkoutKind ?? null,
				};
			}
			return applyChargeChange(
				ctx,
				settings,
				change,
				{ status: "disputed", revoke: "disputed" },
				now,
			);
		}
	}
}

export async function stripeWebhook(
	input: unknown,
	signature: string | undefined,
	ctx: PluginContext,
) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.stripeWebhookSecret) return text(503, "Stripe isn't set up on this site.");
	const body = input instanceof Uint8Array ? input : new Uint8Array();
	const valid = await verifyStripeSignature(settings.stripeWebhookSecret, signature, body);
	if (!valid) return text(400, "Invalid signature.");

	let event: StripeEvent | null = null;
	try {
		event = readStripeEvent(JSON.parse(new TextDecoder().decode(body)));
	} catch {
		event = null;
	}
	if (!event) return text(400, "Not a Stripe event.");

	const { events } = stores(ctx);
	const key = eventKey("stripe", event.id);
	const now = new Date();
	const seen = await recordEvent(events, key, {
		provider: "stripe",
		eventId: event.id,
		type: event.type,
		state: "received",
		receivedAt: now.toISOString(),
		appliedAt: null,
		attempts: 1,
		object: null,
		note: null,
		lastError: null,
	});
	if (seen === "done") return text(200, "Already handled.");

	try {
		const outcome = await applyStripeEvent(ctx, settings, event, now);
		await finishEvent(events, key, outcome.state, outcome, new Date());
		return text(200, outcome.state === "applied" ? "Applied." : "Ignored.");
	} catch (error) {
		const message = errorMessage(error);
		ctx.log.error(`Stripe event ${event.id} (${event.type}) failed: ${message}`);
		try {
			await failEvent(events, key, message);
		} catch {
			// The delivery is retried either way.
		}
		return text(500, "Couldn't apply the event; Stripe will retry.");
	}
}
