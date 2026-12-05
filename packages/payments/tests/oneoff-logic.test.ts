import { describe, expect, it } from "vitest";
import { decideProduct, isActive } from "../src/access.js";
import { tipMessage } from "../src/checkout.js";
import { kofiMembershipEnd } from "../src/kofi-sync.js";
import type { Grant, Order } from "../src/ledger.js";
import { clientNetwork, requestIp } from "../src/network.js";
import { anonymisedOrder, parseGrantKey } from "../src/orders.js";
import { type Product, parseProductInput } from "../src/products.js";
import {
	currencyDigits,
	kofiAction,
	kofiTokenMatches,
	readKofiBody,
	readKofiPayment,
	toMinorUnits,
} from "../src/providers/kofi.js";
import { addMonths } from "../src/providers/patreon.js";
import {
	chargeOutcome,
	checkoutSessionUrl,
	formEncode,
	invoicePaymentsUrl,
	paymentParams,
	readCharge,
	readInvoice,
	readInvoicePayments,
	readPaymentSession,
	readStripeEvent,
	stripeAction,
} from "../src/providers/stripe.js";
import { DEFAULT_SETTINGS, parseSettings, settingsProblems, tipAllowed } from "../src/settings.js";
import { productValidUntil } from "../src/stripe-sync.js";
import { parseTierInput, type Tier } from "../src/tiers.js";
import { kofiBody, kofiPayment } from "./kofi-samples.js";
import { charge, dispute, invoicePayments, paymentSession } from "./stripe-samples.js";

const DAY = 86_400_000;
const NOW = new Date("2027-01-10T12:00:00.000Z");

function event(type: string, object: unknown) {
	const parsed = readStripeEvent({ id: "evt_1", type, data: { object } });
	if (!parsed) throw new Error("bad event");
	return parsed;
}

function grant(overrides: Partial<Grant> = {}): Grant {
	return {
		provider: "stripe",
		kind: "product",
		sourceId: "pi_1",
		customer: "stripe:cus_1",
		refs: ["stripe:price_book"],
		status: "active",
		providerStatus: "paid",
		validUntil: null,
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: NOW.getTime(),
		createdAt: NOW.toISOString(),
		updatedAt: NOW.toISOString(),
		...overrides,
	};
}

