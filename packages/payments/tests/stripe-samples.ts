/**
 * Sample Stripe objects for one-off payments, refunds and disputes, shaped
 * like Stripe's API reference for version 2025-03-31.basil:
 * - Checkout Session: https://docs.stripe.com/api/checkout/sessions/object
 *   (payment mode; `line_items` and `payment_intent.latest_charge` expanded)
 * - Charge: https://docs.stripe.com/api/charges/object
 * - Dispute: https://docs.stripe.com/api/disputes/object
 * - Invoice Payment: https://docs.stripe.com/api/invoice-payment/object
 *   (listed with `payment[payment_intent]`, `data.invoice` expanded)
 * - Basil changelog: https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices
 *   (Charge and PaymentIntent lost `invoice`).
 * IDs and amounts are made up.
 */

export interface ChargeShape {
	id?: string;
	paymentIntent?: string | null;
	amount?: number;
	amountRefunded?: number;
	refunded?: boolean;
	disputed?: boolean;
	/** Only pre-basil payloads carry this. */
	invoice?: string;
	/**
	 * The plugin's checkout kind: Stripe copies the PaymentIntent's metadata to
	 * the Charge it creates (https://docs.stripe.com/metadata, "Copy metadata
	 * to another object").
	 */
	kind?: "tip" | "product";
}

export function charge(shape: ChargeShape = {}) {
	const amount = shape.amount ?? 1500;
	return {
		id: shape.id ?? "ch_1",
		object: "charge",
		amount,
		amount_captured: amount,
		amount_refunded: shape.amountRefunded ?? (shape.refunded ? amount : 0),
		captured: true,
		currency: "usd",
		customer: "cus_P",
		disputed: shape.disputed ?? false,
		paid: true,
		payment_intent: shape.paymentIntent === undefined ? "pi_1" : shape.paymentIntent,
		refunded: shape.refunded ?? false,
		status: "succeeded",
		...(shape.invoice ? { invoice: shape.invoice } : {}),
		metadata: shape.kind ? { kind: shape.kind } : {},
	};
}

export interface SessionShape {
	id?: string;
	kind?: "tip" | "product" | null;
	paymentIntent?: string | null;
	paymentStatus?: "paid" | "unpaid" | "no_payment_required";
	customer?: string | null;
	email?: string;
	userId?: string | null;
	amount?: number;
	prices?: Array<{ id: string; accessDays?: string }>;
	charge?: ChargeShape | null;
	created?: number;
}

/** A payment-mode Checkout Session, as the plugin re-reads it (expanded). */
export function paymentSession(shape: SessionShape = {}) {
	const amount = shape.amount ?? 1500;
	const pi = shape.paymentIntent === undefined ? "pi_1" : shape.paymentIntent;
	const prices = shape.prices ?? [{ id: "price_book" }];
	return {
		id: shape.id ?? "cs_test_pay1",
		object: "checkout.session",
		mode: "payment",
		status: "complete",
		payment_status: shape.paymentStatus ?? "paid",
		amount_total: amount,
		currency: "usd",
		created: shape.created ?? Math.floor(Date.now() / 1000) - 60,
		client_reference_id: shape.userId ?? null,
		customer: shape.customer === undefined ? "cus_P" : shape.customer,
		customer_details: { email: shape.email ?? "Reader@Example.com", name: "A Reader" },
		metadata: shape.kind ? { kind: shape.kind } : {},
		line_items: {
			object: "list",
			has_more: false,
			data: prices.map((price, index) => ({
				id: `li_${index}`,
				object: "item",
				amount_total: amount,
				currency: "usd",
				quantity: 1,
				price: {
					id: price.id,
					object: "price",
					type: "one_time",
					recurring: null,
					unit_amount: amount,
					metadata: price.accessDays ? { access_days: price.accessDays } : {},
				},
			})),
		},
		payment_intent:
			pi === null
				? null
				: {
						id: pi,
						object: "payment_intent",
						status: "succeeded",
						latest_charge:
							shape.charge === null ? null : charge({ paymentIntent: pi, ...shape.charge }),
					},
	};
}

/** `GET /v1/invoice_payments?payment[payment_intent]=…&expand[]=data.invoice`. */
export function invoicePayments(pi: string, invoice: { id: string; subscription: string | null }) {
	return {
		object: "list",
		url: "/v1/invoice_payments",
		has_more: false,
		data: [
			{
				id: "inpay_1",
				object: "invoice_payment",
				amount_paid: 1000,
				amount_requested: 1000,
				currency: "usd",
				is_default: true,
				livemode: false,
				payment: { type: "payment_intent", payment_intent: pi },
				status: "paid",
				invoice: {
					id: invoice.id,
					object: "invoice",
					customer: "cus_A",
					status: "paid",
					parent: invoice.subscription
						? {
								type: "subscription_details",
								subscription_details: { subscription: invoice.subscription },
							}
						: null,
				},
			},
		],
	};
}

export function dispute(shape: { charge?: string; paymentIntent?: string | null } = {}) {
	return {
		id: "dp_1",
		object: "dispute",
		amount: 1000,
		currency: "usd",
		charge: shape.charge ?? "ch_1",
		payment_intent: shape.paymentIntent === undefined ? "pi_1" : shape.paymentIntent,
		reason: "fraudulent",
		status: "needs_response",
	};
}
