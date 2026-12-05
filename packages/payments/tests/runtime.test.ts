import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { priceUrl, STRIPE_API, STRIPE_VERSION, subscriptionUrl } from "../src/providers/stripe.js";

/**
 * End to end through EmDash's runtime: signed sample Stripe events go through
 * the webhook route, the Stripe API is a queued fake (`host.http.respond`),
 * and routes go through the host's authorization.
 */

const WEBHOOK_SECRET = "whsec_runtimeTestSecret";
const API_KEY = "rk_test_runtime123";
const DAY = 86_400_000;
let host: PluginRuntimeTestHost;

type User = { id: string; email: string; name: string | null; role: number; createdAt: string };
let reader: User;
let adminUser: User | undefined;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Demo", url: "https://example.com" } });
	// Raw fixtures: saving secrets through the admin needs EMDASH_ENCRYPTION_KEY,
	// which the test host can't set. `ctx.settings.list()` reads them either way.
	await host.fixtures.plugin.setting("stripeSecretKey", API_KEY);
	await host.fixtures.plugin.setting("stripeWebhookSecret", WEBHOOK_SECRET);
	await saveTierFixture("supporter", "Supporter", 1, ["price_basic"]);
	await saveTierFixture("patron", "Patron", 2, ["price_plus"]);
	reader = (await host.fixtures.user({
		email: "reader@example.com",
		role: "subscriber",
	})) as User;
});

afterEach(async () => {
	adminUser = undefined;
	await host.dispose();
});

async function saveTierFixture(slug: string, name: string, rank: number, prices: string[]) {
	await host.fixtures.plugin.storage("tiers", slug, {
		slug,
		name,
		rank,
		description: null,
		refs: prices.map((price) => `stripe:${price}`),
		updatedAt: new Date(0).toISOString(),
	});
}

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function asAdmin(route: string, body: unknown = {}) {
	adminUser ??= (await host.fixtures.user({ email: "admin@example.com", role: "admin" })) as User;
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		user: adminUser,
	});
	return {
		status: response.status,
		body: ((await response.json()) as { data: Record<string, unknown> }).data,
	};
}

/** As a signed-in reader, or anonymously with `user: null`. */
async function asReader(route: string, body: unknown = {}, user: User | null = reader) {
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		...(user ? { user } : {}),
	});
	const parsed = (await response.json()) as { data?: Record<string, unknown> };
	return { status: response.status, body: parsed.data ?? (parsed as Record<string, unknown>) };
}

/** The site's in-process access check (hub-only route). */
async function check(tier: string | null, who: { userId?: string; email?: string } = {}) {
	const result = await asAdmin("access/check", {
		userId: reader.id,
		email: reader.email,
		...who,
		tier,
	});
	return result.body as { allowed: boolean; reason: string; tiers: string[] };
}

let eventCounter = 0;

function stripeEvent(type: string, object: Record<string, unknown>, id?: string) {
	eventCounter++;
	return {
		id: id ?? `evt_test${eventCounter}`,
		object: "event",
		api_version: "2026-11-18.endive",
		created: Math.floor(Date.now() / 1000),
		livemode: false,
		pending_webhooks: 1,
		request: { id: null, idempotency_key: null },
		type,
		data: { object },
	};
}

async function deliver(
	payload: unknown,
	options: { secret?: string; timestamp?: number; signature?: string | null } = {},
) {
	const body = JSON.stringify(payload);
	const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
	const signature = toHex(
		await hmacSha256(utf8(options.secret ?? WEBHOOK_SECRET), utf8(`${timestamp}.${body}`)),
	);
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (options.signature !== null) {
		headers["stripe-signature"] = options.signature ?? `t=${timestamp},v1=${signature}`;
	}
	const response = await host.actions.routes.request("webhooks/stripe", {
		method: "POST",
		rawBody: body,
		headers,
	});
	return { status: response.status, text: await response.text() };
}

interface SubscriptionShape {
	id?: string;
	customer?: string;
	email?: string;
	status?: string;
	price?: string;
	start?: number;
	end?: number;
	cancelAtPeriodEnd?: boolean;
	userId?: string | null;
}