describe("one-off checkouts", () => {
	const urls = { successUrl: "https://example.com/ok", cancelUrl: "https://example.com/no" };

	it("builds a tip with price_data and the donate button, creating a customer", () => {
		const params = paymentParams({
			item: { kind: "tip", amount: 500, currency: "eur", label: "Tip for Demo" },
			userId: "u1",
			customerId: null,
			email: "a@example.com",
			...urls,
		});
		expect(Object.fromEntries(new URLSearchParams(formEncode(params)))).toEqual({
			mode: "payment",
			"line_items[0][price_data][currency]": "eur",
			"line_items[0][price_data][unit_amount]": "500",
			"line_items[0][price_data][product_data][name]": "Tip for Demo",
			"line_items[0][quantity]": "1",
			submit_type: "donate",
			success_url: urls.successUrl,
			cancel_url: urls.cancelUrl,
			client_reference_id: "u1",
			customer_creation: "always",
			customer_email: "a@example.com",
			"metadata[userId]": "u1",
			"metadata[kind]": "tip",
			"payment_intent_data[metadata][userId]": "u1",
			"payment_intent_data[metadata][kind]": "tip",
		});
	});

	it("carries a tip's message in the metadata, and reads it back", () => {
		const params = paymentParams({
			item: {
				kind: "tip",
				amount: 500,
				currency: "usd",
				label: "Tip for Demo",
				message: "Thanks for the stories",
			},
			userId: null,
			customerId: null,
			email: null,
			...urls,
		});
		const form = Object.fromEntries(new URLSearchParams(formEncode(params)));
		expect(form["metadata[message]"]).toBe("Thanks for the stories");
		expect(form["payment_intent_data[metadata][message]"]).toBe("Thanks for the stories");
		const session = {
			...paymentSession({ kind: "tip" }),
			metadata: { kind: "tip", message: "Thanks for the stories" },
		};
		expect(readPaymentSession(session)?.message).toBe("Thanks for the stories");
		expect(readPaymentSession(paymentSession({ kind: "tip" }))?.message).toBeNull();
		expect(tipMessage(undefined)).toBeNull();
		expect(tipMessage("  ")).toBeNull();
		expect(tipMessage(" Hi\u0007 there ")).toBe("Hi there");
		expect(tipMessage("x".repeat(500))).toHaveLength(500);
		expect(tipMessage("x".repeat(501))).toBe(false);
		expect(tipMessage(42)).toBe(false);
	});

	it("buys a product price, reusing a customer; guests carry no user", () => {
		const params = paymentParams({
			item: { kind: "product", priceId: "price_book", product: "artbook" },
			userId: null,
			customerId: "cus_1",
			email: "a@example.com",
			...urls,
		});
		expect(Object.fromEntries(new URLSearchParams(formEncode(params)))).toEqual({
			mode: "payment",
			"line_items[0][price]": "price_book",
			"line_items[0][quantity]": "1",
			success_url: urls.successUrl,
			cancel_url: urls.cancelUrl,
			customer: "cus_1",
			"metadata[kind]": "product",
			"metadata[product]": "artbook",
			"payment_intent_data[metadata][kind]": "product",
			"payment_intent_data[metadata][product]": "artbook",
		});
	});

	it("re-reads sessions and invoice payments with the right expansions", () => {
		expect(checkoutSessionUrl("cs_test_1")).toBe(
			"https://api.stripe.com/v1/checkout/sessions/cs_test_1?expand%5B0%5D=line_items&expand%5B1%5D=payment_intent.latest_charge",
		);
		expect(invoicePaymentsUrl("pi_9")).toBe(
			"https://api.stripe.com/v1/invoice_payments?payment%5Btype%5D=payment_intent&payment%5Bpayment_intent%5D=pi_9&expand%5B0%5D=data.invoice&limit=10",
		);
	});

	it("reads a paid session with its prices and charge", () => {
		const session = readPaymentSession(
			paymentSession({
				kind: "product",
				userId: "u1",
				prices: [{ id: "price_book" }, { id: "price_pass", accessDays: "30" }],
				charge: { amountRefunded: 500 },
			}),
		);
		expect(session).toMatchObject({
			sessionId: "cs_test_pay1",
			paymentStatus: "paid",
			paymentIntentId: "pi_1",
			customerId: "cus_P",
			email: "reader@example.com",
			userId: "u1",
			kind: "product",
			amount: 1500,
			currency: "usd",
			prices: [
				{ id: "price_book", accessDays: null },
				{ id: "price_pass", accessDays: 30 },
			],
			charge: { id: "ch_1", amountRefunded: 500, refunded: false, disputed: false },
		});
		expect(readPaymentSession({ ...paymentSession(), mode: "subscription" })).toBeNull();
		expect(readPaymentSession(paymentSession({ kind: "tip" }))?.kind).toBe("tip");
	});

	it("limits a purchase only when every price limits it", () => {
		const paidAt = NOW.getTime();
		expect(productValidUntil({ prices: [{ id: "price_a", accessDays: null }] }, paidAt)).toBeNull();
		expect(
			productValidUntil(
				{
					prices: [
						{ id: "price_a", accessDays: 30 },
						{ id: "price_b", accessDays: 7 },
					],
				},
				paidAt,
			),
		).toBe(new Date(paidAt + 30 * DAY).toISOString());
	});

	it("maps payment-mode checkouts, refunds and disputes to actions", () => {
		expect(
			stripeAction(event("checkout.session.completed", { id: "cs_test_1", mode: "payment" })),
		).toEqual({ kind: "payment", sessionId: "cs_test_1" });
		expect(
			stripeAction(
				event("checkout.session.async_payment_succeeded", { id: "cs_test_1", mode: "payment" }),
			),
		).toEqual({ kind: "payment", sessionId: "cs_test_1" });
		expect(stripeAction(event("charge.refunded", charge({ refunded: true })))).toEqual({
			kind: "refund",
			charge: {
				id: "ch_1",
				paymentIntentId: "pi_1",
				invoiceId: null,
				amount: 1500,
				amountRefunded: 1500,
				refunded: true,
				disputed: false,
				customerId: "cus_P",
				checkoutKind: null,
			},
		});
		// The plugin's own checkouts mark their payments (metadata copied from the PaymentIntent).
		expect(
			stripeAction(event("charge.refunded", charge({ refunded: true, kind: "product" }))),
		).toMatchObject({ charge: { checkoutKind: "product" } });
		// Pre-basil payloads still name the invoice.
		expect(
			stripeAction(event("charge.refunded", charge({ invoice: "in_old", refunded: true }))),
		).toMatchObject({ charge: { invoiceId: "in_old" } });
		expect(stripeAction(event("charge.dispute.created", dispute()))).toEqual({
			kind: "dispute",
			disputeId: "dp_1",
			chargeId: "ch_1",
			paymentIntentId: "pi_1",
		});
		expect(stripeAction(event("charge.dispute.created", { id: "dp_2" }))).toMatchObject({
			kind: "ignore",
		});
	});

	it("tells full refunds, partial refunds and disputes apart", () => {
		expect(chargeOutcome({ refunded: false, amountRefunded: 0, disputed: false })).toEqual({
			status: "paid",
			revoke: null,
		});
		expect(chargeOutcome({ refunded: false, amountRefunded: 100, disputed: false })).toEqual({
			status: "partially_refunded",
			revoke: null,
		});
		expect(chargeOutcome({ refunded: true, amountRefunded: 1500, disputed: false })).toEqual({
			status: "refunded",
			revoke: "refunded",
		});
		expect(chargeOutcome({ refunded: true, amountRefunded: 1500, disputed: true })).toEqual({
			status: "disputed",
			revoke: "disputed",
		});
		expect(readCharge({ id: "nope" })).toBeNull();
	});

	it("finds the subscription behind an invoice payment (basil) or an invoice (older)", () => {
		expect(
			readInvoicePayments(invoicePayments("pi_1", { id: "in_1", subscription: "sub_A" })),
		).toEqual({ invoiceId: "in_1", subscriptionId: "sub_A", customerId: "cus_A" });
		expect(
			readInvoicePayments(invoicePayments("pi_1", { id: "in_1", subscription: null })),
		).toMatchObject({ subscriptionId: null });
		expect(readInvoicePayments({ object: "list", data: [] })).toBeNull();
		expect(readInvoice({ id: "in_2", subscription: "sub_B", customer: "cus_B" })).toEqual({
			subscriptionId: "sub_B",
			customerId: "cus_B",
		});
	});
});

