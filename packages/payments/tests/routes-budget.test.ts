import { hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { linkedEmailKey } from "../src/links.js";
import {
	chargeUrl,
	checkoutSessionUrl,
	invoicePaymentsUrl,
	STRIPE_API,
	subscriptionUrl,
} from "../src/providers/stripe.js";
import { SITEVERIFY_URL } from "../src/turnstile.js";
import {
	countingContext,
	DAY,
	type Doc,
	LIMIT,
	type Options,
	responses,
	run,
	USER,
	WEBHOOK_SECRET,
	worst,
} from "./counting.js";
import { kofiBody, kofiPayment } from "./kofi-samples.js";
import { charge, dispute, invoicePayments, paymentSession } from "./stripe-samples.js";

/**
 * Bridge calls of each route and webhook, counted against the in-memory
 * context in `counting.ts`, normally and "contended" (every first
 * conditional write loses to a concurrent writer); the larger count must
 * stay under 30.
 */

async function signed(payload: unknown) {
	const body = JSON.stringify(payload);
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = toHex(await hmacSha256(utf8(WEBHOOK_SECRET), utf8(`${timestamp}.${body}`)));
	return { input: utf8(body), headers: { "stripe-signature": `t=${timestamp},v1=${signature}` } };
}

function stripeEvent(type: string, object: unknown, id = "evt_budget1") {
	return { id, object: "event", type, data: { object } };
}

function grantDoc(overrides: Doc = {}): Doc {
	return {
		provider: "stripe",
		kind: "subscription",
		sourceId: "sub_A",
		customer: "stripe:cus_A",
		refs: ["stripe:price_basic"],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(Date.now() + 20 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		...overrides,
	};
}

/** A world with a tier, a product, and a reader who has a subscription and linked emails. */
function seeded(options: Options = {}) {
	const world = countingContext(options);
	world.seed("tiers", "supporter", {
		slug: "supporter",
		name: "Supporter",
		rank: 1,
		description: null,
		refs: ["stripe:price_basic", "kofi:gold"],
		updatedAt: "x",
	});
	world.seed("products", "artbook", {
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["stripe:price_book", "kofi:shop:abc123"],
		updatedAt: "x",
	});
	world.seed("customers", "stripe:cus_A", {
		provider: "stripe",
		providerId: "cus_A",
		email: USER.email,
		userId: USER.id,
		createdAt: "x",
		updatedAt: "x",
	});
	world.seed("grants", "stripe:sub_A", grantDoc());
	return world;
}

describe("bridge calls of the new routes stay under 30", () => {
	const counts: Record<string, number> = {};

	it("checkout/guest (Turnstile, per-network and site-wide limits, Stripe)", async () => {
		const session = { id: "cs_g", url: "https://checkout.stripe.com/c/pay/cs_g" };
		for (const input of [
			{ kind: "tier", tier: "supporter", turnstileToken: "t" },
			{ kind: "product", product: "artbook", turnstileToken: "t" },
			{ kind: "tip", amount: 500, turnstileToken: "t" },
		]) {
			const calls = await worst(async (options) => {
				const world = seeded({
					...options,
					responses: responses([
						[SITEVERIFY_URL, { success: true }],
						[`${STRIPE_API}/checkout/sessions`, session],
					]),
				});
				const out = await run(world, "checkout/guest", input, { ip: "2001:db8::1" });
				expect(out.result).toMatchObject({ ok: true });
				return out;
			});
			counts[`checkout/guest ${input.kind}`] = calls;
		}
	});

	it("checkout/tip and checkout/product for signed-in readers", async () => {
		const session = { id: "cs_r", url: "https://checkout.stripe.com/c/pay/cs_r" };
		counts["checkout/tip"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([[`${STRIPE_API}/checkout/sessions`, session]]),
			});
			const out = await run(world, "checkout/tip", { amount: 500 }, { user: USER });
			expect(out.result).toMatchObject({ ok: true });
			return out;
		});
		counts["checkout/product"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([[`${STRIPE_API}/checkout/sessions`, session]]),
			});
			const out = await run(world, "checkout/product", { product: "artbook" }, { user: USER });
			expect(out.result).toMatchObject({ ok: true });
			return out;
		});
	});

	it("webhooks/stripe: a purchase, refunds and disputes", async () => {
		const event = async (type: string, object: unknown) => signed(stripeEvent(type, object));
		// A purchase already refunded when re-read: order, customer, grant, revocation.
		counts["webhooks/stripe purchase"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([
					[
						checkoutSessionUrl("cs_test_pay1"),
						paymentSession({ kind: "product", userId: USER.id, charge: { refunded: true } }),
					],
				]),
			});
			const { input, headers } = await event("checkout.session.completed", {
				id: "cs_test_pay1",
				mode: "payment",
			});
			const out = await run(world, "webhooks/stripe", input, { headers });
			expect(world.doc("grants", "stripe:pi_1")).toMatchObject({ revokedReason: "refunded" });
			return out;
		});
		// A refunded invoice: no order, so the invoice payments lookup, then a revocation.
		counts["webhooks/stripe refund (invoice)"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([
					[
						invoicePaymentsUrl("pi_inv"),
						invoicePayments("pi_inv", { id: "in_1", subscription: "sub_A" }),
					],
				]),
			});
			const { input, headers } = await event(
				"charge.refunded",
				charge({ id: "ch_inv", paymentIntent: "pi_inv", refunded: true }),
			);
			const out = await run(world, "webhooks/stripe", input, { headers });
			expect(world.doc("grants", "stripe:sub_A")).toMatchObject({ revokedReason: "refunded" });
			return out;
		});
		// A refunded purchase: the order and its product grant.
		counts["webhooks/stripe refund (order)"] = await worst(async (options) => {
			const world = seeded(options);
			world.seed("orders", "stripe:pi_1", {
				provider: "stripe",
				paymentId: "pi_1",
				kind: "product",
				amount: 1500,
				currency: "usd",
				status: "paid",
				amountRefunded: 0,
				refs: ["stripe:price_book"],
				customer: "stripe:cus_A",
				userId: USER.id,
				email: USER.email,
				visibility: "private",
				name: null,
				message: null,
				paidAt: "x",
				createdAt: "x",
				updatedAt: "x",
			});
			world.seed("grants", "stripe:pi_1", grantDoc({ kind: "product", sourceId: "pi_1" }));
			const { input, headers } = await event("charge.refunded", charge({ refunded: true }));
			return run(world, "webhooks/stripe", input, { headers });
		});
		// A dispute naming only the charge, for an invoice payment: two Stripe reads.
		counts["webhooks/stripe dispute"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([
					[chargeUrl("ch_1"), charge({ paymentIntent: "pi_inv" })],
					[
						invoicePaymentsUrl("pi_inv"),
						invoicePayments("pi_inv", { id: "in_1", subscription: "sub_B" }),
					],
				]),
			});
			const { input, headers } = await event(
				"charge.dispute.created",
				dispute({ paymentIntent: null }),
			);
			const out = await run(world, "webhooks/stripe", input, { headers });
			expect(world.doc("grants", "stripe:sub_B")).toMatchObject({ revokedReason: "disputed" });
			return out;
		});
		// Stripe fails: logged, the event left to retry.
		counts["webhooks/stripe failure"] = await worst(async (options) => {
			const world = seeded({
				...options,
				responses: responses([[subscriptionUrl("sub_A"), { error: { message: "Down" } }, 500]]),
			});
			const { input, headers } = await event("customer.subscription.updated", { id: "sub_A" });
			return run(world, "webhooks/stripe", input, { headers });
		});
	});

	it("webhooks/kofi: membership, shop order and donation", async () => {
		const deliveries = {
			membership: kofiPayment({
				type: "Subscription",
				isSubscriptionPayment: true,
				tierName: "Gold",
			}),
			shop: kofiPayment({ type: "Shop Order", shopItems: [{ direct_link_code: "abc123" }] }),
			donation: kofiPayment({ type: "Donation" }),
		};
		for (const [kind, payload] of Object.entries(deliveries)) {
			counts[`webhooks/kofi ${kind}`] = await worst(async (options) => {
				const world = seeded(options);
				const out = await run(world, "webhooks/kofi", utf8(kofiBody(payload)));
				return out;
			});
		}
	});

	it("supporters/list with a full page, linked emails and opt-outs", async () => {
		counts["supporters/list"] = await worst(async (options) => {
			const world = seeded(options);
			for (let i = 0; i < 60; i++) {
				world.seed("customers", `stripe:cus_${i}`, {
					provider: "stripe",
					providerId: `cus_${i}`,
					email: `s${i}@example.com`,
					userId: i % 2 === 0 ? `user-${i}` : null,
					createdAt: "x",
					updatedAt: "x",
				});
				world.seed(
					"grants",
					`stripe:sub_${i}`,
					grantDoc({ sourceId: `sub_${i}`, customer: `stripe:cus_${i}` }),
				);
				world.seed("linked_emails", await linkedEmailKey(`s${i}@example.com`), {
					email: `s${i}@example.com`,
					status: "confirmed",
					userId: `linked-${i}`,
				});
				world.seed("preferences", `user-${i}`, {
					userId: `user-${i}`,
					email: `s${i}@example.com`,
					supporterEmails: i % 4 !== 0,
					updatedAt: "x",
				});
			}
			const out = await run(world, "supporters/list", { tier: "supporter" });
			expect(out.result).toMatchObject({ ok: true });
			return out;
		});
	});

	it("account routes, the wall, preferences and the admin routes", async () => {
		const withOrders = (options: Options) => {
			const world = seeded({
				...options,
				responses: responses([
					[`${STRIPE_API}/subscriptions/sub_A`, { id: "sub_A", status: "canceled" }],
				]),
			});
			for (let i = 0; i < 20; i++) {
				world.seed("orders", `stripe:pi_${i}`, {
					provider: "stripe",
					paymentId: `pi_${i}`,
					kind: "tip",
					amount: 500,
					currency: "usd",
					status: "paid",
					amountRefunded: 0,
					refs: [],
					customer: "stripe:cus_A",
					userId: USER.id,
					email: USER.email,
					visibility: "private",
					name: null,
					message: null,
					paidAt: new Date().toISOString(),
					createdAt: "x",
					updatedAt: "x",
				});
			}
			world.seed("linked_emails", "k1", {
				email: "other@example.org",
				status: "confirmed",
				userId: USER.id,
				requestedBy: USER.id,
			});
			return world;
		};
		const reader = { userId: USER.id, email: USER.email };
		const simple: Array<[string, unknown, typeof USER | undefined]> = [
			["account/export", reader, undefined],
			["account/purge", reader, undefined],
			["access/check", { ...reader, product: "artbook" }, undefined],
			["access/me", {}, USER],
			["emails/preferences", { supporterEmails: false }, USER],
			["supporters/wall", { limit: "50" }, undefined],
			["grants/list", reader, undefined],
			["grants/revoke", { grant: "stripe:sub_A" }, undefined],
			["grants/clear-revocation", { grant: "stripe:sub_A" }, undefined],
			[
				"products/save",
				{ slug: "poster", name: "Poster", stripePrices: "price_poster" },
				undefined,
			],
			["tiers/save", { slug: "gold", name: "Gold", rank: 2, kofiTiers: "Gold Circle" }, undefined],
			["checkout/options", {}, undefined],
			["overview", {}, undefined],
		];
		for (const [name, input, user] of simple) {
			counts[name] = await worst(async (options) =>
				run(withOrders(options), name, input, { user }),
			);
		}
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts).length).toBeGreaterThanOrEqual(25);
		for (const [name, calls] of Object.entries(counts)) {
			expect({ name, calls }).toEqual({ name, calls: expect.any(Number) });
			expect(calls, name).toBeLessThan(LIMIT);
		}
	});
});