/** A Subscription as Stripe returns it for our pinned (basil) version, customer expanded. */
function subscription(shape: SubscriptionShape = {}) {
	const now = Date.now();
	const start = shape.start ?? now - 5 * DAY;
	const end = shape.end ?? now + 25 * DAY;
	return {
		id: shape.id ?? "sub_A",
		object: "subscription",
		status: shape.status ?? "active",
		customer: {
			id: shape.customer ?? "cus_A",
			object: "customer",
			email: shape.email ?? "reader@example.com",
		},
		cancel_at_period_end: shape.cancelAtPeriodEnd ?? false,
		cancel_at: shape.cancelAtPeriodEnd ? Math.floor(end / 1000) : null,
		metadata: shape.userId === null ? {} : { userId: shape.userId ?? reader.id, tier: "supporter" },
		items: {
			object: "list",
			data: [
				{
					id: "si_1",
					object: "subscription_item",
					price: { id: shape.price ?? "price_basic", object: "price" },
					quantity: 1,
					current_period_start: Math.floor(start / 1000),
					current_period_end: Math.floor(end / 1000),
				},
			],
		},
	};
}

async function stripeHas(shape: SubscriptionShape = {}) {
	await host.http.respond(subscriptionUrl(shape.id ?? "sub_A"), json(subscription(shape)));
}

function checkoutCompleted(
	shape: { subscription?: string; customer?: string; userId?: string } = {},
) {
	return stripeEvent("checkout.session.completed", {
		id: "cs_test_1",
		object: "checkout.session",
		mode: "subscription",
		status: "complete",
		payment_status: "paid",
		client_reference_id: shape.userId ?? reader.id,
		customer: shape.customer ?? "cus_A",
		customer_details: { email: "Reader@Example.com", name: "A Reader" },
		subscription: shape.subscription ?? "sub_A",
	});
}

function stripeRequests(path: string) {
	return host.http.requests().filter((request) => request.url.startsWith(`${STRIPE_API}${path}`));
}

function form(body: Uint8Array): URLSearchParams {
	return new URLSearchParams(new TextDecoder().decode(body));
}

describe("setup", () => {
	it("schedules the hourly sweep", async () => {
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("sweep");
	});

	it("reports what's missing", async () => {
		await host.fixtures.plugin.setting("stripeSecretKey", "");
		await host.fixtures.plugin.setting("stripeWebhookSecret", "");
		const { body } = await asAdmin("overview");
		expect(body.problems).toEqual([
			"Set up a payment provider to take payments: Stripe (an API key and a webhook signing secret), Patreon or Ko-fi.",
		]);
		expect(body.webhookUrl).toBe(
			"https://example.com/_emdash/api/plugins/mm-payments/webhooks/stripe",
		);
		expect(body.mode).toBeNull();
	});
});