describe("revocations and products", () => {
	const products: Product[] = [
		{
			slug: "artbook",
			name: "Artbook",
			description: null,
			refs: ["stripe:price_book", "kofi:shop:abc123"],
			updatedAt: NOW.toISOString(),
		},
	];

	it("never gives access through a revoked grant", () => {
		expect(isActive(grant(), NOW)).toBe(true);
		expect(isActive(grant({ revokedReason: "refunded" }), NOW)).toBe(false);
		expect(isActive(grant({ revokedReason: null }), NOW)).toBe(true);
	});

	it("decides product access", () => {
		expect(decideProduct([grant()], products, [], "artbook", NOW)).toEqual({
			allowed: true,
			reason: "ok",
			tiers: [],
		});
		expect(
			decideProduct(
				[grant({ refs: ["kofi:shop:abc123"], provider: "kofi" })],
				products,
				[],
				"artbook",
				NOW,
			),
		).toMatchObject({ allowed: true });
		expect(
			decideProduct([grant({ revokedReason: "disputed" })], products, [], "artbook", NOW),
		).toMatchObject({ allowed: false, reason: "no-product" });
		expect(decideProduct([grant()], products, [], "poster", NOW)).toMatchObject({
			reason: "unknown-product",
		});
		expect(
			decideProduct(
				[grant({ validUntil: new Date(NOW.getTime() - 1).toISOString() })],
				products,
				[],
				"artbook",
				NOW,
			),
		).toMatchObject({ allowed: false });
	});

	it("validates products, and keeps their items apart from tiers", () => {
		const tiers: Tier[] = [
			{
				slug: "supporter",
				name: "Supporter",
				rank: 1,
				description: null,
				refs: ["stripe:price_month", "kofi:gold"],
				updatedAt: NOW.toISOString(),
			},
		];
		expect(
			parseProductInput(
				{
					slug: "Artbook",
					name: " Artbook ",
					stripePrices: "price_book",
					kofiShopItems: ["ABC123"],
				},
				[],
				tiers,
				NOW,
			),
		).toEqual({
			ok: true,
			product: {
				slug: "artbook",
				name: "Artbook",
				description: null,
				refs: ["stripe:price_book", "kofi:shop:abc123"],
				updatedAt: NOW.toISOString(),
			},
		});
		expect(
			parseProductInput({ slug: "x", name: "X", stripePrices: ["price_month"] }, [], tiers, NOW),
		).toEqual({ ok: false, error: "used-by-tier", detail: "supporter" });
		expect(
			parseProductInput({ slug: "x", name: "X", kofiShopItems: ["abc123"] }, products, tiers, NOW),
		).toEqual({ ok: false, error: "shop-item-in-use", detail: "artbook" });
		expect(
			parseProductInput({ slug: "x", name: "X", kofiShopItems: ["no spaces"] }, [], tiers, NOW),
		).toMatchObject({ error: "invalid-shop-item" });
		expect(
			parseTierInput(
				{ slug: "gold", name: "Gold", rank: 2, stripePrices: ["price_book"] },
				[],
				NOW,
				products,
			),
		).toEqual({ ok: false, error: "used-by-product", detail: "artbook" });
	});

	it("takes Ko-fi tier names, compared without case", () => {
		const saved = parseTierInput(
			{ slug: "gold", name: "Gold", rank: 2, kofiTiers: "Gold  Member\nBronze" },
			[],
			NOW,
		);
		expect(saved).toMatchObject({ ok: true, tier: { refs: ["kofi:gold member", "kofi:bronze"] } });
		expect(
			parseTierInput({ slug: "gold", name: "Gold", rank: 2, kofiTiers: ["shop:abc"] }, [], NOW),
		).toMatchObject({ ok: false, error: "invalid-kofi-tier" });
		const other: Tier = {
			slug: "silver",
			name: "Silver",
			rank: 1,
			description: null,
			refs: ["kofi:bronze"],
			updatedAt: NOW.toISOString(),
		};
		expect(
			parseTierInput({ slug: "gold", name: "Gold", rank: 2, kofiTiers: ["BRONZE"] }, [other], NOW),
		).toEqual({ ok: false, error: "kofi-tier-in-use", detail: "silver" });
	});

	it("parses grant keys from the admin", () => {
		expect(parseGrantKey(" stripe:sub_A ")).toBe("stripe:sub_A");
		expect(parseGrantKey("kofi:member-0123abcd")).toBe("kofi:member-0123abcd");
		expect(parseGrantKey("other:x")).toBeNull();
		expect(parseGrantKey("stripe:")).toBeNull();
	});

	it("anonymises an order down to its totals", () => {
		const order: Order = {
			provider: "kofi",
			paymentId: "tx-1",
			kind: "donation",
			amount: 300,
			currency: "usd",
			status: "paid",
			amountRefunded: 0,
			refs: [],
			customer: "kofi:abc",
			userId: "u1",
			email: "jo@example.com",
			visibility: "public",
			name: "Jo",
			message: "Hi",
			paidAt: "2027-01-09T15:30:12.000Z",
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
		};
		const anonymous = anonymisedOrder(order, NOW);
		expect(anonymous).toMatchObject({
			provider: "kofi",
			paymentId: null,
			kind: "donation",
			amount: 300,
			currency: "usd",
			customer: null,
			userId: null,
			email: null,
			visibility: "private",
			name: null,
			message: null,
			paidAt: "2027-01-09T00:00:00.000Z",
			anonymised: true,
		});
		expect(JSON.stringify(anonymous)).not.toMatch(/jo@|tx-1|"Jo"|kofi:abc|u1/);
	});
});

