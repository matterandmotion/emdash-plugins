import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKOUT_ERRORS, errorText, routeBase, startCheckout } from "../astro/ui.js";
import {
	chargeUrl,
	checkoutSessionUrl,
	invoicePaymentsUrl,
	invoiceUrl,
	STRIPE_API,
	subscriptionUrl,
} from "../src/providers/stripe.js";
import { SITEVERIFY_URL } from "../src/turnstile.js";
import {
	type ChargeShape,
	charge,
	dispute,
	invoicePayments,
	paymentSession,
	type SessionShape,
} from "./stripe-samples.js";

/**
 * One-off payments, refunds, disputes and guest checkout end to end through
 * EmDash's runtime: signed sample Stripe events, a queued fake Stripe API
 * (`host.http.respond`, exact URLs) and the host's route authorization.
 */

const WEBHOOK_SECRET = "whsec_paymentsTestSecret";
const API_KEY = "rk_test_payments123";
const DAY = 86_400_000;
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_x";

type User = { id: string; email: string; name: string | null; role: number; createdAt: string };
let host: PluginRuntimeTestHost;
let reader: User;
let adminUser: User | undefined;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Demo", url: "https://example.com" } });
	await host.fixtures.plugin.setting("stripeSecretKey", API_KEY);
	await host.fixtures.plugin.setting("stripeWebhookSecret", WEBHOOK_SECRET);
	await host.fixtures.plugin.storage("tiers", "supporter", {
		slug: "supporter",
		name: "Supporter",
		rank: 1,
		description: null,
		refs: ["stripe:price_basic"],
		updatedAt: new Date(0).toISOString(),
	});
	await host.fixtures.plugin.storage("products", "artbook", {
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["stripe:price_book"],
		updatedAt: new Date(0).toISOString(),
	});
	reader = (await host.fixtures.user({ email: "reader@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	adminUser = undefined;
	await host.dispose();
});

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function call(route: string, body: unknown = {}, user: User | null = reader) {
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		...(user ? { user } : {}),
	});
	const parsed = (await response.json()) as { data?: Record<string, unknown> };
	return { status: response.status, body: parsed.data ?? (parsed as Record<string, unknown>) };
}

async function asAdmin(route: string, body: unknown = {}) {
	adminUser ??= (await host.fixtures.user({ email: "admin@example.com", role: "admin" })) as User;
	return call(route, body, adminUser);
}

async function check(query: { tier?: string | null; product?: string }) {
	return (await asAdmin("access/check", { userId: reader.id, email: reader.email, ...query }))
		.body as { allowed: boolean; reason: string; tiers: string[] };
}

let eventCounter = 0;

function stripeEvent(type: string, object: Record<string, unknown>) {
	eventCounter++;
	return {
		id: `evt_pay${eventCounter}`,
		object: "event",
		api_version: "2025-03-31.basil",
		created: Math.floor(Date.now() / 1000),
		livemode: false,
		type,
		data: { object },
	};
}

async function deliver(payload: unknown) {
	const body = JSON.stringify(payload);
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = toHex(await hmacSha256(utf8(WEBHOOK_SECRET), utf8(`${timestamp}.${body}`)));
	const response = await host.actions.routes.request("webhooks/stripe", {
		method: "POST",
		rawBody: body,
		headers: {
			"content-type": "application/json",
			"stripe-signature": `t=${timestamp},v1=${signature}`,
		},
	});
	return { status: response.status, text: await response.text() };
}

/** Stripe answers the re-read of a payment-mode session. */
async function sessionIs(shape: SessionShape = {}) {
	await host.http.respond(
		checkoutSessionUrl(shape.id ?? "cs_test_pay1"),
		json(paymentSession(shape)),
	);
}

function paymentCompleted(id = "cs_test_pay1", type = "checkout.session.completed") {
	return stripeEvent(type, { id, object: "checkout.session", mode: "payment" });
}

/** A product bought by the reader (session re-read, then the event). */
async function buyArtbook(shape: SessionShape = {}) {
	await sessionIs({ kind: "product", userId: reader.id, ...shape });
	return deliver(paymentCompleted(shape.id));
}

