/**
 * Stripe, through `fetch` (no SDK): webhook signatures, reading events and
 * subscriptions, and the few API calls the plugin makes. Requests pin an API
 * version, so the objects re-read from Stripe have a known shape; webhook
 * payloads arrive in the endpoint's own version, so only their stable fields
 * are read.
 */
import {
	hmacSha256,
	timingSafeEqualStrings,
	toHex,
	utf8,
} from "@matterandmotion/emdash-plugin-toolkit";
import { RENEWAL_LEEWAY_MS } from "../access.js";
import type { GrantStatus } from "../ledger.js";

export { RENEWAL_LEEWAY_MS };

export const STRIPE_API = "https://api.stripe.com/v1";
/** Subscription billing periods live on subscription items from this version on. */
export const STRIPE_VERSION = "2025-03-31.basil";
/** Stripe's own default tolerance for signature timestamps. */
const TOLERANCE_SECONDS = 5 * 60;
const DAY = 86_400_000;

const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{1,200}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,200}$/;
const EVENT_ID = /^evt_[A-Za-z0-9]{1,200}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,255}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9]{1,200}$/;
const CHARGE_ID = /^(ch|py)_[A-Za-z0-9]{1,200}$/;
const INVOICE_ID = /^in_[A-Za-z0-9]{1,200}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{1,200}$/;
const CURRENCY = /^[a-z]{3}$/;
/** The longest access a price's `access_days` metadata may give (100 years). */
const MAX_ACCESS_DAYS = 36_500;

export function isSubscriptionId(value: unknown): value is string {
	return typeof value === "string" && SUBSCRIPTION_ID.test(value);
}

export function isCustomerId(value: unknown): value is string {
	return typeof value === "string" && CUSTOMER_ID.test(value);
}

export function isPaymentIntentId(value: unknown): value is string {
	return typeof value === "string" && PAYMENT_INTENT_ID.test(value);
}

export function isChargeId(value: unknown): value is string {
	return typeof value === "string" && CHARGE_ID.test(value);
}