describe("Ko-fi", () => {
	it("reads the form-encoded data field", () => {
		const payload = kofiPayment({ amount: "3.50" });
		const body = new TextEncoder().encode(kofiBody(payload));
		expect(readKofiBody(body)).toEqual(payload);
		expect(readKofiBody(new TextEncoder().encode("data=not-json"))).toBeNull();
		expect(readKofiBody(new TextEncoder().encode("other=1"))).toBeNull();
	});

	it("reads a donation, a membership payment and a shop order", () => {
		expect(
			readKofiPayment(
				kofiPayment({
					messageId: "msg-1",
					transactionId: "tx-1",
					timestamp: "2027-01-10T12:00:00Z",
					email: " Jo@Example.com ",
					fromName: "  Jo\u0007 ",
				}),
			),
		).toMatchObject({
			messageId: "msg-1",
			transactionId: "tx-1",
			timestamp: NOW.getTime(),
			type: "Donation",
			isPublic: true,
			fromName: "Jo",
			amount: 300,
			currency: "usd",
			email: "jo@example.com",
			tierName: null,
			shopItems: [],
		});
		expect(
			kofiAction(
				readKofiPayment(
					kofiPayment({
						type: "Subscription",
						isSubscriptionPayment: true,
						tierName: " Gold Member ",
					}),
				) as NonNullable<ReturnType<typeof readKofiPayment>>,
			),
		).toEqual({ kind: "subscription", tierName: "gold member" });
		const shop = readKofiPayment(
			kofiPayment({
				type: "Shop Order",
				shopItems: [
					{ direct_link_code: "ABC123", variation_name: "Blue", quantity: 2 },
					{ direct_link_code: "bad code" },
				],
			}),
		);
		expect(shop?.shopItems).toEqual([{ code: "abc123", quantity: 2 }]);
		expect(kofiAction(shop as NonNullable<typeof shop>)).toEqual({ kind: "shop" });
		expect(readKofiPayment({ ...kofiPayment(), message_id: "" })).toBeNull();
		expect(readKofiPayment({ ...kofiPayment(), verification_token: undefined })).toBeNull();
	});

	it("converts amounts to the smallest unit without floating point", () => {
		expect(toMinorUnits("3.00", "usd")).toBe(300);
		expect(toMinorUnits("0.1", "usd")).toBe(10);
		expect(toMinorUnits("19.99", "eur")).toBe(1999);
		expect(toMinorUnits("1.005", "usd")).toBe(101);
		expect(toMinorUnits("500", "jpy")).toBe(500);
		expect(toMinorUnits("500.00", "jpy")).toBe(500);
		expect(toMinorUnits(4.5, "usd")).toBe(450);
		expect(toMinorUnits("-1", "usd")).toBeNull();
		expect(toMinorUnits("1e3", "usd")).toBeNull();
		expect(currencyDigits("jpy")).toBe(0);
		expect(currencyDigits("usd")).toBe(2);
	});

	it("compares the verification token in full", () => {
		expect(kofiTokenMatches("token-123456", "token-123456")).toBe(true);
		expect(kofiTokenMatches("token-123456", " token-123456 ")).toBe(true);
		expect(kofiTokenMatches("token-123456", "token-12345")).toBe(false);
		expect(kofiTokenMatches("", "")).toBe(false);
	});

	it("gives a membership a month plus the grace days", () => {
		const paid = Date.parse("2027-01-31T10:00:00Z");
		expect(new Date(kofiMembershipEnd(paid, 3)).toISOString()).toBe("2027-03-03T10:00:00.000Z");
		expect(addMonths(paid, 1)).toBe(Date.parse("2027-02-28T10:00:00Z"));
	});
});