function refunded(shape: ChargeShape = {}) {
	return stripeEvent("charge.refunded", charge(shape));
}

function requests(path: string) {
	return host.http.requests().filter((request) => request.url.startsWith(`${STRIPE_API}${path}`));
}

function form(body: Uint8Array | undefined) {
	return Object.fromEntries(
		new URLSearchParams(new TextDecoder().decode(body ?? new Uint8Array())),
	);
}

describe("one-off checkouts", () => {
	it("starts a tip within the bounds, or a preset", async () => {
		await host.http.respond(
			`${STRIPE_API}/checkout/sessions`,
			json({ id: "cs_x", url: CHECKOUT_URL }),
		);
		expect((await call("checkout/tip", { amount: 700 })).body).toEqual({
			ok: true,
			url: CHECKOUT_URL,
		});
		expect(form(requests("/checkout/sessions")[0]?.body)).toMatchObject({
			mode: "payment",
			"line_items[0][price_data][unit_amount]": "700",
			"line_items[0][price_data][currency]": "usd",
			"line_items[0][price_data][product_data][name]": "Tip for Demo",
			client_reference_id: reader.id,
			customer_creation: "always",
			customer_email: "reader@example.com",
			"metadata[kind]": "tip",
		});
		expect((await call("checkout/tip", { amount: 50 })).body).toEqual({
			ok: false,
			error: "invalid-amount",
		});
		expect((await call("checkout/tip", { amount: 700, message: "x".repeat(501) })).body).toEqual({
			ok: false,
			error: "invalid-message",
		});
		// A message rides along in the session's metadata.
		await host.http.respond(
			`${STRIPE_API}/checkout/sessions`,
			json({ id: "cs_y", url: CHECKOUT_URL }),
		);
		await call("checkout/tip", { amount: 700, message: " Keep going! " });
		expect(form(requests("/checkout/sessions")[1]?.body)).toMatchObject({
			"metadata[message]": "Keep going!",
		});
		expect((await call("checkout/tip", { amount: 700 }, null)).status).toBe(401);
	});

	it("sells a product once", async () => {
		await host.http.respond(
			`${STRIPE_API}/checkout/sessions`,
			json({ id: "cs_x", url: CHECKOUT_URL }),
		);
		expect((await call("checkout/product", { product: "artbook" })).body).toEqual({
			ok: true,
			url: CHECKOUT_URL,
		});
		expect(form(requests("/checkout/sessions")[0]?.body)).toMatchObject({
			mode: "payment",
			"line_items[0][price]": "price_book",
			"metadata[product]": "artbook",
		});
		expect((await call("checkout/product", { product: "poster" })).body).toEqual({
			ok: false,
			error: "unknown-product",
		});
		expect(
			(await call("checkout/product", { product: "artbook", price: "price_basic" })).body,
		).toEqual({ ok: false, error: "no-price" });

		await buyArtbook();
		expect((await call("checkout/product", { product: "artbook" })).body).toEqual({
			ok: false,
			error: "already-owned",
		});
	});

	it("records a purchase as an order and a product grant, once", async () => {
		expect(await buyArtbook()).toEqual({ status: 200, text: "Applied." });
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			provider: "stripe",
			paymentId: "pi_1",
			kind: "product",
			amount: 1500,
			currency: "usd",
			status: "paid",
			refs: ["stripe:price_book"],
			customer: "stripe:cus_P",
			userId: reader.id,
			email: "reader@example.com",
		});
		expect(await host.inspect.storage.get("grants", "stripe:pi_1")).toMatchObject({
			kind: "product",
			refs: ["stripe:price_book"],
			status: "active",
			validUntil: null,
		});
		expect(await check({ product: "artbook" })).toEqual({ allowed: true, reason: "ok", tiers: [] });
		// A product isn't a tier.
		expect(await check({ tier: null })).toMatchObject({ allowed: false });
		const me = await call("access/me");
		expect(me.body).toMatchObject({
			products: [{ slug: "artbook", name: "Artbook" }],
			memberships: [],
		});

		// The same payment again (a delayed-payment event for the same session).
		await sessionIs({ kind: "product", userId: reader.id });
		expect(
			(await deliver(paymentCompleted("cs_test_pay1", "checkout.session.async_payment_succeeded")))
				.text,
		).toBe("Applied.");
		expect(await host.inspect.storage.list("orders")).toHaveLength(1);
	});

	it("waits for a delayed payment to clear", async () => {
		await sessionIs({ kind: "product", paymentStatus: "unpaid" });
		expect((await deliver(paymentCompleted())).text).toBe("Ignored.");
		expect(await host.inspect.storage.list("orders")).toEqual([]);
	});

	it("records a tip as an order only, and limits time-boxed products", async () => {
		await sessionIs({ id: "cs_test_tip", kind: "tip", paymentIntent: "pi_tip", amount: 500 });
		await deliver(paymentCompleted("cs_test_tip"));
		expect(await host.inspect.storage.get("orders", "stripe:pi_tip")).toMatchObject({
			kind: "tip",
			amount: 500,
			refs: [],
		});
		expect(await host.inspect.storage.get("grants", "stripe:pi_tip")).toBeNull();

		await buyArtbook({
			id: "cs_test_pass",
			paymentIntent: "pi_pass",
			prices: [{ id: "price_book", accessDays: "30" }],
		});
		const pass = (await host.inspect.storage.get("grants", "stripe:pi_pass")) as {
			validUntil: string;
		};
		expect(Date.parse(pass.validUntil)).toBeGreaterThan(Date.now() + 29 * DAY);
		expect(Date.parse(pass.validUntil)).toBeLessThan(Date.now() + 31 * DAY);
	});

	it("records a payment refunded before its checkout event arrived as refunded", async () => {
		await buyArtbook({ charge: { refunded: true } });
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "refunded",
			amountRefunded: 1500,
		});
		expect(await host.inspect.storage.get("grants", "stripe:pi_1")).toMatchObject({
			revokedReason: "refunded",
		});
		expect(await check({ product: "artbook" })).toMatchObject({
			allowed: false,
			reason: "no-product",
		});
	});
});

