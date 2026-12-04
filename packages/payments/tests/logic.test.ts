import { utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { decideAccess, heldTiers, isActive } from "../src/access.js";
import type { Grant } from "../src/ledger.js";
import { normalizeEmail } from "../src/ledger.js";
import {
	checkoutParams,
	formEncode,
	parseSignatureHeader,
	RENEWAL_LEEWAY_MS,
	readStripeEvent,
	readSubscription,
	type StripeSubscription,
	stripeAction,
	subscriptionAccess,
	subscriptionUrl,
	verifyStripeSignature,
} from "../src/providers/stripe.js";
import { DEFAULT_SETTINGS, parseSettings, settingsProblems, stripeMode } from "../src/settings.js";
import { parseTierInput, stripePrices, type Tier, tierProblems } from "../src/tiers.js";

const DAY = 86_400_000;
const NOW = new Date("2027-01-10T12:00:00.000Z");

function tier(slug: string, rank: number, prices: string[]): Tier {
	return {
		slug,
		name: slug[0]?.toUpperCase() + slug.slice(1),
		rank,
		description: null,
		refs: prices.map((price) => `stripe:${price}`),
		updatedAt: NOW.toISOString(),
	};
}

function grant(overrides: Partial<Grant> = {}): Grant {
	return {
		provider: "stripe",
		kind: "subscription",
		sourceId: "sub_1",
		customer: "stripe:cus_1",
		refs: ["stripe:price_basic"],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(NOW.getTime() + 10 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: NOW.getTime(),
		createdAt: NOW.toISOString(),
		updatedAt: NOW.toISOString(),
		...overrides,
	};
}

const TIERS = [tier("supporter", 1, ["price_basic"]), tier("patron", 2, ["price_plus"])];

describe("settings", () => {
	it("defaults and validates", () => {
		expect(parseSettings([])).toEqual(DEFAULT_SETTINGS);
		expect(
			parseSettings([
				{ key: "stripeSecretKey", value: " rk_test_abc123 " },
				{ key: "settings:stripeWebhookSecret", value: "whsec_abc/123+=" },
				{ key: "successPath", value: "//evil.example/steal" },
				{ key: "cancelPath", value: "https://example.com/support" },
				{ key: "graceDays", value: "99" },
			]),
		).toMatchObject({
			stripeSecretKey: "rk_test_abc123",
			stripeWebhookSecret: "whsec_abc/123+=",
			successPath: DEFAULT_SETTINGS.successPath,
			cancelPath: "https://example.com/support",
			graceDays: 30,
		});
		expect(
			parseSettings([{ key: "stripeSecretKey", value: "pk_test_public" }]).stripeSecretKey,
		).toBe(null);
		expect(stripeMode("sk_live_abc")).toBe("live");
		expect(stripeMode("rk_test_abc")).toBe("test");
		expect(stripeMode(null)).toBeNull();
	});

	it("tells a missing key from a malformed one", () => {
		expect(settingsProblems([])).toEqual([
			"Add a Stripe API key to take payments.",
			"Add the Stripe webhook signing secret, or payments won't unlock anything.",
		]);
		expect(settingsProblems([{ key: "stripeSecretKey", value: "pk_test_nope" }])[0]).toContain(
			"doesn't look like a Stripe key",
		);
	});
});

describe("tiers", () => {
	it("validates a tier and its prices", () => {
		const saved = parseTierInput(
			{
				slug: "Supporter",
				name: " Supporter ",
				rank: "1",
				stripePrices: "price_a, price_b price_a",
			},
			[],
			NOW,
		);
		expect(saved).toEqual({
			ok: true,
			tier: {
				slug: "supporter",
				name: "Supporter",
				rank: 1,
				description: null,
				refs: ["stripe:price_a", "stripe:price_b"],
				updatedAt: NOW.toISOString(),
			},
		});
		expect(parseTierInput({ slug: "x y", name: "X", rank: 1 }, [], NOW)).toMatchObject({
			error: "invalid-slug",
		});
		expect(parseTierInput({ slug: "x", name: "", rank: 1 }, [], NOW)).toMatchObject({
			error: "invalid-name",
		});
		expect(parseTierInput({ slug: "x", name: "X", rank: 0 }, [], NOW)).toMatchObject({
			error: "invalid-rank",
		});
		expect(
			parseTierInput({ slug: "x", name: "X", rank: 1, stripePrices: ["prod_123"] }, [], NOW),
		).toMatchObject({ error: "invalid-price", detail: "prod_123" });
	});

	it("gives each price to one tier only", () => {
		expect(
			parseTierInput(
				{ slug: "patron", name: "Patron", rank: 2, stripePrices: ["price_basic"] },
				TIERS,
				NOW,
			),
		).toMatchObject({ ok: false, error: "price-in-use", detail: "supporter" });
		// Re-saving a tier with its own prices is fine.
		expect(
			parseTierInput(
				{ slug: "supporter", name: "Supporter", rank: 1, stripePrices: ["price_basic"] },
				TIERS,
				NOW,
			),
		).toMatchObject({ ok: true });
	});

	it("lists prices and setup problems", () => {
		expect(stripePrices(TIERS[0] as Tier)).toEqual(["price_basic"]);
		expect(tierProblems([])).toEqual(["Add at least one supporter tier."]);
		expect(tierProblems([tier("free", 1, [])])).toEqual([
			'Tier "Free" has no Stripe price, Patreon tier or Ko-fi tier, so nobody can get it yet.',
		]);
	});
});

describe("access decision", () => {
	it("counts only active grants within their validity", () => {
		expect(isActive(grant(), NOW)).toBe(true);
		expect(isActive(grant({ status: "ended" }), NOW)).toBe(false);
		expect(isActive(grant({ validUntil: new Date(NOW.getTime() - 1).toISOString() }), NOW)).toBe(
			false,
		);
		expect(isActive(grant({ validUntil: null }), NOW)).toBe(true);
	});

	it("compares the highest tier held with the one required", () => {
		const supporter = [grant()];
		expect(decideAccess(supporter, TIERS, "supporter", NOW)).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["supporter"],
		});
		expect(decideAccess(supporter, TIERS, "patron", NOW)).toMatchObject({
			allowed: false,
			reason: "no-tier",
		});
		const patron = [grant({ refs: ["stripe:price_plus"] })];
		expect(decideAccess(patron, TIERS, "supporter", NOW).allowed).toBe(true);
		expect(decideAccess(patron, TIERS, null, NOW).allowed).toBe(true);
		expect(decideAccess([], TIERS, null, NOW)).toMatchObject({ allowed: false, reason: "no-tier" });
		expect(decideAccess(patron, TIERS, "gold", NOW)).toMatchObject({
			allowed: false,
			reason: "unknown-tier",
		});
	});

	it("ignores grants whose prices give no tier", () => {
		const unmapped = [grant({ refs: ["stripe:price_other"] })];
		expect(heldTiers(unmapped, TIERS, NOW)).toEqual([]);
		expect(decideAccess(unmapped, TIERS, null, NOW).allowed).toBe(false);
	});
});