export function isSessionId(value: unknown): value is string {
	return typeof value === "string" && SESSION_ID.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** An ID from a field that is either the ID or the expanded object. */
function idOf(value: unknown): string | null {
	if (typeof value === "string") return value;
	const object = record(value);
	return typeof object?.id === "string" ? object.id : null;
}

function userIdOf(value: unknown): string | null {
	return typeof value === "string" && USER_ID.test(value) ? value : null;
}

function emailOf(value: unknown): string | null {
	return typeof value === "string" && value.includes("@") ? value.trim().toLowerCase() : null;
}

function amountOf(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function currencyOf(value: unknown): string | null {
	return typeof value === "string" && CURRENCY.test(value.toLowerCase())
		? value.toLowerCase()
		: null;
}

function seconds(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : null;
}

// ---------------------------------------------------------------------------
// Webhook signatures

/** The timestamp and `v1` signatures of a `Stripe-Signature` header. */
export function parseSignatureHeader(
	header: string | undefined,
): { timestamp: number; signatures: string[] } | null {
	if (!header) return null;
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const part of header.split(",")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		const key = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (key === "t" && /^\d{1,12}$/.test(value)) timestamp = Number(value);
		else if (key === "v1" && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
	}
	return timestamp !== null && signatures.length > 0 ? { timestamp, signatures } : null;
}

/**
 * Checks a webhook: an HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the
 * endpoint's signing secret, sent hex-encoded as `v1`. Several `v1` values are
 * listed while a secret rotates; any match counts.
 */
export async function verifyStripeSignature(
	secret: string,
	header: string | undefined,
	body: Uint8Array,
	nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
	const parsed = parseSignatureHeader(header);
	if (!secret || !parsed) return false;
	if (Math.abs(nowSeconds - parsed.timestamp) > TOLERANCE_SECONDS) return false;
	const prefix = utf8(`${parsed.timestamp}.`);
	const signed = new Uint8Array(prefix.length + body.length);
	signed.set(prefix);
	signed.set(body, prefix.length);
	const expected = toHex(await hmacSha256(utf8(secret), signed));
	return parsed.signatures.some((signature) => timingSafeEqualStrings(signature, expected));
}

// ---------------------------------------------------------------------------
// Events

export interface StripeEvent {
	id: string;
	type: string;
	livemode: boolean;
	/** `data.object`; null for thin events, which carry no snapshot. */
	object: Record<string, unknown> | null;
}

export function readStripeEvent(payload: unknown): StripeEvent | null {
	const event = record(payload);
	if (!event || typeof event.id !== "string" || !EVENT_ID.test(event.id)) return null;
	if (typeof event.type !== "string" || event.type.length > 200) return null;
	return {
		id: event.id,
		type: event.type,
		livemode: event.livemode === true,
		object: record(record(event.data)?.object),
	};
}

export type StripeAction =
	/** A finished checkout: links the customer to the site user who started it. */
	| {
			kind: "checkout";
			customerId: string;
			userId: string | null;
			email: string | null;
			subscriptionId: string | null;
	  }
	/** A finished one-off payment checkout: re-read the session, then record the order. */
	| { kind: "payment"; sessionId: string }
	/** A charge was refunded, in full or in part. */
	| { kind: "refund"; charge: StripeCharge }
	/** A charge was disputed (a chargeback). */
	| { kind: "dispute"; disputeId: string; chargeId: string | null; paymentIntentId: string | null }
	/** Something changed on a subscription: re-read it. */
	| { kind: "subscription"; subscriptionId: string }
	/** A customer's details changed. */
	| { kind: "customer"; customerId: string; email: string | null }
	| { kind: "ignore"; note: string };

const SUBSCRIPTION_EVENTS = new Set([
	"customer.subscription.created",
	"customer.subscription.updated",
	"customer.subscription.deleted",
	"customer.subscription.paused",
	"customer.subscription.resumed",
	"customer.subscription.pending_update_applied",
	"customer.subscription.pending_update_expired",
]);

const INVOICE_EVENTS = new Set([
	"invoice.paid",
	"invoice.payment_failed",
	"invoice.payment_action_required",
	"invoice.marked_uncollectible",
]);

/** The subscription an invoice bills, in older and newer API versions. */
function invoiceSubscription(invoice: Record<string, unknown>): string | null {
	const direct = idOf(invoice.subscription);
	if (direct) return direct;
	const details = record(record(invoice.parent)?.subscription_details);
	return idOf(details?.subscription);
}

/** What the plugin does about an event. */
export function stripeAction(event: StripeEvent): StripeAction {
	const object = event.object;
	if (!object) {
		return { kind: "ignore", note: "Thin event: point a snapshot-payload endpoint at this site." };
	}
	if (
		event.type === "checkout.session.completed" ||
		event.type === "checkout.session.async_payment_succeeded"
	) {
		if (object.mode === "payment") {
			const id = idOf(object.id);
			return isSessionId(id)
				? { kind: "payment", sessionId: id }
				: { kind: "ignore", note: "No checkout session ID." };
		}
		if (object.mode !== "subscription") {
			return { kind: "ignore", note: `Checkout mode ${String(object.mode)} isn't used.` };
		}
		const customerId = idOf(object.customer);
		if (!isCustomerId(customerId)) return { kind: "ignore", note: "Checkout without a customer." };
		const subscriptionId = idOf(object.subscription);
		return {
			kind: "checkout",
			customerId,
			userId: userIdOf(object.client_reference_id),
			email: emailOf(record(object.customer_details)?.email) ?? emailOf(object.customer_email),
			subscriptionId: isSubscriptionId(subscriptionId) ? subscriptionId : null,
		};
	}
	if (SUBSCRIPTION_EVENTS.has(event.type)) {
		const id = idOf(object.id);
		return isSubscriptionId(id)
			? { kind: "subscription", subscriptionId: id }
			: { kind: "ignore", note: "No subscription ID." };
	}
	if (INVOICE_EVENTS.has(event.type)) {
		const id = invoiceSubscription(object);
		return isSubscriptionId(id)
			? { kind: "subscription", subscriptionId: id }
			: { kind: "ignore", note: "Not a subscription invoice." };
	}
	if (event.type === "charge.refunded") {
		const charge = readCharge(object);
		return charge ? { kind: "refund", charge } : { kind: "ignore", note: "Unreadable charge." };
	}
	if (event.type === "charge.dispute.created") {
		const disputeId = idOf(object.id);
		const chargeId = idOf(object.charge);
		const paymentIntentId = idOf(object.payment_intent);
		if (!disputeId || (!isChargeId(chargeId) && !isPaymentIntentId(paymentIntentId))) {
			return { kind: "ignore", note: "Unreadable dispute." };
		}
		return {
			kind: "dispute",
			disputeId,
			chargeId: isChargeId(chargeId) ? chargeId : null,
			paymentIntentId: isPaymentIntentId(paymentIntentId) ? paymentIntentId : null,
		};
	}
	if (event.type === "customer.updated") {
		const id = idOf(object.id);
		return isCustomerId(id)
			? { kind: "customer", customerId: id, email: emailOf(object.email) }
			: { kind: "ignore", note: "No customer ID." };
	}
	return { kind: "ignore", note: `Not used: ${event.type}.` };
}

// ---------------------------------------------------------------------------
// Subscriptions

export interface StripeSubscription {
	id: string;
	/** incomplete, incomplete_expired, trialing, active, past_due, canceled, unpaid or paused. */
	status: string;
	customerId: string | null;
	/** Present when the customer was expanded. */
	customerEmail: string | null;
	/** The site user, from metadata the plugin's checkout sets. */
	userId: string | null;
	priceIds: string[];
	/** Current billing period, in milliseconds. */
	periodStart: number | null;
	periodEnd: number | null;
	cancelAtPeriodEnd: boolean;
	/** A scheduled cancellation, in milliseconds. */
	cancelAt: number | null;
}

/** Reads a subscription object (with its items; in any API version). */
export function readSubscription(value: unknown): StripeSubscription | null {
	const object = record(value);
	if (!object || !isSubscriptionId(object.id) || typeof object.status !== "string") return null;
	const itemList = record(object.items)?.data;
	const items = Array.isArray(itemList) ? itemList.map(record).filter((item) => item !== null) : [];
	const priceIds = [
		...new Set(
			items
				.map((item) => idOf(item.price))
				.filter((id): id is string => typeof id === "string" && id.startsWith("price_")),
		),
	];
	// Basil and later: periods are per item. Older versions: on the subscription.
	const starts = items.map((item) => seconds(item.current_period_start)).filter((n) => n !== null);
	const ends = items.map((item) => seconds(item.current_period_end)).filter((n) => n !== null);
	const periodStart =
		seconds(object.current_period_start) ?? (starts.length > 0 ? Math.min(...starts) : null);
	const periodEnd =
		seconds(object.current_period_end) ?? (ends.length > 0 ? Math.max(...ends) : null);
	const customer = record(object.customer);
	const metadata = record(object.metadata);
	return {
		id: object.id,
		status: object.status,
		customerId: idOf(object.customer),
		customerEmail: customer && customer.deleted !== true ? emailOf(customer.email) : null,
		userId: userIdOf(metadata?.userId),
		priceIds,
		periodStart,
		periodEnd,
		cancelAtPeriodEnd: object.cancel_at_period_end === true,
		cancelAt: seconds(object.cancel_at),
	};
}

/**
 * How long a subscription gives access:
 * - active or trialing: to the end of the paid period, plus a little leeway
 *   for the renewal, or exactly to a cancellation;
 * - past_due (a renewal failed and Stripe is retrying): `graceDays` from the
 *   start of the unpaid period;
 * - anything else (cancelled, unpaid, paused, never paid): no access.
 */
export function subscriptionAccess(
	subscription: StripeSubscription,
	options: { graceDays: number; now: Date },
): { status: GrantStatus; validUntil: string } {
	const now = options.now.getTime();
	let until = now;
	if (subscription.status === "active" || subscription.status === "trialing") {
		const end = subscription.periodEnd ?? now;
		if (subscription.cancelAt !== null) until = subscription.cancelAt;
		else if (subscription.cancelAtPeriodEnd) until = end;
		else until = end + RENEWAL_LEEWAY_MS;
	} else if (subscription.status === "past_due") {
		const start = subscription.periodStart ?? now;
		until = Math.min(
			subscription.periodEnd ?? Number.POSITIVE_INFINITY,
			start + options.graceDays * DAY,
		);
	}
	return { status: until > now ? "active" : "ended", validUntil: new Date(until).toISOString() };
}

// ---------------------------------------------------------------------------
// Prices

export function isPriceId(value: unknown): value is string {
	return typeof value === "string" && PRICE_ID.test(value);
}

export type PriceInterval = "day" | "week" | "month" | "year";

/** What the admin keeps of a Stripe price: its amount and billing interval. */
export interface StripePrice {
	id: string;
	/** `recurring` or `one_time`. */
	type: string;
	active: boolean;
	/** In the smallest currency unit; null for tiered or customer-chosen amounts. */
	amount: number | null;
	currency: string | null;
	interval: PriceInterval | null;
	intervalCount: number | null;
}

const INTERVALS = new Set(["day", "week", "month", "year"]);

/** Reads a Price object (`GET /v1/prices/:id`). */
export function readPrice(value: unknown): StripePrice | null {
	const object = record(value);
	if (!object || !isPriceId(object.id) || typeof object.type !== "string") return null;
	const recurring = record(object.recurring);
	const interval =
		typeof recurring?.interval === "string" && INTERVALS.has(recurring.interval)
			? (recurring.interval as PriceInterval)
			: null;
	const count = recurring?.interval_count;
	return {
		id: object.id,
		type: object.type,
		active: object.active !== false,
		amount:
			typeof object.unit_amount === "number" && Number.isInteger(object.unit_amount)
				? object.unit_amount
				: null,
		currency: currencyOf(object.currency),
		interval,
		intervalCount:
			typeof count === "number" && Number.isInteger(count) && count > 0 && count <= 1000
				? count
				: interval
					? 1
					: null,
	};
}

// ---------------------------------------------------------------------------
// One-off payments, refunds and disputes

export interface StripeCharge {
	id: string;
	paymentIntentId: string | null;
	/** Only in webhook payloads of API versions before basil (2025-03-31). */
	invoiceId: string | null;
	amount: number;
	amountRefunded: number;
	/** True once the whole charge is refunded. */
	refunded: boolean;
	disputed: boolean;
	/** The charge's customer (`cus_…`), if any. */
	customerId: string | null;
	/**
	 * `tip` or `product` when the plugin's own one-off checkout made the
	 * payment: Stripe copies the PaymentIntent's metadata (the plugin sets
	 * `payment_intent_data.metadata.kind`) to the Charge it creates.
	 */
	checkoutKind: "tip" | "product" | null;
}

/** Reads a Charge (in any API version). */
export function readCharge(value: unknown): StripeCharge | null {
	const object = record(value);
	const id = idOf(object?.id);
	if (!object || !isChargeId(id)) return null;
	const paymentIntentId = idOf(object.payment_intent);
	const invoiceId = idOf(object.invoice);
	const metadataKind = record(object.metadata)?.kind;
	const customerId = idOf(object.customer);
	return {
		id,
		paymentIntentId: isPaymentIntentId(paymentIntentId) ? paymentIntentId : null,
		invoiceId: typeof invoiceId === "string" && INVOICE_ID.test(invoiceId) ? invoiceId : null,
		amount: amountOf(object.amount),
		amountRefunded: amountOf(object.amount_refunded),
		refunded: object.refunded === true,
		disputed: object.disputed === true,
		customerId: isCustomerId(customerId) ? customerId : null,
		checkoutKind: metadataKind === "tip" || metadataKind === "product" ? metadataKind : null,
	};
}

/** What a charge's refunds and disputes mean for the payment's order and grant. */
export function chargeOutcome(
	charge: Pick<StripeCharge, "refunded" | "amountRefunded" | "disputed">,
): { status: "paid" | "partially_refunded" | "refunded" | "disputed"; revoke: string | null } {
	if (charge.disputed) return { status: "disputed", revoke: "disputed" };
	if (charge.refunded) return { status: "refunded", revoke: "refunded" };
	if (charge.amountRefunded > 0) return { status: "partially_refunded", revoke: null };
	return { status: "paid", revoke: null };
}

export interface StripePayment {
	sessionId: string;
	/** `paid`, `unpaid` (a delayed payment method still processing) or `no_payment_required`. */
	paymentStatus: string;
	paymentIntentId: string | null;
	customerId: string | null;
	email: string | null;
	/** The site user who started the checkout (`client_reference_id`). */
	userId: string | null;
	/** `tip` for tips; anything else bought through checkout is a product. */
	kind: "tip" | "product";
	amount: number;
	currency: string | null;
	/** Prices bought, with the access a price's `access_days` metadata limits it to. */
	prices: Array<{ id: string; accessDays: number | null }>;
	/** The payment's charge, when the payment intent and its latest charge were expanded. */
	charge: StripeCharge | null;
	/** When the session was created, in milliseconds. */
	created: number | null;
	/** A tip's message (`metadata.message`, set by the plugin's checkout). */
	message: string | null;
}

function accessDays(price: Record<string, unknown>): number | null {
	const value = record(price.metadata)?.access_days;
	const days = typeof value === "string" && /^\d{1,6}$/.test(value.trim()) ? Number(value) : value;
	return typeof days === "number" && Number.isInteger(days) && days > 0 && days <= MAX_ACCESS_DAYS
		? days
		: null;
}

/**
 * Reads a Checkout Session in payment mode, as `GET /v1/checkout/sessions/:id`
 * returns it with `line_items` and `payment_intent.latest_charge` expanded.
 */
export function readPaymentSession(value: unknown): StripePayment | null {
	const object = record(value);
	if (!object || !isSessionId(object.id) || object.mode !== "payment") return null;
	const lineItems = record(object.line_items)?.data;
	const prices: StripePayment["prices"] = [];
	for (const item of Array.isArray(lineItems) ? lineItems : []) {
		const price = record(record(item)?.price);
		const id = idOf(price);
		if (price && typeof id === "string" && PRICE_ID.test(id) && !prices.some((p) => p.id === id)) {
			prices.push({ id, accessDays: accessDays(price) });
		}
	}
	const intent = record(object.payment_intent);
	const paymentIntentId = idOf(object.payment_intent);
	const metadata = record(object.metadata);
	const customerId = idOf(object.customer);
	return {
		sessionId: object.id,
		paymentStatus: typeof object.payment_status === "string" ? object.payment_status : "unpaid",
		paymentIntentId: isPaymentIntentId(paymentIntentId) ? paymentIntentId : null,
		customerId: isCustomerId(customerId) ? customerId : null,
		email: emailOf(record(object.customer_details)?.email) ?? emailOf(object.customer_email),
		userId: userIdOf(object.client_reference_id),
		kind: metadata?.kind === "tip" ? "tip" : "product",
		amount: amountOf(object.amount_total),
		currency: currencyOf(object.currency),
		prices,
		charge: intent ? readCharge(intent.latest_charge) : null,
		created: seconds(object.created),
		message:
			metadata?.kind === "tip" && typeof metadata.message === "string" && metadata.message !== ""
				? metadata.message.slice(0, 500)
				: null,
	};
}

/**
 * The subscription and customer behind a charge, from
 * `GET /v1/invoice_payments?payment[payment_intent]=…&expand[]=data.invoice`
 * (basil and later: charges no longer name their invoice).
 */
export function readInvoicePayments(
	body: unknown,
): { invoiceId: string; subscriptionId: string | null; customerId: string | null } | null {
	const data = record(body)?.data;
	if (!Array.isArray(data)) return null;
	for (const item of data) {
		const invoice = record(record(item)?.invoice);
		const invoiceId = idOf(record(item)?.invoice);
		if (!invoice || typeof invoiceId !== "string" || !INVOICE_ID.test(invoiceId)) continue;
		const subscriptionId = invoiceSubscription(invoice);
		const customerId = idOf(invoice.customer);
		return {
			invoiceId,
			subscriptionId: isSubscriptionId(subscriptionId) ? subscriptionId : null,
			customerId: isCustomerId(customerId) ? customerId : null,
		};
	}
	return null;
}

/** The subscription and customer of an invoice (`GET /v1/invoices/:id`). */
export function readInvoice(
	body: unknown,
): { subscriptionId: string | null; customerId: string | null } | null {
	const invoice = record(body);
	if (!invoice || typeof invoice.id !== "string" || !INVOICE_ID.test(invoice.id)) return null;
	const subscriptionId = invoiceSubscription(invoice);
	const customerId = idOf(invoice.customer);
	return {
		subscriptionId: isSubscriptionId(subscriptionId) ? subscriptionId : null,
		customerId: isCustomerId(customerId) ? customerId : null,
	};
}

// ---------------------------------------------------------------------------
// API

export type FormValue =
	| string
	| number
	| boolean
	| null
	| undefined
	| FormValue[]
	| { [key: string]: FormValue };

/** Stripe's form encoding: nested objects as `a[b]`, arrays as `a[0]`. */
export function formEncode(params: Record<string, FormValue>): string {
	const pairs: string[] = [];
	const add = (key: string, value: FormValue) => {
		if (value === undefined || value === null) return;
		if (Array.isArray(value)) {
			for (const [index, item] of value.entries()) add(`${key}[${index}]`, item);
		} else if (typeof value === "object") {
			for (const [child, item] of Object.entries(value)) add(`${key}[${child}]`, item);
		} else {
			pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
		}
	};
	for (const [key, value] of Object.entries(params)) add(key, value);
	return pairs.join("&");
}

export type StripeResult<T> =
	| { ok: true; data: T }
	| { ok: false; status: number; code: string | null; message: string; retryable: boolean };

export interface Fetcher {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

export function subscriptionUrl(id: string): string {
	return `${STRIPE_API}/subscriptions/${id}?${formEncode({ expand: ["customer"] })}`;
}

export function checkoutSessionUrl(id: string): string {
	return `${STRIPE_API}/checkout/sessions/${id}?${formEncode({
		expand: ["line_items", "payment_intent.latest_charge"],
	})}`;
}

export function invoicePaymentsUrl(paymentIntentId: string): string {
	return `${STRIPE_API}/invoice_payments?${formEncode({
		payment: { type: "payment_intent", payment_intent: paymentIntentId },
		expand: ["data.invoice"],
		limit: 10,
	})}`;
}

export function priceUrl(id: string): string {
	return `${STRIPE_API}/prices/${id}`;
}

export function invoiceUrl(id: string): string {
	return `${STRIPE_API}/invoices/${id}`;
}

export function chargeUrl(id: string): string {
	return `${STRIPE_API}/charges/${id}`;
}

export interface CheckoutInput {
	priceId: string;
	/** Null for a guest checkout: the payment is matched to an account later, by email. */
	userId: string | null;
	tier: string;
	successUrl: string;
	cancelUrl: string;
	/** Reuse the reader's Stripe customer, so the billing portal shows everything. */
	customerId: string | null;
	/** Prefilled for a new customer. */
	email: string | null;
}

export function checkoutParams(input: CheckoutInput): Record<string, FormValue> {
	const metadata = { userId: input.userId ?? undefined, tier: input.tier };
	return {
		mode: "subscription",
		line_items: [{ price: input.priceId, quantity: 1 }],
		success_url: input.successUrl,
		cancel_url: input.cancelUrl,
		client_reference_id: input.userId ?? undefined,
		customer: input.customerId ?? undefined,
		customer_email: input.customerId ? undefined : (input.email ?? undefined),
		metadata,
		subscription_data: { metadata },
	};
}

export interface PaymentInput {
	/** A price (a product) or an amount (a tip). */
	item:
		| { kind: "product"; priceId: string; product: string }
		| { kind: "tip"; amount: number; currency: string; label: string; message?: string | null };
	/** Null for a guest checkout. */
	userId: string | null;
	successUrl: string;
	cancelUrl: string;
	customerId: string | null;
	email: string | null;
}

/**
 * A one-off Checkout Session (`mode=payment`). It always creates (or reuses)
 * a Stripe customer, so purchases and tips belong to a customer the ledger
 * can match by user or email like subscriptions. Tips use `price_data`, an
 * amount set at checkout, with the donate button.
 */
export function paymentParams(input: PaymentInput): Record<string, FormValue> {
	const { item } = input;
	const metadata =
		item.kind === "tip"
			? { userId: input.userId ?? undefined, kind: "tip", message: item.message ?? undefined }
			: { userId: input.userId ?? undefined, kind: "product", product: item.product };
	return {
		mode: "payment",
		line_items: [
			item.kind === "tip"
				? {
						price_data: {
							currency: item.currency,
							unit_amount: item.amount,
							product_data: { name: item.label },
						},
						quantity: 1,
					}
				: { price: item.priceId, quantity: 1 },
		],
		submit_type: item.kind === "tip" ? "donate" : undefined,
		success_url: input.successUrl,
		cancel_url: input.cancelUrl,
		client_reference_id: input.userId ?? undefined,
		customer: input.customerId ?? undefined,
		customer_creation: input.customerId ? undefined : "always",
		customer_email: input.customerId ? undefined : (input.email ?? undefined),
		metadata,
		payment_intent_data: { metadata },
	};
}

export function stripeClient(http: Fetcher, key: string) {
	async function call<T>(
		method: "GET" | "POST" | "DELETE",
		url: string,
		params?: Record<string, FormValue>,
	): Promise<StripeResult<T>> {
		let response: Response;
		try {
			response = await http.fetch(url, {
				method,
				headers: {
					Authorization: `Bearer ${key}`,
					"Stripe-Version": STRIPE_VERSION,
					...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
				},
				body: params ? formEncode(params) : null,
			});
		} catch (error) {
			return {
				ok: false,
				status: 0,
				code: null,
				message: `Couldn't reach Stripe: ${error instanceof Error ? error.message : String(error)}`,
				retryable: true,
			};
		}
		let body: unknown = null;
		try {
			body = await response.json();
		} catch {
			// Not JSON; reported below.
		}
		if (response.ok && record(body)) return { ok: true, data: body as T };
		const error = record(record(body)?.error);
		return {
			ok: false,
			status: response.status,
			code: typeof error?.code === "string" ? error.code : null,
			message:
				typeof error?.message === "string" ? error.message : `Stripe answered ${response.status}.`,
			retryable: response.status === 0 || response.status === 429 || response.status >= 500,
		};
	}

	return {
		/** The subscription with its customer, as Stripe has it now. */
		getSubscription: (id: string) => call<Record<string, unknown>>("GET", subscriptionUrl(id)),
		createCheckoutSession: (input: CheckoutInput) =>
			call<{ id: string; url: string }>(
				"POST",
				`${STRIPE_API}/checkout/sessions`,
				checkoutParams(input),
			),
		createPaymentSession: (input: PaymentInput) =>
			call<{ id: string; url: string }>(
				"POST",
				`${STRIPE_API}/checkout/sessions`,
				paymentParams(input),
			),
		/** A payment-mode session with its line items and the payment's latest charge. */
		getCheckoutSession: (id: string) =>
			call<Record<string, unknown>>("GET", checkoutSessionUrl(id)),
		/** The invoice payments of a payment intent, with their invoices. */
		listInvoicePayments: (paymentIntentId: string) =>
			call<Record<string, unknown>>("GET", invoicePaymentsUrl(paymentIntentId)),
		getInvoice: (id: string) => call<Record<string, unknown>>("GET", invoiceUrl(id)),
		getCharge: (id: string) => call<Record<string, unknown>>("GET", chargeUrl(id)),
		/** A price, to check a tier's prices and keep their amounts. */
		getPrice: (id: string) => call<Record<string, unknown>>("GET", priceUrl(id)),
		createPortalSession: (customerId: string, returnUrl: string) =>
			call<{ url: string }>("POST", `${STRIPE_API}/billing_portal/sessions`, {
				customer: customerId,
				return_url: returnUrl,
			}),
		/** Cancels at once (account deletion). */
		cancelSubscription: (id: string) =>
			call<Record<string, unknown>>("DELETE", `${STRIPE_API}/subscriptions/${id}`),
	};
}

export type StripeClient = ReturnType<typeof stripeClient>;