describe("refunds and disputes", () => {
	it("revokes a refunded purchase; a partial refund only marks the order", async () => {
		await buyArtbook();
		expect((await deliver(refunded({ amountRefunded: 500 }))).text).toBe("Applied.");
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "partially_refunded",
			amountRefunded: 500,
		});
		expect(await check({ product: "artbook" })).toMatchObject({ allowed: true });

		expect((await deliver(refunded({ refunded: true }))).text).toBe("Applied.");
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "refunded",
			amountRefunded: 1500,
		});
		expect(await check({ product: "artbook" })).toMatchObject({ allowed: false });

		// A late partial-refund event can't lower the refunded amount.
		await deliver(refunded({ amountRefunded: 500 }));
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "refunded",
			amountRefunded: 1500,
		});
		// No Stripe lookups were needed: the order named the payment.
		expect(requests("/invoice_payments")).toEqual([]);
	});

	it("revokes the subscription behind a refunded invoice, and keeps it revoked until cleared", async () => {
		// The reader subscribes.
		await host.http.respond(subscriptionUrl("sub_A"), json(subscriptionBody()));
		await deliver(
			stripeEvent("checkout.session.completed", {
				id: "cs_sub",
				mode: "subscription",
				customer: "cus_A",
				subscription: "sub_A",
				client_reference_id: reader.id,
			}),
		);
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: true });

		// Basil: the charge names no invoice, so the plugin asks for its invoice payments.
		await host.http.respond(
			invoicePaymentsUrl("pi_inv"),
			json(invoicePayments("pi_inv", { id: "in_1", subscription: "sub_A" })),
		);
		const refund = refunded({ id: "ch_inv", paymentIntent: "pi_inv", refunded: true });
		expect(await deliver(refund)).toEqual({ status: 200, text: "Applied." });
		expect(requests("/invoice_payments")).toHaveLength(1);
		expect(await host.inspect.storage.get("grants", "stripe:sub_A")).toMatchObject({
			revokedReason: "refunded",
		});
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: false });

		// Stripe still says active: later events don't undo the revocation.
		await host.http.respond(subscriptionUrl("sub_A"), json(subscriptionBody()));
		await deliver(stripeEvent("customer.subscription.updated", { id: "sub_A" }));
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: false });
		expect((await call("access/me")).body).toMatchObject({ tiers: [] });

		// An admin clears it.
		expect((await asAdmin("grants/list", { userId: reader.id })).body).toMatchObject({
			ok: true,
			grants: [{ grant: "stripe:sub_A", revokedReason: "refunded" }],
		});
		expect((await call("grants/clear-revocation", { grant: "stripe:sub_A" })).status).toBe(403);
		expect((await asAdmin("grants/clear-revocation", { grant: "stripe:sub_A" })).body).toEqual({
			ok: true,
		});
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: true });
	});

	it("reads the invoice of an older webhook version's charge", async () => {
		await host.http.respond(
			invoiceUrl("in_old"),
			json({ id: "in_old", object: "invoice", subscription: "sub_old", customer: "cus_A" }),
		);
		const refund = refunded({
			id: "ch_old",
			paymentIntent: "pi_old",
			invoice: "in_old",
			refunded: true,
		});
		expect((await deliver(refund)).text).toBe("Applied.");
		// Revoked before the subscription was ever seen: a stub keeps it revoked.
		expect(await host.inspect.storage.get("grants", "stripe:sub_old")).toMatchObject({
			status: "ended",
			revokedReason: "refunded",
			customer: "stripe:cus_A",
		});
		await host.fixtures.plugin.storage("tiers", "supporter", {
			slug: "supporter",
			name: "Supporter",
			rank: 1,
			description: null,
			refs: ["stripe:price_basic"],
			updatedAt: new Date(0).toISOString(),
		});
		await host.http.respond(subscriptionUrl("sub_old"), json(subscriptionBody({ id: "sub_old" })));
		await deliver(stripeEvent("customer.subscription.created", { id: "sub_old" }));
		expect(await host.inspect.storage.get("grants", "stripe:sub_old")).toMatchObject({
			status: "active",
			revokedReason: "refunded",
		});
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: false });
	});

	it("ignores refunds of payments the plugin didn't make", async () => {
		await host.http.respond(invoicePaymentsUrl("pi_other"), json({ object: "list", data: [] }));
		const refund = refunded({ id: "ch_other", paymentIntent: "pi_other", refunded: true });
		expect((await deliver(refund)).text).toBe("Ignored.");
		expect(
			(await deliver(refunded({ id: "ch_p", paymentIntent: "pi_p", amountRefunded: 1 }))).text,
		).toBe("Ignored.");
	});

	it("revokes a disputed purchase, finding the payment through the charge when needed", async () => {
		await buyArtbook();
		await host.http.respond(chargeUrl("ch_1"), json(charge({ disputed: true })));
		expect(
			(await deliver(stripeEvent("charge.dispute.created", dispute({ paymentIntent: null })))).text,
		).toBe("Applied.");
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "disputed",
		});
		expect(await check({ product: "artbook" })).toMatchObject({ allowed: false });
		// A refund after the dispute keeps the order disputed.
		await deliver(refunded({ refunded: true }));
		expect(await host.inspect.storage.get("orders", "stripe:pi_1")).toMatchObject({
			status: "disputed",
			amountRefunded: 1500,
		});
		// An admin decides when access comes back.
		await asAdmin("grants/clear-revocation", { grant: "stripe:pi_1" });
		expect(await check({ product: "artbook" })).toMatchObject({ allowed: true });
		expect(
			(await asAdmin("grants/revoke", { grant: "stripe:pi_1", reason: "chargeback lost" })).body,
		).toEqual({
			ok: true,
			reason: "chargeback lost",
		});
		expect(await check({ product: "artbook" })).toMatchObject({ allowed: false });
		expect((await asAdmin("grants/revoke", { grant: "stripe:pi_none" })).body).toEqual({
			ok: false,
			error: "not-found",
		});
	});
});

