import { hmacMd5, hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { beforeEach, describe, expect, it } from "vitest";
import { feedTokenHash } from "../src/feeds.js";
import { linkedEmailKey } from "../src/links.js";
import { pastedFingerprint, sealPair } from "../src/patreon-auth.js";
import {
	blankConnection,
	CONNECTION_KEY,
	forgetHold,
	type PatreonConnection,
} from "../src/patreon-record.js";
import { memberUrl, PATREON_TOKEN_URL } from "../src/providers/patreon.js";
import {
	chargeUrl,
	checkoutSessionUrl,
	invoicePaymentsUrl,
	STRIPE_API,
	subscriptionUrl,
} from "../src/providers/stripe.js";
import { forgetCommentRule } from "../src/settings.js";
import { SITEVERIFY_URL } from "../src/turnstile.js";
import {
	type Answer,
	countingContext,
	DAY,
	type Doc,
	hook,
	LIMIT,
	type Options,
	responses,
	run,
	USER,
	WEBHOOK_SECRET,
	worst,
} from "./counting.js";
import { kofiBody, kofiPayment } from "./kofi-samples.js";
import {
	CAMPAIGN_ID,
	MEMBER_A,
	memberDocument,
	patreonError,
	RENEWAL,
	RENEWAL_SETTINGS,
	renewedPair,
	tokenAnswer,
	webhookPayload,
} from "./patreon-samples.js";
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

describe("bridge calls of the comment hook and the feed routes", () => {
	const counts: Record<string, number> = {};
	const STAFF = { id: "editor-1", email: "editor@example.com", role: 40 };
	const OTHER = { id: "user-2", email: "nobody@example.com", role: 10 };
	const users = [USER, STAFF, OTHER];
	const comment = (collection: string, authorUserId: string | null) => ({
		comment: {
			collection,
			contentId: "entry-1",
			parentId: null,
			authorName: "Reader",
			authorEmail: "reader@example.com",
			authorUserId,
			body: "Hello",
			ipHash: null,
			userAgent: null,
		},
		metadata: {},
	});
	/** A supporter world with the rule on for `chapters` and a linked email to look up. */
	const world = (options: Options = {}) => {
		const w = seeded({
			...options,
			users,
			settings: { supporterCommentCollections: "chapters", ...options.settings },
		});
		w.seed("linked_emails", "k1", {
			email: "other@example.org",
			status: "confirmed",
			userId: USER.id,
			requestedBy: USER.id,
		});
		return w;
	};

	beforeEach(() => forgetCommentRule());

	it("comment:beforeCreate makes no bridge calls on an unlisted collection once cached", async () => {
		const w = world();
		const cold = await hook(w, "comment:beforeCreate", comment("posts", USER.id));
		expect(cold.result).toBeUndefined();
		expect(cold.calls).toBe(1);
		const warm = await hook(w, "comment:beforeCreate", comment("posts", null));
		expect(warm).toEqual({ result: undefined, calls: 0 });
		counts["comment:beforeCreate, unlisted (cached)"] = warm.calls;
		counts["comment:beforeCreate, unlisted (cold)"] = cold.calls;

		// Any route that reads the settings fills the cache too.
		forgetCommentRule();
		await run(w, "checkout/options", {});
		expect((await hook(w, "comment:beforeCreate", comment("posts", USER.id))).calls).toBe(0);
	});

	it("comment:beforeCreate on a listed collection", async () => {
		for (const [label, userId, expected] of [
			["anonymous", null, false],
			["staff", STAFF.id, undefined],
			["supporter", USER.id, undefined],
			["not a supporter", OTHER.id, false],
		] as const) {
			counts[`comment:beforeCreate, ${label}`] = await worst(async (options) => {
				forgetCommentRule();
				const out = await hook(world(options), "comment:beforeCreate", comment("chapters", userId));
				expect(out.result, label).toBe(expected);
				return out;
			});
		}
	});

	it("comments/rule: no calls once cached, at most two when cold with a tier", async () => {
		const w = world({ settings: { supporterCommentTier: "supporter" } });
		const cold = await run(w, "comments/rule", { collection: "chapters" });
		expect(cold.result).toMatchObject({
			supportersOnly: true,
			tier: { slug: "supporter", rank: 1 },
			minRank: 1,
		});
		expect(cold.calls).toBe(2);
		const warm = await run(w, "comments/rule", { collection: "posts" });
		expect(warm).toMatchObject({ result: { supportersOnly: false }, calls: 0 });
		counts["comments/rule, tier (cold)"] = cold.calls;
		counts["comments/rule, unlisted (cached)"] = warm.calls;
		counts["comments/rule, tier (cached)"] = (
			await run(w, "comments/rule", { collection: "chapters" })
		).calls;
		expect(counts["comments/rule, tier (cached)"]).toBe(1);
	});

	it("feeds/token, feeds/revoke and feeds/verify", async () => {
		counts["feeds/token (first)"] = await worst(async (options) => {
			const out = await run(world(options), "feeds/token", {}, { user: USER });
			expect(out.result).toMatchObject({ ok: true, token: expect.any(String) });
			return out;
		});
		counts["feeds/token (again)"] = await worst(async (options) => {
			const w = world(options);
			await run(w, "feeds/token", {}, { user: USER });
			return run(w, "feeds/token", {}, { user: USER });
		});
		counts["feeds/token rotate"] = await worst(async (options) =>
			run(world(options), "feeds/token", { rotate: true }, { user: USER }),
		);
		counts["feeds/revoke"] = await worst(async (options) =>
			run(world(options), "feeds/revoke", {}, { user: USER }),
		);
		for (const [label, input] of [
			["any tier", {}],
			["a tier", { tier: "supporter" }],
			["a product", { product: "artbook" }],
		] as const) {
			counts[`feeds/verify, ${label}`] = await worst(async (options) => {
				const w = world(options);
				const token = "a".repeat(52);
				w.seed("feed_tokens", USER.id, {
					userId: USER.id,
					token,
					tokenHash: await feedTokenHash(token),
					createdAt: "x",
				});
				w.seed(
					"grants",
					"stripe:pi_1",
					grantDoc({ kind: "product", sourceId: "pi_1", refs: ["stripe:price_book"] }),
				);
				const out = await run(w, "feeds/verify", { token, ...input });
				expect(out.result, label).toMatchObject({
					ok: true,
					userId: USER.id,
					tiers: ["supporter"],
					products: ["artbook"],
					readableTiers: ["supporter"],
				});
				return out;
			});
		}
		counts["feeds/verify, unknown token"] = await worst(async (options) =>
			run(world(options), "feeds/verify", { token: "b".repeat(52) }),
		);
		counts["feeds/verify, malformed"] = await worst(async (options) =>
			run(world(options), "feeds/verify", { token: "not a token" }),
		);
		expect(counts["feeds/verify, malformed"]).toBe(0);
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts).length).toBeGreaterThanOrEqual(17);
		for (const [name, calls] of Object.entries(counts)) expect(calls, name).toBeLessThan(LIMIT);
	});
});