describe("Stripe webhooks", () => {
	it("refuses unsigned, wrongly signed and replayed deliveries", async () => {
		const event = checkoutCompleted();
		expect((await deliver(event, { signature: null })).status).toBe(400);
		expect((await deliver(event, { secret: "whsec_someoneElse" })).status).toBe(400);
		const old = Math.floor(Date.now() / 1000) - 600;
		expect((await deliver(event, { timestamp: old })).status).toBe(400);
		expect(await host.inspect.storage.list("events")).toEqual([]);
		expect(host.http.requests()).toEqual([]);

		await host.fixtures.plugin.setting("stripeWebhookSecret", "");
		expect((await deliver(event)).status).toBe(503);
	});

	it("applies a subscription checkout and gives the reader the tier", async () => {
		await stripeHas();
		const event = checkoutCompleted();
		expect(await deliver(event)).toEqual({ status: 200, text: "Applied." });

		const fetched = stripeRequests("/subscriptions/sub_A");
		expect(fetched).toHaveLength(1);
		expect(fetched[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
		expect(fetched[0]?.headers["stripe-version"]).toBe(STRIPE_VERSION);

		expect(await host.inspect.storage.get("customers", "stripe:cus_A")).toMatchObject({
			provider: "stripe",
			providerId: "cus_A",
			email: "reader@example.com",
			userId: reader.id,
		});
		expect(await host.inspect.storage.get("grants", "stripe:sub_A")).toMatchObject({
			customer: "stripe:cus_A",
			refs: ["stripe:price_basic"],
			status: "active",
			providerStatus: "active",
		});
		expect(await host.inspect.storage.get("events", `stripe:${event.id}`)).toMatchObject({
			type: "checkout.session.completed",
			state: "applied",
			attempts: 1,
			object: "sub_A",
		});

		expect(await check("supporter")).toEqual({ allowed: true, reason: "ok", tiers: ["supporter"] });
		expect(await check(null)).toMatchObject({ allowed: true });
		expect(await check("patron")).toMatchObject({ allowed: false, reason: "no-tier" });
		expect(await check("gold")).toMatchObject({ allowed: false, reason: "unknown-tier" });

		const me = await asReader("access/me");
		expect(me.body).toMatchObject({
			signedIn: true,
			tiers: [{ slug: "supporter", name: "Supporter", rank: 1 }],
			canManage: true,
		});
		expect((me.body.memberships as unknown[])[0]).toMatchObject({
			provider: "stripe",
			tiers: [{ slug: "supporter", name: "Supporter" }],
			active: true,
			status: "active",
			renews: true,
		});
	});

	it("applies a repeated delivery once", async () => {
		await stripeHas();
		const event = checkoutCompleted();
		expect((await deliver(event)).text).toBe("Applied.");
		expect(await deliver(event)).toEqual({ status: 200, text: "Already handled." });
		expect(stripeRequests("/subscriptions")).toHaveLength(1);
	});

	it("follows upgrades, failed renewals and cancellations", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());

		await stripeHas({ price: "price_plus" });
		await deliver(
			stripeEvent("customer.subscription.updated", { id: "sub_A", object: "subscription" }),
		);
		expect(await check("patron")).toMatchObject({ allowed: true, tiers: ["patron"] });

		// A renewal failed yesterday (basil invoices name the subscription under parent).
		const failed = stripeEvent("invoice.payment_failed", {
			id: "in_1",
			object: "invoice",
			parent: { type: "subscription_details", subscription_details: { subscription: "sub_A" } },
		});
		const yesterday = Date.now() - DAY;
		await stripeHas({
			status: "past_due",
			price: "price_plus",
			start: yesterday,
			end: yesterday + 30 * DAY,
		});
		await deliver(failed);
		expect(await check("patron")).toMatchObject({ allowed: true });
		const grace = (await host.inspect.storage.get("grants", "stripe:sub_A")) as {
			validUntil: string;
		};
		expect(Date.parse(grace.validUntil)).toBe(Math.floor(yesterday / 1000) * 1000 + 3 * DAY);

		// Still unpaid five days in: past the three-day grace period.
		const fiveDaysAgo = Date.now() - 5 * DAY;
		await stripeHas({ status: "past_due", price: "price_plus", start: fiveDaysAgo });
		await deliver(stripeEvent("invoice.payment_failed", { id: "in_2", subscription: "sub_A" }));
		expect(await check(null)).toMatchObject({ allowed: false, reason: "no-tier" });

		await stripeHas({ status: "canceled", price: "price_plus" });
		await deliver(
			stripeEvent("customer.subscription.deleted", { id: "sub_A", object: "subscription" }),
		);
		expect(await check(null)).toMatchObject({ allowed: false });
		const me = await asReader("access/me");
		expect(me.body.tiers).toEqual([]);
		expect((me.body.memberships as unknown[])[0]).toMatchObject({
			active: false,
			status: "canceled",
		});
	});

	it("keeps access to the end of a cancelled period", async () => {
		await stripeHas({ cancelAtPeriodEnd: true });
		await deliver(checkoutCompleted());
		expect(await check("supporter")).toMatchObject({ allowed: true });
		const me = await asReader("access/me");
		expect((me.body.memberships as unknown[])[0]).toMatchObject({ active: true, renews: false });
	});

	it("never lets an older state overwrite a newer one", async () => {
		const future = Date.now() + 60 * 60 * 1000;
		await host.fixtures.plugin.storage("grants", "stripe:sub_A", {
			provider: "stripe",
			kind: "subscription",
			sourceId: "sub_A",
			customer: "stripe:cus_A",
			refs: ["stripe:price_basic"],
			status: "ended",
			providerStatus: "canceled",
			validUntil: new Date(0).toISOString(),
			periodEnd: null,
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: future,
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
		});
		await stripeHas();
		const event = stripeEvent("customer.subscription.updated", { id: "sub_A" });
		expect((await deliver(event)).text).toBe("Applied.");
		expect(await host.inspect.storage.get("events", `stripe:${event.id}`)).toMatchObject({
			note: "A newer state was already recorded.",
		});
		expect(await host.inspect.storage.get("grants", "stripe:sub_A")).toMatchObject({
			status: "ended",
			sourceUpdatedAt: future,
		});
	});

	it("answers 500 when Stripe fails, and applies the retry", async () => {
		await host.http.respond(
			subscriptionUrl("sub_A"),
			json({ error: { type: "api_error", message: "Something went wrong" } }, 500),
		);
		const event = checkoutCompleted();
		expect((await deliver(event)).status).toBe(500);
		expect(await host.inspect.storage.get("events", `stripe:${event.id}`)).toMatchObject({
			state: "received",
			lastError: "Stripe: Something went wrong",
		});
		const overview = await asAdmin("overview");
		expect((overview.body.problems as string[]).at(-1)).toContain(
			"1 webhook event hasn't applied yet",
		);

		await stripeHas();
		expect(await deliver(event)).toEqual({ status: 200, text: "Applied." });
		expect(await host.inspect.storage.get("events", `stripe:${event.id}`)).toMatchObject({
			state: "applied",
			attempts: 2,
			lastError: null,
		});
		expect(await check("supporter")).toMatchObject({ allowed: true });
	});

	it("ignores events it doesn't use", async () => {
		const unused = stripeEvent("payment_intent.succeeded", {
			id: "pi_1",
			object: "payment_intent",
		});
		expect(await deliver(unused)).toEqual({ status: 200, text: "Ignored." });
		const setup = stripeEvent("checkout.session.completed", {
			id: "cs_2",
			mode: "setup",
			customer: "cus_B",
		});
		expect((await deliver(setup)).text).toBe("Ignored.");
		expect(await host.inspect.storage.get("events", `stripe:${unused.id}`)).toMatchObject({
			state: "ignored",
			note: "Not used: payment_intent.succeeded.",
		});
		expect(host.http.requests()).toEqual([]);
	});

	it("updates a known customer's email and ignores unknown customers", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());
		await deliver(stripeEvent("customer.updated", { id: "cus_A", email: "New@Example.com" }));
		expect(await host.inspect.storage.get("customers", "stripe:cus_A")).toMatchObject({
			email: "new@example.com",
			userId: reader.id,
		});
		const stranger = stripeEvent("customer.updated", { id: "cus_Z", email: "z@example.com" });
		expect((await deliver(stranger)).text).toBe("Ignored.");
		expect(await host.inspect.storage.get("customers", "stripe:cus_Z")).toBeNull();
	});

	it("matches an unlinked customer by proven email, but never another user's", async () => {
		// Paid without signing in (no user on the subscription).
		await stripeHas({ id: "sub_G", customer: "cus_G", userId: null });
		await deliver(stripeEvent("customer.subscription.created", { id: "sub_G" }));
		expect(await check("supporter")).toMatchObject({ allowed: true });
		expect(await check("supporter", { email: "someone@example.com" })).toMatchObject({
			allowed: false,
		});

		// A customer linked to another site user, with this reader's email.
		await stripeHas({ id: "sub_H", customer: "cus_H", price: "price_plus", userId: "other-user" });
		await deliver(stripeEvent("customer.subscription.created", { id: "sub_H" }));
		expect(await check("patron")).toMatchObject({ allowed: false });
		expect(
			await check("patron", { userId: "other-user", email: "other@example.com" }),
		).toMatchObject({
			allowed: true,
		});
	});
});