describe("Stripe signatures", () => {
	// Reference value computed outside this code (Python hmac/hashlib).
	const secret = "whsec_unitTestSecret123";
	const timestamp = 1767225600;
	const body = utf8('{"id":"evt_1Abc","object":"event","type":"invoice.paid"}');
	const expected = "76680e5a82cb950590e506fbfbad30ab191dfeadc3a51149f28767014f58f558";

	it("accepts a valid signature, including during a secret rotation", async () => {
		expect(
			await verifyStripeSignature(secret, `t=${timestamp},v1=${expected}`, body, timestamp),
		).toBe(true);
		const rotating = `t=${timestamp},v1=${"0".repeat(64)},v1=${expected},v0=${"1".repeat(64)}`;
		expect(await verifyStripeSignature(secret, rotating, body, timestamp + 60)).toBe(true);
	});

	it("rejects wrong secrets, bodies and old timestamps", async () => {
		const header = `t=${timestamp},v1=${expected}`;
		expect(await verifyStripeSignature("whsec_other", header, body, timestamp)).toBe(false);
		expect(await verifyStripeSignature(secret, header, utf8("{}"), timestamp)).toBe(false);
		expect(await verifyStripeSignature(secret, header, body, timestamp + 301)).toBe(false);
		expect(await verifyStripeSignature(secret, undefined, body, timestamp)).toBe(false);
		expect(parseSignatureHeader(`t=${timestamp},v0=${expected}`)).toBeNull();
	});
});