describe("bridge calls of Patreon deliveries and routes with token renewal", () => {
	const counts: Record<string, number> = {};
	const PATREON_SECRET = "pw_budgetSecret1";
	const common = { patreonWebhookSecret: PATREON_SECRET, patreonCampaignId: CAMPAIGN_ID };
	const renewal = { ...RENEWAL_SETTINGS, ...common };
	const asPasted = { patreonAccessToken: RENEWAL.accessToken, ...common };
	const MEMBER = memberUrl(MEMBER_A);
	const unauthorized: Answer = {
		status: 401,
		body: patreonError(401, "The access token is invalid."),
	};

	/** The record an earlier renewal left: pair 1, renewed a day ago, 20 days left. */
	async function renewedRecord(changes: Partial<PatreonConnection> = {}) {
		const stamp = new Date(Date.now() - DAY).toISOString();
		return {
			...blankConnection(stamp),
			sealed: await sealPair(RENEWAL, renewedPair(1)),
			pasted: await pastedFingerprint(RENEWAL),
			expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
			revision: 3,
			refreshedAt: stamp,
			attemptedAt: stamp,
			...changes,
		} as unknown as Doc;
	}

	async function delivery() {
		const body = JSON.stringify(webhookPayload());
		return {
			input: utf8(body),
			headers: {
				"x-patreon-signature": toHex(hmacMd5(utf8(PATREON_SECRET), utf8(body))),
				"x-patreon-event": "members:update",
			},
		};
	}

	async function deliver(
		name: string,
		settings: Record<string, unknown>,
		answers: Array<[string, Answer | Answer[]]>,
		record: Doc | null,
		status: number,
		methods: string[],
	) {
		const { input, headers } = await delivery();
		counts[name] = await worst(async (options) => {
			const world = seeded({ ...options, settings, responses: new Map(answers) });
			if (record) world.seed("connections", CONNECTION_KEY, record);
			const out = await run(world, "webhooks/patreon", input, { headers });
			if (!options.contended) {
				expect(out.result, name).toMatchObject({ status });
				expect(
					world.seen.requests.map((request) => request.method),
					name,
				).toEqual(methods);
			}
			return out;
		});
	}

	beforeEach(() => forgetHold());

	it("webhooks/patreon: the token as pasted, an import, a 401 and a refused renewal", async () => {
		const member: [string, Answer] = [MEMBER, { body: memberDocument() }];
		const token: [string, Answer] = [PATREON_TOKEN_URL, { body: tokenAnswer(2) }];
		await deliver("webhooks/patreon (token as pasted)", asPasted, [member], null, 200, ["GET"]);
		await deliver("webhooks/patreon (import and renewal)", renewal, [member, token], null, 200, [
			"POST",
			"GET",
		]);
		await deliver(
			"webhooks/patreon (401, renewal, retry)",
			renewal,
			[[MEMBER, [unauthorized, { body: memberDocument() }]], token],
			await renewedRecord(),
			200,
			["GET", "POST", "GET"],
		);
		await deliver(
			"webhooks/patreon (import, renewal, then 401)",
			renewal,
			[[MEMBER, [unauthorized]], token],
			null,
			500,
			["POST", "GET"],
		);
		await deliver(
			"webhooks/patreon (401, renewal refused)",
			renewal,
			[
				[MEMBER, [unauthorized]],
				[PATREON_TOKEN_URL, { status: 400, body: { error: "invalid_grant" } }],
			],
			await renewedRecord(),
			500,
			["GET", "POST"],
		);
		await deliver(
			"webhooks/patreon (lost lease recovered, then 401)",
			renewal,
			[[MEMBER, [unauthorized, { body: memberDocument() }]], token],
			await renewedRecord({
				state: "refreshing",
				leaseId: "gone",
				leaseUntil: new Date(Date.now() - 1000).toISOString(),
			}),
			500,
			["POST", "GET"],
		);
	});

	it("the overview, Renew now and an access check during a hold", async () => {
		const token: Array<[string, Answer]> = [[PATREON_TOKEN_URL, { body: tokenAnswer(2) }]];
		counts["overview (import and renewal)"] = await worst(async (options) =>
			run(seeded({ ...options, settings: renewal, responses: new Map(token) }), "overview", {}),
		);
		counts["patreon/renew"] = await worst(async (options) => {
			const world = seeded({ ...options, settings: renewal, responses: new Map(token) });
			world.seed("connections", CONNECTION_KEY, await renewedRecord());
			return run(world, "patreon/renew", {});
		});
		counts["patreon/renew (import first)"] = await worst(async (options) =>
			run(
				seeded({ ...options, settings: renewal, responses: new Map(token) }),
				"patreon/renew",
				{},
			),
		);
		counts["access/check (a held Patreon grant, cold)"] = await worst(async (options) => {
			forgetHold();
			const world = seeded({ ...options, settings: asPasted });
			world.seed("grants", "patreon:held", {
				...grantDoc({ provider: "patreon", sourceId: "held", refs: ["kofi:gold"] }),
				validUntil: new Date(Date.now() - DAY).toISOString(),
				createdAt: new Date(Date.now() - 60 * DAY).toISOString(),
			});
			world.seed(
				"connections",
				CONNECTION_KEY,
				await renewedRecord({
					brokenAt: new Date(Date.now() - 3 * DAY).toISOString(),
					breakCause: "refused",
					holdUntil: new Date(Date.now() + 11 * DAY).toISOString(),
				}),
			);
			const out = await run(world, "access/check", {
				userId: USER.id,
				email: USER.email,
				tier: "supporter",
			});
			if (!options.contended) expect(out.result).toMatchObject({ allowed: true });
			return out;
		});
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts).length).toBe(10);
		for (const [name, calls] of Object.entries(counts)) expect(calls, name).toBeLessThan(LIMIT);
	});
});