describe("readers", () => {
	const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_1";

	it("starts a checkout for a tier", async () => {
		await host.http.respond(
			`${STRIPE_API}/checkout/sessions`,
			json({ id: "cs_test_1", url: CHECKOUT_URL }),
		);
		const result = await asReader("checkout/create", { tier: "supporter" });
		expect(result.body).toEqual({ ok: true, url: CHECKOUT_URL });

		const [request] = stripeRequests("/checkout/sessions");
		expect(request?.method).toBe("POST");
		expect(request?.headers["stripe-version"]).toBe(STRIPE_VERSION);
		const params = form(request?.body ?? new Uint8Array());
		expect(Object.fromEntries(params)).toEqual({
			mode: "subscription",
			"line_items[0][price]": "price_basic",
			"line_items[0][quantity]": "1",
			success_url: "https://example.com/account?support=thanks",
			cancel_url: "https://example.com/support",
			client_reference_id: reader.id,
			customer_email: "reader@example.com",
			"metadata[userId]": reader.id,
			"metadata[tier]": "supporter",
			"subscription_data[metadata][userId]": reader.id,
			"subscription_data[metadata][tier]": "supporter",
		});
	});

	it("refuses unknown tiers, other tiers' prices and anonymous readers", async () => {
		expect((await asReader("checkout/create", { tier: "gold" })).body).toEqual({
			ok: false,
			error: "unknown-tier",
		});
		expect(
			(await asReader("checkout/create", { tier: "supporter", price: "price_plus" })).body,
		).toEqual({
			ok: false,
			error: "no-price",
		});
		expect((await asReader("checkout/create", { tier: "supporter" }, null)).status).toBe(401);
		expect(host.http.requests()).toEqual([]);
	});

	it("sends supporters to the billing portal instead of a second checkout", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());
		expect((await asReader("checkout/create", { tier: "patron" })).body).toEqual({
			ok: false,
			error: "already-subscribed",
		});

		await host.http.respond(
			`${STRIPE_API}/billing_portal/sessions`,
			json({ id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" }),
		);
		expect((await asReader("portal")).body).toEqual({
			ok: true,
			url: "https://billing.stripe.com/p/session/test_1",
		});
		const [request] = stripeRequests("/billing_portal/sessions");
		expect(Object.fromEntries(form(request?.body ?? new Uint8Array()))).toEqual({
			customer: "cus_A",
			return_url: "https://example.com/account",
		});
	});

	it("reuses a former supporter's Stripe customer for a new checkout", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());
		await stripeHas({ status: "canceled" });
		await deliver(stripeEvent("customer.subscription.deleted", { id: "sub_A" }));
		await host.http.respond(
			`${STRIPE_API}/checkout/sessions`,
			json({ id: "cs_2", url: CHECKOUT_URL }),
		);
		expect((await asReader("checkout/create", { tier: "patron" })).body).toMatchObject({
			ok: true,
		});
		const params = form(stripeRequests("/checkout/sessions")[0]?.body ?? new Uint8Array());
		expect(params.get("customer")).toBe("cus_A");
		expect(params.get("customer_email")).toBeNull();
		expect(params.get("line_items[0][price]")).toBe("price_plus");
	});

	it("has no portal for readers who never paid", async () => {
		expect((await asReader("portal")).body).toEqual({ ok: false, error: "no-customer" });
		expect((await asReader("access/me")).body).toEqual({
			signedIn: true,
			tiers: [],
			products: [],
			memberships: [],
			canManage: false,
			managedElsewhere: false,
		});
	});

	it("keeps hub-only and admin routes away from readers", async () => {
		expect((await asReader("access/check", { userId: reader.id, tier: null })).status).toBe(403);
		expect((await asReader("account/purge", { userId: reader.id })).status).toBe(403);
		expect((await asReader("tiers/save", { slug: "free", name: "Free", rank: 1 })).status).toBe(
			403,
		);
	});
});