describe("Stripe events", () => {
	function event(type: string, object: Record<string, unknown> | undefined) {
		const parsed = readStripeEvent({
			id: "evt_1",
			object: "event",
			type,
			livemode: false,
			data: object ? { object } : undefined,
		});
		if (!parsed) throw new Error("unreadable event");
		return parsed;
	}

	it("reads the envelope", () => {
		expect(readStripeEvent({ id: "nope", type: "x" })).toBeNull();
		expect(event("invoice.paid", { id: "in_1" })).toMatchObject({ id: "evt_1", livemode: false });
	});

	it("links a finished subscription checkout to the site user", () => {
		expect(
			stripeAction(
				event("checkout.session.completed", {
					id: "cs_1",
					mode: "subscription",
					customer: "cus_1",
					subscription: "sub_1",
					client_reference_id: "01USER",
					customer_details: { email: "Reader@Example.com" },
				}),
			),
		).toEqual({
			kind: "checkout",
			customerId: "cus_1",
			userId: "01USER",
			email: "reader@example.com",
			subscriptionId: "sub_1",
		});
		expect(stripeAction(event("checkout.session.completed", { mode: "payment" }))).toMatchObject({
			kind: "ignore",
		});
	});

	it("finds the subscription behind subscription and invoice events", () => {
		expect(stripeAction(event("customer.subscription.updated", { id: "sub_9" }))).toEqual({
			kind: "subscription",
			subscriptionId: "sub_9",
		});
		// Older API versions.
		expect(stripeAction(event("invoice.paid", { id: "in_1", subscription: "sub_2" }))).toEqual({
			kind: "subscription",
			subscriptionId: "sub_2",
		});
		// Basil and later.
		expect(
			stripeAction(
				event("invoice.payment_failed", {
					id: "in_2",
					parent: { type: "subscription_details", subscription_details: { subscription: "sub_3" } },
				}),
			),
		).toEqual({ kind: "subscription", subscriptionId: "sub_3" });
		expect(stripeAction(event("invoice.paid", { id: "in_3", parent: null }))).toMatchObject({
			kind: "ignore",
		});
	});

	it("ignores thin events and events it doesn't use", () => {
		expect(stripeAction(event("customer.subscription.updated", undefined))).toMatchObject({
			kind: "ignore",
		});
		expect(stripeAction(event("payment_intent.created", { id: "pi_1" }))).toMatchObject({
			kind: "ignore",
		});
	});
});