describe("Ko-fi retries", () => {
	it("applies a delivery that failed when Ko-fi sends it again with the same message_id", async () => {
		const world = seeded();
		const payload = kofiPayment({ type: "Donation", transactionId: "tx-retry" });
		const orders = (world.ctx.storage as unknown as Record<string, { compareAndSet: unknown }>)
			.orders;
		if (!orders) throw new Error("no orders store");
		const original = orders.compareAndSet as (...args: unknown[]) => Promise<unknown>;
		let failures = 1;
		orders.compareAndSet = async (...args: unknown[]) => {
			if (failures-- > 0) throw new Error("D1 is busy");
			return original(...args);
		};
		const failed = await run(world, "webhooks/kofi", utf8(kofiBody(payload)));
		expect(failed.result).toMatchObject({ status: 500 });
		expect(world.doc("events", `kofi:${payload.message_id}`)).toMatchObject({
			state: "received",
			lastError: "D1 is busy",
		});
		const retried = await run(world, "webhooks/kofi", utf8(kofiBody(payload)));
		expect(retried.result).toMatchObject({ status: 200 });
		expect(world.doc("events", `kofi:${payload.message_id}`)).toMatchObject({
			state: "applied",
			attempts: 2,
		});
		expect(world.doc("orders", "kofi:tx-retry")).toMatchObject({ kind: "donation", amount: 300 });
	});
});