describe("settings for tips, guests and Ko-fi", () => {
	it("defaults and validates", () => {
		const defaults = parseSettings([]);
		expect(defaults).toMatchObject({
			currency: "usd",
			tipMin: 100,
			tipMax: 50_000,
			tipPresets: [300, 500, 1000],
			guestCheckoutsPerHour: 30,
			turnstileSecretKey: null,
			kofiVerificationToken: null,
			supporterWall: false,
			supporterEmails: true,
		});
		expect(DEFAULT_SETTINGS.tipPresets).toEqual([300, 500, 1000]);
		expect(
			parseSettings([
				{ key: "currency", value: " EUR " },
				{ key: "tipMin", value: "200" },
				{ key: "tipMax", value: 100 },
				{ key: "tipPresets", value: "1000, 250,abc, 250, 0" },
				{ key: "guestCheckoutsPerHour", value: 0 },
				{ key: "kofiVerificationToken", value: " 1234abcd-ef " },
				{ key: "supporterWall", value: true },
				{ key: "supporterEmails", value: false },
			]),
		).toMatchObject({
			currency: "eur",
			// Crossed bounds fall back to the defaults.
			tipMin: 100,
			tipMax: 50_000,
			tipPresets: [250, 1000],
			guestCheckoutsPerHour: 0,
			kofiVerificationToken: "1234abcd-ef",
			supporterWall: true,
			supporterEmails: false,
		});
	});

	it("accepts tips within the bounds or among the presets", () => {
		const settings = parseSettings([
			{ key: "tipMin", value: 500 },
			{ key: "tipPresets", value: "300" },
		]);
		expect(tipAllowed(settings, 500)).toBe(true);
		expect(tipAllowed(settings, 300)).toBe(true);
		expect(tipAllowed(settings, 299)).toBe(false);
		expect(tipAllowed(settings, 50_001)).toBe(false);
		expect(tipAllowed(settings, 500.5)).toBe(false);
		expect(tipAllowed(settings, "500")).toBe(false);
	});

	it("lists Ko-fi problems without asking for Stripe", () => {
		expect(settingsProblems([{ key: "kofiVerificationToken", value: "abcd-1234-efgh" }])).toEqual(
			[],
		);
		expect(settingsProblems([{ key: "kofiVerificationToken", value: "x" }])).toEqual([
			"The Ko-fi verification token doesn't look like one.",
		]);
	});
});

describe("client networks", () => {
	it("counts IPv6 clients by /64 and keeps IPv4 addresses", () => {
		expect(clientNetwork("203.0.113.7")).toBe("203.0.113.7");
		expect(clientNetwork("2001:db8:abcd:12:1::5")).toBe("2001:db8:abcd:12::/64");
		expect(clientNetwork("2001:db8:abcd:12:ffff:ffff:ffff:ffff")).toBe("2001:db8:abcd:12::/64");
		expect(clientNetwork("::ffff:198.51.100.4")).toBe("198.51.100.4");
		expect(clientNetwork("not an ip")).toBeNull();
		expect(clientNetwork("999.1.1.1")).toBeNull();
		expect(clientNetwork(null)).toBeNull();
		expect(requestIp({ ip: "203.0.113.7", userAgent: null })).toBe("203.0.113.7");
		expect(requestIp({ ip: "<script>" })).toBeNull();
		expect(requestIp(undefined)).toBeNull();
	});
});