describe("Stripe subscriptions", () => {
	const start = NOW.getTime() - 5 * DAY;
	const end = NOW.getTime() + 25 * DAY;
	const basil = {
		id: "sub_1",
		object: "subscription",
		status: "active",
		customer: { id: "cus_1", object: "customer", email: "Reader@Example.com" },
		cancel_at_period_end: false,
		cancel_at: null,
		metadata: { userId: "01USER", tier: "supporter" },
		items: {
			data: [
				{
					id: "si_1",
					price: { id: "price_basic" },
					current_period_start: start / 1000,
					current_period_end: end / 1000,
				},
			],
		},
	};

	function read(overrides: Record<string, unknown> = {}): StripeSubscription {
		const subscription = readSubscription({ ...basil, ...overrides });
		if (!subscription) throw new Error("unreadable subscription");
		return subscription;
	}

	it("reads periods from items (basil) or the subscription (older)", () => {
		expect(read()).toEqual({
			id: "sub_1",
			status: "active",
			customerId: "cus_1",
			customerEmail: "reader@example.com",
			userId: "01USER",
			priceIds: ["price_basic"],
			periodStart: start,
			periodEnd: end,
			cancelAtPeriodEnd: false,
			cancelAt: null,
		});
		const older = read({
			customer: "cus_1",
			current_period_start: start / 1000 + 60,
			current_period_end: end / 1000 + 60,
			items: { data: [{ price: { id: "price_basic" } }] },
		});
		expect(older).toMatchObject({ periodStart: start + 60_000, periodEnd: end + 60_000 });
		expect(older.customerEmail).toBeNull();
		expect(readSubscription({ id: "sub_1" })).toBeNull();
	});

	const options = { graceDays: 3, now: NOW };

	it("gives access to the end of the paid period, with leeway for renewals", () => {
		expect(subscriptionAccess(read(), options)).toEqual({
			status: "active",
			validUntil: new Date(end + RENEWAL_LEEWAY_MS).toISOString(),
		});
		expect(subscriptionAccess(read({ status: "trialing" }), options).status).toBe("active");
		expect(subscriptionAccess(read({ cancel_at_period_end: true }), options)).toEqual({
			status: "active",
			validUntil: new Date(end).toISOString(),
		});
		const cancelAt = NOW.getTime() + DAY;
		expect(subscriptionAccess(read({ cancel_at: cancelAt / 1000 }), options).validUntil).toBe(
			new Date(cancelAt).toISOString(),
		);
	});

	it("keeps access for the grace period after a failed renewal", () => {
		const renewed = NOW.getTime() - DAY;
		const pastDue = read({
			status: "past_due",
			items: {
				data: [
					{
						price: { id: "price_basic" },
						current_period_start: renewed / 1000,
						current_period_end: (renewed + 30 * DAY) / 1000,
					},
				],
			},
		});
		expect(subscriptionAccess(pastDue, options)).toEqual({
			status: "active",
			validUntil: new Date(renewed + 3 * DAY).toISOString(),
		});
		expect(subscriptionAccess(pastDue, { graceDays: 0, now: NOW }).status).toBe("ended");
		// Five days into the unpaid period: past the grace period.
		expect(subscriptionAccess(read({ status: "past_due" }), options).status).toBe("ended");
	});

	it("ends access for cancelled, unpaid, paused and unpaid-first-invoice subscriptions", () => {
		for (const status of ["canceled", "unpaid", "paused", "incomplete", "incomplete_expired"]) {
			expect(subscriptionAccess(read({ status }), options).status).toBe("ended");
		}
	});
});

describe("Stripe requests", () => {
	it("form-encodes nested parameters", () => {
		expect(
			formEncode({
				mode: "subscription",
				line_items: [{ price: "price_1", quantity: 1 }],
				subscription_data: { metadata: { userId: "u 1" } },
				customer: undefined,
			}),
		).toBe(
			"mode=subscription&line_items%5B0%5D%5Bprice%5D=price_1&line_items%5B0%5D%5Bquantity%5D=1&subscription_data%5Bmetadata%5D%5BuserId%5D=u%201",
		);
		expect(subscriptionUrl("sub_1")).toBe(
			"https://api.stripe.com/v1/subscriptions/sub_1?expand%5B0%5D=customer",
		);
	});

	it("reuses a known customer, or prefills the email for a new one", () => {
		const base = {
			priceId: "price_1",
			userId: "u1",
			tier: "supporter",
			successUrl: "https://example.com/ok",
			cancelUrl: "https://example.com/no",
		};
		expect(checkoutParams({ ...base, customerId: "cus_1", email: "a@example.com" })).toMatchObject({
			customer: "cus_1",
			customer_email: undefined,
			client_reference_id: "u1",
			subscription_data: { metadata: { userId: "u1", tier: "supporter" } },
		});
		expect(checkoutParams({ ...base, customerId: null, email: "a@example.com" })).toMatchObject({
			customer: undefined,
			customer_email: "a@example.com",
		});
	});
});

describe("emails", () => {
	it("normalizes", () => {
		expect(normalizeEmail(" Reader@Example.COM ")).toBe("reader@example.com");
		expect(normalizeEmail("not an email")).toBeNull();
	});
});