function subscriptionBody(shape: { id?: string } = {}) {
	const now = Date.now();
	return {
		id: shape.id ?? "sub_A",
		object: "subscription",
		status: "active",
		customer: { id: "cus_A", object: "customer", email: "reader@example.com" },
		cancel_at_period_end: false,
		cancel_at: null,
		metadata: { userId: reader.id, tier: "supporter" },
		items: {
			object: "list",
			data: [
				{
					id: "si_1",
					price: { id: "price_basic" },
					current_period_start: Math.floor((now - 5 * DAY) / 1000),
					current_period_end: Math.floor((now + 25 * DAY) / 1000),
				},
			],
		},
	};
}

describe("guest checkout", () => {
	/** A public call as an anonymous visitor from `ip` (EmDash's resolved client IP). */
	async function guest(input: Record<string, unknown>, ip: string | null = "203.0.113.7") {
		return (await host.transport.invokeRoute("checkout/guest", input, {
			meta: { ip, userAgent: null, referer: null, geo: null },
		})) as { ok: boolean; url?: string; error?: string };
	}

	async function stripeAnswers(times = 1) {
		for (let i = 0; i < times; i++) {
			await host.http.respond(
				`${STRIPE_API}/checkout/sessions`,
				json({ id: "cs_g", url: CHECKOUT_URL }),
			);
		}
	}

	it("starts a subscription, a purchase or a tip for a guest", async () => {
		await stripeAnswers(3);
		expect(await guest({ kind: "tier", tier: "supporter", email: "Guest@Example.com" })).toEqual({
			ok: true,
			url: CHECKOUT_URL,
		});
		expect(form(requests("/checkout/sessions")[0]?.body)).toEqual({
			mode: "subscription",
			"line_items[0][price]": "price_basic",
			"line_items[0][quantity]": "1",
			success_url: "https://example.com/account?support=thanks",
			cancel_url: "https://example.com/support",
			customer_email: "guest@example.com",
			"metadata[tier]": "supporter",
			"subscription_data[metadata][tier]": "supporter",
		});
		expect(await guest({ kind: "product", product: "artbook" })).toMatchObject({ ok: true });
		expect(await guest({ kind: "tip", amount: 300 })).toMatchObject({ ok: true });
		expect(form(requests("/checkout/sessions")[1]?.body)).toMatchObject({
			"line_items[0][price]": "price_book",
			customer_creation: "always",
		});
		expect(form(requests("/checkout/sessions")[2]?.body)).toMatchObject({
			mode: "payment",
			"line_items[0][price_data][unit_amount]": "300",
			"metadata[kind]": "tip",
		});
		expect(form(requests("/checkout/sessions")[2]?.body)).not.toHaveProperty("client_reference_id");

		// Also reachable over HTTP without signing in.
		await stripeAnswers();
		const http = await call("checkout/guest", { kind: "tip", amount: 300 }, null);
		expect(http).toMatchObject({ status: 200, body: { ok: true } });
	});

	it("checks the request before anything is counted", async () => {
		expect(await guest({ kind: "tip", amount: 1 })).toEqual({ ok: false, error: "invalid-amount" });
		expect(await guest({ kind: "gift" })).toEqual({ ok: false, error: "invalid-kind" });
		expect(await guest({ kind: "tier", tier: "supporter", email: "nope" })).toEqual({
			ok: false,
			error: "invalid-email",
		});
		expect(await guest({ kind: "tier", tier: "gold" })).toEqual({
			ok: false,
			error: "unknown-tier",
		});
		await host.fixtures.plugin.setting("stripeSecretKey", "");
		expect(await guest({ kind: "tip", amount: 300 })).toEqual({
			ok: false,
			error: "not-configured",
		});
		await host.fixtures.plugin.setting("stripeSecretKey", API_KEY);
		await host.fixtures.plugin.setting("guestCheckoutsPerHour", 0);
		expect(await guest({ kind: "tip", amount: 300 })).toEqual({
			ok: false,
			error: "guest-checkout-off",
		});
		expect(host.http.requests()).toEqual([]);
	});

	it("limits each client network, counting an IPv6 /64 as one client", async () => {
		await stripeAnswers(7);
		for (let i = 0; i < 5; i++) {
			expect(await guest({ kind: "tip", amount: 300 }, `2001:db8:1:2::${i + 1}`)).toMatchObject({
				ok: true,
			});
		}
		expect(await guest({ kind: "tip", amount: 300 }, "2001:db8:1:2:ffff::9")).toEqual({
			ok: false,
			error: "rate-limited",
		});
		expect(await guest({ kind: "tip", amount: 300 }, "2001:db8:1:3::1")).toMatchObject({
			ok: true,
		});
		expect(await guest({ kind: "tip", amount: 300 }, "203.0.113.9")).toMatchObject({ ok: true });
		// The limit documents hold no address.
		const limits = JSON.stringify(await host.inspect.storage.list("limits"));
		expect(limits).not.toMatch(/2001|203\.0/);
	});

	it("caps guest checkouts site-wide", async () => {
		await host.fixtures.plugin.setting("guestCheckoutsPerHour", 2);
		await stripeAnswers(2);
		expect(await guest({ kind: "tip", amount: 300 }, "198.51.100.1")).toMatchObject({ ok: true });
		expect(await guest({ kind: "tip", amount: 300 }, null)).toMatchObject({ ok: true });
		expect(await guest({ kind: "tip", amount: 300 }, "198.51.100.3")).toEqual({
			ok: false,
			error: "busy",
		});
	});

	it("checks a Turnstile token when Turnstile is set up", async () => {
		await host.fixtures.plugin.setting("turnstileSecretKey", "1x0000000000000000000000000000000AA");
		await host.fixtures.plugin.setting("guestCheckoutsPerHour", 1);
		await host.http.respond(
			SITEVERIFY_URL,
			json({ success: false, "error-codes": ["invalid-input-response"] }),
		);
		expect(await guest({ kind: "tip", amount: 300, turnstileToken: "bad" })).toEqual({
			ok: false,
			error: "turnstile-failed",
		});
		const [verify] = host.http.requests().filter((request) => request.url === SITEVERIFY_URL);
		expect(form(verify?.body)).toEqual({
			secret: "1x0000000000000000000000000000000AA",
			response: "bad",
			remoteip: "203.0.113.7",
		});
		// Failed checks don't use up the site's allowance.
		await host.http.respond(SITEVERIFY_URL, json({ success: true, "error-codes": [] }));
		await stripeAnswers();
		expect(await guest({ kind: "tip", amount: 300, turnstileToken: "good" })).toMatchObject({
			ok: true,
		});
		// The site's allowance is used up now: refused before Turnstile or any write.
		const verifications = host.http.requests().length;
		expect(await guest({ kind: "tip", amount: 300 })).toEqual({ ok: false, error: "busy" });
		expect(host.http.requests()).toHaveLength(verifications);
	});

	it("lets a guest buy a product with the widget's Turnstile token, as BuyButton does", async () => {
		await host.fixtures.plugin.setting("turnstileSecretKey", "1x0000000000000000000000000000000AA");
		// The browser's fetch, answered by the host: no session, so a visitor.
		const browser = (async (url: string | URL | Request, init?: RequestInit) =>
			host.actions.routes.request(String(url).slice(`${routeBase()}/`.length), {
				method: "POST",
				body: JSON.parse(String(init?.body ?? "{}")),
				headers: { "X-EmDash-Request": "1" },
			})) as typeof fetch;
		// BuyButton's steps on a cached page (signed in unknown, guests allowed).
		const buy = (token: string | null) =>
			startCheckout(
				{ base: routeBase(), signedIn: null, guest: true, signInHref: "/sign-in?next=%2Fsupport" },
				{ route: "checkout/product", body: { product: "artbook" } },
				{ kind: "product", product: "artbook" },
				() => token,
				browser,
			);

		// The widget isn't done yet: refused before siteverify or Stripe, with a clear message.
		expect(await buy(null)).toEqual({ error: "turnstile-failed" });
		expect(host.http.requests()).toEqual([]);
		expect(errorText("turnstile-failed", CHECKOUT_ERRORS, "Something went wrong.")).toBe(
			"The security check didn't pass. Please complete it and try again.",
		);
		// A token siteverify refuses (used twice, or expired).
		await host.http.respond(
			SITEVERIFY_URL,
			json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
		);
		expect(await buy("used-token")).toEqual({ error: "turnstile-failed" });
		// A fresh token: checked, then Stripe Checkout for the product's price.
		await host.http.respond(SITEVERIFY_URL, json({ success: true, "error-codes": [] }));
		await stripeAnswers();
		expect(await buy("fresh-token")).toEqual({ url: CHECKOUT_URL });
		const verified = host.http.requests().filter((request) => request.url === SITEVERIFY_URL);
		expect(verified.map((request) => form(request.body).response)).toEqual([
			"used-token",
			"fresh-token",
		]);
		expect(form(requests("/checkout/sessions")[0]?.body)).toMatchObject({
			mode: "payment",
			"line_items[0][price]": "price_book",
			"metadata[product]": "artbook",
		});
		expect(form(requests("/checkout/sessions")[0]?.body)).not.toHaveProperty("client_reference_id");
	});

	it("matches a guest's subscription to the account with that email", async () => {
		await host.http.respond(
			subscriptionUrl("sub_G"),
			json({ ...subscriptionBody({ id: "sub_G" }), metadata: { tier: "supporter" } }),
		);
		await deliver(
			stripeEvent("checkout.session.completed", {
				id: "cs_guest",
				mode: "subscription",
				customer: "cus_A",
				subscription: "sub_G",
				client_reference_id: null,
				customer_details: { email: "reader@example.com" },
			}),
		);
		expect(await host.inspect.storage.get("customers", "stripe:cus_A")).toMatchObject({
			userId: null,
		});
		expect(await check({ tier: "supporter" })).toMatchObject({ allowed: true });
	});
});