/** A recurring Stripe price, as `GET /v1/prices/:id` answers. */
function recurringPrice(id: string, amount: number, interval: string) {
	return {
		id,
		object: "price",
		active: true,
		type: "recurring",
		currency: "usd",
		unit_amount: amount,
		recurring: { interval, interval_count: 1, usage_type: "licensed" },
	};
}

describe("tiers", () => {
	it("saves, lists and deletes tiers", async () => {
		await host.http.respond(
			priceUrl("price_1GoldMonth"),
			json(recurringPrice("price_1GoldMonth", 900, "month")),
		);
		await host.http.respond(
			priceUrl("price_1GoldYear"),
			json(recurringPrice("price_1GoldYear", 9000, "year")),
		);
		const saved = await asAdmin("tiers/save", {
			slug: "gold",
			name: "Gold",
			rank: 3,
			description: "Everything, early.",
			stripePrices: ["price_1GoldMonth", "price_1GoldYear"],
		});
		expect(saved.body).toMatchObject({
			ok: true,
			tier: {
				slug: "gold",
				rank: 3,
				prices: {
					price_1GoldMonth: { amount: 900, currency: "usd", interval: "month", intervalCount: 1 },
					price_1GoldYear: { amount: 9000, currency: "usd", interval: "year", intervalCount: 1 },
				},
			},
		});
		expect(
			(
				await asAdmin("tiers/save", {
					slug: "other",
					name: "Other",
					rank: 1,
					stripePrices: ["price_basic"],
				})
			).body,
		).toEqual({ ok: false, error: "price-in-use", detail: "supporter" });

		const listed = (await asAdmin("tiers/list")).body.tiers as Array<{ slug: string }>;
		expect(listed.map((tier) => tier.slug)).toEqual(["gold", "patron", "supporter"]);

		expect((await asAdmin("tiers/delete", { slug: "gold" })).body).toEqual({
			ok: true,
			deleted: 1,
		});
		expect(((await asAdmin("tiers/list")).body.tiers as unknown[]).length).toBe(2);
	});

	it("applies a changed price mapping to existing supporters at once", async () => {
		await stripeHas({ price: "price_new" });
		await deliver(checkoutCompleted());
		expect(await check(null)).toMatchObject({ allowed: false });
		await host.http.respond(
			priceUrl("price_basic"),
			json(recurringPrice("price_basic", 500, "month")),
		);
		await host.http.respond(priceUrl("price_new"), json(recurringPrice("price_new", 500, "month")));
		await asAdmin("tiers/save", {
			slug: "supporter",
			name: "Supporter",
			rank: 1,
			stripePrices: ["price_basic", "price_new"],
		});
		expect(await check("supporter")).toMatchObject({ allowed: true });
	});
});

describe("account deletion", () => {
	it("cancels live subscriptions, then deletes the reader's records", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());
		await host.http.respond(
			`${STRIPE_API}/subscriptions/sub_A`,
			json({ id: "sub_A", status: "canceled" }),
		);
		const purged = await asAdmin("account/purge", { userId: reader.id, email: reader.email });
		expect(purged.body).toEqual({
			ok: true,
			cancelled: 1,
			deleted: {
				customers: 1,
				grants: 1,
				linked_emails: 0,
				orders: 0,
				preferences: 0,
				feed_tokens: 0,
			},
			anonymised: { orders: 0 },
		});
		expect(stripeRequests("/subscriptions/sub_A").at(-1)?.method).toBe("DELETE");
		expect(await host.inspect.storage.list("customers")).toEqual([]);
		expect(await host.inspect.storage.list("grants")).toEqual([]);
		expect(await check(null)).toMatchObject({ allowed: false });
	});

	it("deletes nothing when Stripe won't cancel", async () => {
		await stripeHas();
		await deliver(checkoutCompleted());
		await host.http.respond(
			`${STRIPE_API}/subscriptions/sub_A`,
			json({ error: { type: "api_error", message: "Try again" } }, 500),
		);
		expect((await asAdmin("account/purge", { userId: reader.id })).body).toEqual({
			ok: false,
			error: "stripe-error",
			cancelled: 0,
		});
		expect(await host.inspect.storage.list("grants")).toHaveLength(1);
	});
});

describe("sweep", () => {
	it("ends lapsed grants and prunes old events", async () => {
		await host.fixtures.plugin.storage("grants", "stripe:sub_old", {
			provider: "stripe",
			kind: "subscription",
			sourceId: "sub_old",
			customer: "stripe:cus_old",
			refs: ["stripe:price_basic"],
			status: "active",
			providerStatus: "active",
			validUntil: new Date(Date.now() - DAY).toISOString(),
			periodEnd: null,
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: 1,
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
		});
		await host.fixtures.plugin.storage("events", "stripe:evt_old", {
			provider: "stripe",
			eventId: "evt_old",
			type: "invoice.paid",
			state: "applied",
			receivedAt: new Date(Date.now() - 100 * DAY).toISOString(),
			appliedAt: null,
			attempts: 1,
			object: null,
			note: null,
			lastError: null,
		});
		await host.transport.invokeHook("cron", {
			name: "sweep",
			scheduledAt: new Date().toISOString(),
		});
		expect(await host.inspect.storage.get("grants", "stripe:sub_old")).toMatchObject({
			status: "ended",
		});
		expect(await host.inspect.storage.get("events", "stripe:evt_old")).toBeNull();
	});
});