describe("account data with orders", () => {
	it("exports orders, and purge keeps only anonymised totals", async () => {
		await buyArtbook();
		await sessionIs({ id: "cs_test_tip", kind: "tip", paymentIntent: "pi_tip", amount: 500 });
		await deliver(paymentCompleted("cs_test_tip"));
		await call("emails/preferences", { supporterEmails: false });

		const exported = await asAdmin("account/export", { userId: reader.id, email: reader.email });
		expect(exported.body).toMatchObject({
			ok: true,
			data: {
				orders: [
					expect.objectContaining({
						paymentId: expect.stringMatching(/^pi_/),
						kind: expect.any(String),
					}),
					expect.objectContaining({ paymentId: expect.stringMatching(/^pi_/) }),
				],
				memberships: [expect.objectContaining({ kind: "product", refs: ["stripe:price_book"] })],
				preferences: { supporterEmails: false },
				privateFeed: { exists: false, createdAt: null },
			},
		});

		const purged = await asAdmin("account/purge", { userId: reader.id, email: reader.email });
		expect(purged.body).toEqual({
			ok: true,
			cancelled: 0,
			deleted: {
				customers: 1,
				grants: 1,
				linked_emails: 0,
				orders: 2,
				preferences: 1,
				feed_tokens: 0,
			},
			anonymised: { orders: 2 },
		});
		const orders = (await host.inspect.storage.list("orders")) as Array<{
			id: string;
			data: unknown;
		}>;
		expect(orders).toHaveLength(2);
		for (const order of orders) {
			expect(order.id).toMatch(/^anon:[0-9a-f]{32}$/);
			expect(order.data).toMatchObject({
				anonymised: true,
				customer: null,
				userId: null,
				email: null,
			});
		}
		expect(JSON.stringify(orders)).not.toMatch(/reader@|pi_|cus_|cs_/);
		expect(orders.map((order) => (order.data as { amount: number }).amount).sort()).toEqual([
			1500, 500,
		]);

		const again = await asAdmin("account/purge", { userId: reader.id, email: reader.email });
		expect(again.body).toMatchObject({
			ok: true,
			deleted: {
				customers: 0,
				grants: 0,
				linked_emails: 0,
				orders: 0,
				preferences: 0,
				feed_tokens: 0,
			},
		});
	});
});
