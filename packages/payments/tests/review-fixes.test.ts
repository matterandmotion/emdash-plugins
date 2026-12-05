/**
 * Regression tests for the P2-12a review's payments findings (R-2, R-3, R-5,
 * R-6, R-12 to R-15), fact P87 (supporters/list and grants by user ID) and
 * queued fix 4 (provider problems), against the counting context, so every
 * route's bridge calls are counted too. Each started as the reviewer's proof
 * of the fault and now asserts the fixed behaviour.
 */
import { hmacMd5, hmacSha256, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { linkedEmailKey } from "../src/links.js";
import { campaignMembersUrl, memberUrl } from "../src/providers/patreon.js";
import {
	chargeUrl,
	checkoutSessionUrl,
	invoicePaymentsUrl,
	STRIPE_API,
	subscriptionUrl,
} from "../src/providers/stripe.js";
import { USER_LOOKUPS } from "../src/supporters.js";
import {
	purgeTombstoneKey,
	rememberRevocations,
	revocationTombstoneKey,
} from "../src/tombstones.js";
import {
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
import { CAMPAIGN_ID, MEMBER_A, memberDocument, membersPage } from "./patreon-samples.js";
import { charge, invoicePayments, paymentSession } from "./stripe-samples.js";

const PATREON_SECRET = "pw_reviewSecret1";
const MEMBER_B = "00000000-0000-4000-8000-000000000002";
const PATREON_SETTINGS = {
	patreonAccessToken: "creatorToken_review123",
	patreonWebhookSecret: PATREON_SECRET,
	patreonCampaignId: CAMPAIGN_ID,
};

async function signed(payload: unknown) {
	const body = JSON.stringify(payload);
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = toHex(await hmacSha256(utf8(WEBHOOK_SECRET), utf8(`${timestamp}.${body}`)));
	return { input: utf8(body), headers: { "stripe-signature": `t=${timestamp},v1=${signature}` } };
}

function stripeEvent(type: string, object: unknown, id: string) {
	return { id, object: "event", type, data: { object } };
}

function patreonDelivery(event: string, payload: unknown) {
	const body = JSON.stringify(payload);
	return {
		input: utf8(body),
		headers: {
			"x-patreon-signature": toHex(hmacMd5(utf8(PATREON_SECRET), utf8(body))),
			"x-patreon-event": event,
		},
	};
}

/** A subscription as `GET /v1/subscriptions/:id?expand[0]=customer` answers. */
function subscription(
	id: string,
	options: { status?: string; customer?: string; email?: string; userId?: string | null } = {},
) {
	const now = Math.floor(Date.now() / 1000);
	return {
		id,
		object: "subscription",
		status: options.status ?? "active",
		customer: {
			id: options.customer ?? "cus_A",
			object: "customer",
			email: options.email ?? USER.email,
		},
		metadata: options.userId === null ? {} : { userId: options.userId ?? USER.id },
		cancel_at_period_end: false,
		cancel_at: null,
		items: {
			data: [
				{
					price: { id: "price_basic" },
					current_period_start: now - DAY / 1000,
					current_period_end: now + (20 * DAY) / 1000,
				},
			],
		},
	};
}

function grant(overrides: Doc = {}): Doc {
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

function customer(providerId: string, overrides: Doc = {}): Doc {
	return {
		provider: "stripe",
		providerId,
		email: USER.email,
		userId: USER.id,
		createdAt: "x",
		updatedAt: "x",
		...overrides,
	};
}

function order(paymentId: string, overrides: Doc = {}): Doc {
	return {
		provider: "stripe",
		paymentId,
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
		message: "a private note",
		paidAt: new Date(Date.now() - DAY).toISOString(),
		createdAt: "x",
		updatedAt: "x",
		...overrides,
	};
}

function world(options: Options = {}) {
	const w = countingContext(options);
	w.seed("tiers", "supporter", {
		slug: "supporter",
		name: "Supporter",
		rank: 1,
		description: null,
		refs: ["stripe:price_basic", "kofi:gold", `patreon:54321`],
		updatedAt: "x",
	});
	w.seed("products", "artbook", {
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["stripe:price_book", "kofi:shop:item0"],
		updatedAt: "x",
	});
	return w;
}

type World = ReturnType<typeof world>;

/**
 * A reader with 60 Stripe customers, 120 grants (one a live subscription,
 * three revoked), 150 orders, 10 orders paid with their address by a customer
 * that's gone, and 5 by another account's customer.
 */
function bigReader(options: Options) {
	const w = world({
		...options,
		responses: responses([
			[`${STRIPE_API}/subscriptions/sub_live`, subscription("sub_live", { status: "canceled" })],
		]),
	});
	for (let c = 0; c < 60; c++) w.seed("customers", `stripe:cus_${c}`, customer(`cus_${c}`));
	for (let g = 0; g < 120; g++) {
		const live = g === 0;
		w.seed(
			"grants",
			`stripe:${live ? "sub_live" : `pi_g${g}`}`,
			grant({
				kind: live ? "subscription" : "product",
				sourceId: live ? "sub_live" : `pi_g${g}`,
				customer: `stripe:cus_${g % 60}`,
				providerStatus: live ? "active" : "paid",
				...(g % 40 === 1 ? { revokedReason: "refunded", revokedAt: "2026-01-01T00:00:00Z" } : {}),
			}),
		);
	}
	for (let o = 0; o < 150; o++) {
		w.seed("orders", `stripe:pi_${o}`, order(`pi_${o}`, { customer: `stripe:cus_${o % 60}` }));
	}
	// Paid with the reader's address by a customer that's already gone.
	for (let o = 0; o < 10; o++) {
		w.seed("orders", `stripe:pi_gone${o}`, order(`pi_gone${o}`, { customer: "stripe:cus_gone" }));
	}
	// Paid with the reader's address by another account's customer: not theirs.
	w.seed("customers", "stripe:cus_other", customer("cus_other", { userId: "user-2" }));
	for (let o = 0; o < 5; o++) {
		w.seed(
			"orders",
			`stripe:pi_other${o}`,
			order(`pi_other${o}`, { customer: "stripe:cus_other" }),
		);
	}

	return w;
}

/** Purges until done (readers calls again on `incomplete`); every call stays under 30. */
async function purgeAll(w: World, reader = { userId: USER.id, email: USER.email }) {
	const totals: Record<string, number> = {};
	const answers: Array<Record<string, unknown>> = [];
	let most = 0;
	for (let attempt = 0; attempt < 20; attempt++) {
		const { result, calls } = await run(w, "account/purge", reader);
		most = Math.max(most, calls);
		const answer = result as Record<string, unknown>;
		answers.push(answer);
		for (const [key, n] of Object.entries((answer.deleted as Record<string, number>) ?? {})) {
			totals[key] = (totals[key] ?? 0) + n;
		}
		if (answer.ok === true || answer.error !== "incomplete") break;
	}
	return { totals, answers, most, last: answers.at(-1) };
}

// ---------------------------------------------------------------------------

describe("R-2: Stripe events after account deletion write nothing back", () => {
	it("the purge's own cancellation, a later renewal and a later payment are ignored", async () => {
		const cancelled = subscription("sub_A", { status: "canceled" });
		const session = paymentSession({
			id: "cs_late",
			kind: "tip",
			customer: "cus_A",
			userId: USER.id,
			paymentIntent: "pi_late",
			prices: [],
		});
		const w = world({
			responses: responses([
				[`${STRIPE_API}/subscriptions/sub_A`, cancelled],
				[subscriptionUrl("sub_A"), cancelled],
				[subscriptionUrl("sub_B"), subscription("sub_B")],
				[checkoutSessionUrl("cs_late"), session],
				[
					invoicePaymentsUrl("pi_renewal"),
					invoicePayments("pi_renewal", { id: "in_1", subscription: "sub_A" }),
				],
			]),
		});
		w.seed("customers", "stripe:cus_A", customer("cus_A"));
		w.seed("grants", "stripe:sub_A", grant());
		const purge = await run(w, "account/purge", { userId: USER.id, email: USER.email });
		expect(purge.result).toMatchObject({ ok: true, cancelled: 1 });
		const tombstone = w.doc("tombstones", await purgeTombstoneKey("stripe:cus_A"));
		expect(tombstone).toMatchObject({ kind: "purged", reason: null });
		expect(Number(tombstone?.expiresAt) - Date.now()).toBeGreaterThan(360 * DAY);
		expect(JSON.stringify(tombstone)).not.toMatch(/cus_A|reader@|user-1/);

		// Stripe's customer.subscription.deleted for the purge's own cancellation.
		const deleted = await signed(
			stripeEvent("customer.subscription.deleted", { id: "sub_A" }, "evt_afterPurge1"),
		);
		await run(w, "webhooks/stripe", deleted.input, { headers: deleted.headers });
		expect(w.doc("customers", "stripe:cus_A")).toBeUndefined();
		expect(w.doc("grants", "stripe:sub_A")).toBeUndefined();
		expect(w.doc("events", "stripe:evt_afterPurge1")).toMatchObject({ state: "ignored" });

		// A live subscription of the same customer (one the purge couldn't know).
		const renewal = await signed(
			stripeEvent("customer.subscription.created", { id: "sub_B" }, "evt_afterPurge2"),
		);
		await run(w, "webhooks/stripe", renewal.input, { headers: renewal.headers });
		expect(w.doc("customers", "stripe:cus_A")).toBeUndefined();
		expect(w.doc("grants", "stripe:sub_B")).toBeUndefined();
		expect(String(w.doc("events", "stripe:evt_afterPurge2")?.note)).toContain(
			"Cancel the subscription in Stripe",
		);

		// A late one-off payment: the order keeps the amount, not the person.
		const paid = await signed(
			stripeEvent("checkout.session.completed", { id: "cs_late", mode: "payment" }, "evt_late"),
		);
		await run(w, "webhooks/stripe", paid.input, { headers: paid.headers });
		expect(w.doc("orders", "stripe:pi_late")).toMatchObject({
			amount: 1500,
			customer: null,
			userId: null,
			email: null,
			message: null,
		});
		expect(w.doc("customers", "stripe:cus_A")).toBeUndefined();

		// A refunded renewal: no revoked placeholder naming the customer.
		const refund = await signed(
			stripeEvent(
				"charge.refunded",
				charge({ id: "ch_r", paymentIntent: "pi_renewal", refunded: true }),
				"evt_renewalRefund",
			),
		);
		await run(w, "webhooks/stripe", refund.input, { headers: refund.headers });
		expect(w.doc("grants", "stripe:sub_A")).toBeUndefined();
		expect(w.doc("events", "stripe:evt_renewalRefund")).toMatchObject({ state: "ignored" });
	});

	it("an ended subscription the ledger never had leaves no customer or grant", async () => {
		const w = world({
			responses: responses([
				[
					subscriptionUrl("sub_X"),
					subscription("sub_X", { status: "canceled", customer: "cus_X" }),
				],
			]),
		});
		const event = await signed(
			stripeEvent("customer.subscription.deleted", { id: "sub_X" }, "evt_ended"),
		);
		await run(w, "webhooks/stripe", event.input, { headers: event.headers });
		expect(w.doc("customers", "stripe:cus_X")).toBeUndefined();
		expect(w.doc("grants", "stripe:sub_X")).toBeUndefined();
		expect(w.doc("events", "stripe:evt_ended")).toMatchObject({ state: "ignored" });
	});
});

// ---------------------------------------------------------------------------

describe("R-3: account/purge pages through everything and says when it isn't done", () => {
	it("150 orders, 60 customers and 120 grants: every call under 30, nothing left", async () => {
		const w = bigReader({});
		const { totals, most, last } = await purgeAll(w);
		expect(most).toBeLessThan(LIMIT);
		expect(last).toMatchObject({ ok: true, cancelled: 1 });
		expect(totals).toEqual({
			customers: 60,
			grants: 120,
			linked_emails: 0,
			orders: 160,
			preferences: 0,
			feed_tokens: 0,
		});
		for (let o = 0; o < 150; o++) expect(w.doc("orders", `stripe:pi_${o}`)).toBeUndefined();
		for (let o = 0; o < 10; o++) expect(w.doc("orders", `stripe:pi_gone${o}`)).toBeUndefined();
		for (let o = 0; o < 5; o++) expect(w.doc("orders", `stripe:pi_other${o}`)).toBeDefined();
		for (let c = 0; c < 60; c++) expect(w.doc("customers", `stripe:cus_${c}`)).toBeUndefined();
		expect(w.doc("customers", "stripe:cus_other")).toBeDefined();
		// The revoked grants are remembered (three of them), without personal data.
		const revoked = w.doc("tombstones", await revocationTombstoneKey("stripe:pi_g1"));
		expect(revoked).toMatchObject({ kind: "revoked", reason: "refunded" });

		const again = await run(w, "account/purge", { userId: USER.id, email: USER.email });
		expect(again.result).toMatchObject({
			ok: true,
			deleted: { customers: 0, grants: 0, orders: 0 },
		});
	});

	it("answers incomplete while a call can't finish, and the next calls carry on", async () => {
		const w = world();
		w.seed("customers", "stripe:cus_A", customer("cus_A"));
		for (let o = 0; o < 1500; o++) w.seed("orders", `stripe:pi_${o}`, order(`pi_${o}`));
		for (let g = 0; g < 400; g++) {
			w.seed("grants", `stripe:pi_g${g}`, grant({ kind: "product", sourceId: `pi_g${g}` }));
		}
		const { totals, answers, most, last } = await purgeAll(w);
		expect(most).toBeLessThan(LIMIT);
		expect(answers.length).toBeGreaterThan(1);
		expect(answers[0]).toMatchObject({ ok: false, error: "incomplete" });
		expect(last).toMatchObject({ ok: true });
		// Readers adds up the partial counts.
		expect(totals).toMatchObject({ customers: 1, grants: 400, orders: 1500 });
		expect(w.doc("customers", "stripe:cus_A")).toBeUndefined();
	});

	it("works through 450 customers and 130 open link requests a few hundred at a time", async () => {
		const w = world();
		for (let c = 0; c < 450; c++) {
			w.seed("customers", `kofi:c${c}`, customer(`c${c}`, { provider: "kofi" }));
			w.seed(
				"grants",
				`kofi:g${c}`,
				grant({ provider: "kofi", kind: "product", sourceId: `g${c}`, customer: `kofi:c${c}` }),
			);
			w.seed("orders", `kofi:o${c}`, order(`o${c}`, { provider: "kofi", customer: `kofi:c${c}` }));
		}
		for (let i = 0; i < 130; i++) {
			w.seed("linked_emails", `request${i}`, {
				email: `asked${i}@example.org`,
				status: "pending",
				userId: null,
				requestedBy: USER.id,
				requestedAt: "x",
				confirmedAt: null,
				expiresAt: new Date(Date.now() + DAY).toISOString(),
			});
		}
		const { totals, most, last, answers } = await purgeAll(w);
		expect(most).toBeLessThan(LIMIT);
		expect(last).toMatchObject({ ok: true });
		expect(answers.length).toBeGreaterThan(2);
		expect(totals).toMatchObject({
			customers: 450,
			grants: 450,
			orders: 450,
			linked_emails: 130,
		});
	});

	it("deletes only the cancelled grants when a later cancellation fails", async () => {
		const w = world({
			responses: responses([
				[`${STRIPE_API}/subscriptions/sub_1`, subscription("sub_1", { status: "canceled" })],
				[`${STRIPE_API}/subscriptions/sub_2`, { error: { message: "Try again" } }, 500],
			]),
		});
		w.seed("customers", "stripe:cus_A", customer("cus_A"));
		w.seed("grants", "stripe:sub_1", grant({ sourceId: "sub_1" }));
		w.seed("grants", "stripe:sub_2", grant({ sourceId: "sub_2" }));
		const { result } = await run(w, "account/purge", { userId: USER.id, email: USER.email });
		expect(result).toEqual({ ok: false, error: "stripe-error", cancelled: 1 });
		expect(w.doc("grants", "stripe:sub_1")).toBeUndefined();
		expect(w.doc("grants", "stripe:sub_2")).toBeDefined();
		expect(w.doc("customers", "stripe:cus_A")).toBeDefined();
	});
});

// ---------------------------------------------------------------------------

describe("R-5: a customer found through a linked email isn't reused", () => {
	it("the reader's tip gets its own customer, so unlinking gives the address back", async () => {
		const other = "paid-as-guest@example.org";
		const session = paymentSession({
			id: "cs_tip",
			kind: "tip",
			userId: USER.id,
			customer: "cus_NEW",
			email: USER.email,
			prices: [],
			paymentIntent: "pi_tip",
		});
		const w = world({
			responses: responses([
				[`${STRIPE_API}/checkout/sessions`, { id: "cs_tip", url: "https://checkout.stripe.com/x" }],
				[checkoutSessionUrl("cs_tip"), session],
			]),
		});
		w.seed("customers", "stripe:cus_G", customer("cus_G", { email: other, userId: null }));
		w.seed("grants", "stripe:sub_G", grant({ sourceId: "sub_G", customer: "stripe:cus_G" }));
		w.seed("linked_emails", await linkedEmailKey(other), {
			email: other,
			status: "confirmed",
			userId: USER.id,
			requestedBy: USER.id,
			requestedAt: "x",
			confirmedAt: "x",
			expiresAt: null,
		});
		const bodies: string[] = [];
		const http = (w.ctx as unknown as { http: { fetch: (u: string, i?: RequestInit) => unknown } })
			.http;
		const original = http.fetch;
		http.fetch = async (url: string, init?: RequestInit) => {
			if (init?.body) bodies.push(decodeURIComponent(String(init.body)));
			return original(url, init);
		};

		// The account page: the membership counts, but the portal isn't for it.
		const me = await run(w, "access/me", {}, { user: USER });
		expect(me.result).toMatchObject({
			tiers: [{ slug: "supporter" }],
			canManage: false,
			managedElsewhere: true,
		});
		expect((await run(w, "portal", {}, { user: USER })).result).toEqual({
			ok: false,
			error: "no-customer",
		});

		const tip = await run(w, "checkout/tip", { amount: 500 }, { user: USER });
		expect(tip.result).toMatchObject({ ok: true });
		expect(bodies[0]).not.toContain("customer=cus_G");
		expect(bodies[0]).toContain(`customer_email=${USER.email}`);
		const event = await signed(
			stripeEvent("checkout.session.completed", { id: "cs_tip", mode: "payment" }, "evt_tip"),
		);
		await run(w, "webhooks/stripe", event.input, { headers: event.headers });
		expect(w.doc("customers", "stripe:cus_G")).toMatchObject({ userId: null });
		expect(w.doc("customers", "stripe:cus_NEW")).toMatchObject({ userId: USER.id });

		await run(w, "emails/unlink", { email: other }, { user: USER });
		const reader = await run(w, "access/check", {
			userId: USER.id,
			email: USER.email,
			tier: "supporter",
		});
		expect(reader.result).toMatchObject({ allowed: false });
		const owner = await run(w, "access/check", {
			userId: "user-owner",
			email: other,
			tier: "supporter",
		});
		expect(owner.result).toMatchObject({ allowed: true });
	});

	it("reuses a customer with the account email that nobody is linked to", async () => {
		const w = world({
			responses: responses([
				[`${STRIPE_API}/checkout/sessions`, { id: "cs_x", url: "https://checkout.stripe.com/x" }],
			]),
		});
		w.seed("customers", "stripe:cus_E", customer("cus_E", { userId: null }));
		const bodies: string[] = [];
		const http = (w.ctx as unknown as { http: { fetch: (u: string, i?: RequestInit) => unknown } })
			.http;
		const original = http.fetch;
		http.fetch = async (url: string, init?: RequestInit) => {
			if (init?.body) bodies.push(decodeURIComponent(String(init.body)));
			return original(url, init);
		};
		await run(w, "checkout/tip", { amount: 500 }, { user: USER });
		expect(bodies[0]).toContain("customer=cus_E");
	});
});

// ---------------------------------------------------------------------------

describe("R-6: account deletion keeps sticky revocations", () => {
	const member = (timestamp: string) =>
		utf8(
			kofiBody(
				kofiPayment({
					type: "Subscription",
					isSubscriptionPayment: true,
					tierName: "Gold",
					email: USER.email,
					timestamp,
				}),
			),
		);

	it("a Ko-fi membership revoked before the purge comes back revoked", async () => {
		const w = world();
		await run(w, "webhooks/kofi", member(new Date(Date.now() - 2 * DAY).toISOString()));
		const key = (await run(w, "grants/list", { email: USER.email })).result as {
			grants: Array<{ grant: string }>;
		};
		const grantKey = key.grants[0]?.grant as string;
		await run(w, "grants/revoke", { grant: grantKey, reason: "chargeback for Jo Example" });
		await purgeAll(w);
		expect(w.doc("grants", grantKey)).toBeUndefined();
		const tombstone = w.doc("tombstones", await revocationTombstoneKey(grantKey));
		// An admin's own words are kept only as "revoked by an admin".
		expect(tombstone).toMatchObject({ kind: "revoked", reason: "revoked by an admin" });
		expect(JSON.stringify(tombstone)).not.toMatch(/Jo Example|reader@/);

		const { calls } = await run(w, "webhooks/kofi", member(new Date().toISOString()));
		expect(calls).toBeLessThan(LIMIT);
		expect(w.doc("grants", grantKey)).toMatchObject({ revokedReason: "revoked by an admin" });
		const after = await run(w, "access/check", { userId: "user-new", email: USER.email });
		expect(after.result).toMatchObject({ allowed: false });

		// Clearing it on the new grant forgets the tombstone too.
		await run(w, "grants/clear-revocation", { grant: grantKey });
		expect(w.doc("tombstones", await revocationTombstoneKey(grantKey))).toBeUndefined();
		expect(
			(await run(w, "access/check", { userId: "user-new", email: USER.email })).result,
		).toMatchObject({ allowed: true });
	});

	it("a Patreon membership comes back revoked through the webhook and the reconcile", async () => {
		const w = world({
			settings: PATREON_SETTINGS,
			responses: responses([
				[memberUrl(MEMBER_A), memberDocument({ email: USER.email })],
				[
					campaignMembersUrl(CAMPAIGN_ID, null),
					membersPage([{ id: MEMBER_B, userId: "1002", email: "b@example.org" }], null),
				],
			]),
		});
		for (const [key, id] of [
			[`patreon:${MEMBER_A}`, MEMBER_A],
			[`patreon:${MEMBER_B}`, MEMBER_B],
		] as const) {
			await rememberRevocations(
				w.ctx.storage.tombstones as never,
				[
					{
						key,
						grant: grant({
							provider: "patreon",
							sourceId: id,
							revokedReason: "disputed",
							revokedAt: "2026-06-01T00:00:00.000Z",
						}) as never,
					},
				],
				new Date(),
			);
		}
		const delivery = patreonDelivery("members:pledge:create", {
			data: { id: MEMBER_A, type: "member" },
		});
		const webhook = await run(w, "webhooks/patreon", delivery.input, { headers: delivery.headers });
		expect(webhook.calls).toBeLessThan(LIMIT);
		expect(w.doc("grants", `patreon:${MEMBER_A}`)).toMatchObject({
			status: "active",
			revokedReason: "disputed",
			revokedAt: "2026-06-01T00:00:00.000Z",
		});
		await hook(w, "cron", { name: "patreon-reconcile", scheduledAt: new Date().toISOString() });
		expect(w.doc("grants", `patreon:${MEMBER_B}`)).toMatchObject({ revokedReason: "disputed" });
	});

	it("a Stripe grant created anew keeps a remembered revocation", async () => {
		const w = world({
			responses: responses([
				[subscriptionUrl("sub_R"), subscription("sub_R", { customer: "cus_R" })],
			]),
		});
		await rememberRevocations(
			w.ctx.storage.tombstones as never,
			[
				{
					key: "stripe:sub_R",
					grant: grant({ sourceId: "sub_R", revokedReason: "refunded" }) as never,
				},
			],
			new Date(),
		);
		const event = await signed(
			stripeEvent("customer.subscription.created", { id: "sub_R" }, "evt_r"),
		);
		await run(w, "webhooks/stripe", event.input, { headers: event.headers });
		expect(w.doc("grants", "stripe:sub_R")).toMatchObject({
			status: "active",
			revokedReason: "refunded",
		});
	});
});

// ---------------------------------------------------------------------------

describe("R-12: emails/link never tells a full account which addresses are linked", () => {
	it("answers too-many for linked and unlinked addresses alike", async () => {
		const w = world();
		for (let i = 0; i < 10; i++) {
			const email = `mine${i}@attacker.test`;
			w.seed("linked_emails", await linkedEmailKey(email), {
				email,
				status: "confirmed",
				userId: USER.id,
				requestedBy: USER.id,
				requestedAt: "x",
				confirmedAt: "x",
				expiresAt: null,
			});
		}
		const victim = "patron@victim.test";
		w.seed("linked_emails", await linkedEmailKey(victim), {
			email: victim,
			status: "confirmed",
			userId: "someone-else",
			requestedBy: "someone-else",
			requestedAt: "x",
			confirmedAt: "x",
			expiresAt: null,
		});
		const linked = await run(w, "emails/link", { email: victim }, { user: USER });
		const unlinked = await run(w, "emails/link", { email: "nobody@victim.test" }, { user: USER });
		expect(linked.result).toEqual({ ok: false, error: "too-many" });
		expect(unlinked.result).toEqual({ ok: false, error: "too-many" });
	});
});

// ---------------------------------------------------------------------------

describe("R-13: the ledger reads every current grant, in chunks D1 accepts", () => {
	it("150 Ko-fi shop orders, then a membership: the tier and the oldest purchase both count", async () => {
		const w = world();
		for (let i = 0; i < 150; i++) {
			await run(
				w,
				"webhooks/kofi",
				utf8(
					kofiBody(
						kofiPayment({
							type: "Shop Order",
							email: USER.email,
							shopItems: [{ direct_link_code: `item${i}` }],
							timestamp: new Date(Date.now() - (200 - i) * 60_000).toISOString(),
						}),
					),
				),
			);
		}
		await run(
			w,
			"webhooks/kofi",
			utf8(
				kofiBody(
					kofiPayment({
						type: "Subscription",
						isSubscriptionPayment: true,
						tierName: "Gold",
						email: USER.email,
					}),
				),
			),
		);
		const reader = { userId: USER.id, email: USER.email };
		const tier = await run(w, "access/check", { ...reader, tier: "supporter" });
		expect(tier.result).toMatchObject({ allowed: true });
		expect(tier.calls).toBeLessThan(LIMIT);
		const oldest = await run(w, "access/check", { ...reader, product: "artbook" });
		expect(oldest.result).toMatchObject({ allowed: true });
	});

	it("a reader with 120 customers: grants are read 50 customers at a time", async () => {
		const w = world();
		for (let c = 0; c < 120; c++) {
			w.seed("customers", `stripe:cus_${c}`, customer(`cus_${c}`, { userId: null }));
		}
		w.seed(
			"grants",
			"stripe:sub_last",
			grant({ sourceId: "sub_last", customer: "stripe:cus_119" }),
		);
		const check = await run(w, "access/check", {
			userId: USER.id,
			email: USER.email,
			tier: "supporter",
		});
		expect(check.result).toMatchObject({ allowed: true });
		expect(check.calls).toBeLessThan(LIMIT);
		const exported = await run(w, "account/export", { userId: USER.id, email: USER.email });
		expect(exported.result).toMatchObject({ ok: true });
		expect(exported.calls).toBeLessThan(LIMIT);
	});
});

// ---------------------------------------------------------------------------

describe("R-14: a guest-checkout flood can't grow the limits collection", () => {
	it("300 requests from 300 networks write 31 documents, and the sweep prunes in a loop", async () => {
		const w = world({
			settings: { turnstileSecretKey: "" },
			responses: responses([
				[`${STRIPE_API}/checkout/sessions`, { id: "cs_x", url: "https://checkout.stripe.com/x" }],
			]),
		});
		const results: Record<string, number> = {};
		for (let i = 0; i < 300; i++) {
			const ip = `2001:db8:${(i >> 8).toString(16)}:${(i & 0xff).toString(16)}::1`;
			const { result } = await run(w, "checkout/guest", { kind: "tip", amount: 500 }, { ip });
			const answer = result as { ok: boolean; error?: string };
			const key = answer.ok ? "ok" : String(answer.error);
			results[key] = (results[key] ?? 0) + 1;
		}
		expect(results).toEqual({ ok: 30, busy: 270 });
		const limits = w.ctx.storage.limits as unknown as { count(): Promise<number> };
		expect(await limits.count()).toBe(31);

		// An older flood (before this fix): 700 expired windows, pruned 100 a round.
		for (let i = 0; i < 700; i++) {
			w.seed("limits", `guest-net:old${i}:1`, { count: 1, expiresAt: Date.now() - DAY });
		}
		const swept = await hook(w, "cron", { name: "sweep", scheduledAt: new Date().toISOString() });
		expect(swept.calls).toBeLessThan(LIMIT);
		expect(await limits.count()).toBeLessThan(31 + 700 - 100);
	});
});

// ---------------------------------------------------------------------------

describe("R-15: a refund or dispute that overtakes its checkout is retried", () => {
	const refunded = charge({ id: "ch_x", paymentIntent: "pi_x", refunded: true, kind: "product" });

	it("answers 500 until the order exists, then revokes the purchase", async () => {
		const session = paymentSession({
			id: "cs_x",
			kind: "product",
			customer: "cus_P",
			userId: USER.id,
			paymentIntent: "pi_x",
			// The checkout was read before the refund.
			charge: { id: "ch_x" },
		});
		const w = world({ responses: responses([[checkoutSessionUrl("cs_x"), session]]) });
		const refund = await signed(stripeEvent("charge.refunded", refunded, "evt_refund"));
		const first = await run(w, "webhooks/stripe", refund.input, { headers: refund.headers });
		expect((first.result as Response).status).toBe(500);
		expect(w.doc("events", "stripe:evt_refund")).toMatchObject({ state: "received" });

		const paid = await signed(
			stripeEvent("checkout.session.completed", { id: "cs_x", mode: "payment" }, "evt_paid"),
		);
		await run(w, "webhooks/stripe", paid.input, { headers: paid.headers });
		expect(w.doc("orders", "stripe:pi_x")).toMatchObject({ status: "paid" });

		// Stripe sends the refund again.
		const retry = await run(w, "webhooks/stripe", refund.input, { headers: refund.headers });
		expect((retry.result as Response).status).toBe(200);
		expect(w.doc("orders", "stripe:pi_x")).toMatchObject({ status: "refunded" });
		expect(w.doc("grants", "stripe:pi_x")).toMatchObject({ revokedReason: "refunded" });
	});

	it("reads a disputed charge to tell, and ignores charges the plugin didn't make", async () => {
		const w = world({
			responses: responses([
				[chargeUrl("ch_d"), charge({ id: "ch_d", paymentIntent: "pi_d", kind: "tip" })],
				[invoicePaymentsUrl("pi_o"), { object: "list", data: [], has_more: false }],
			]),
		});
		const dispute = await signed(
			stripeEvent(
				"charge.dispute.created",
				{ id: "dp_1", object: "dispute", charge: "ch_d", payment_intent: "pi_d" },
				"evt_dispute",
			),
		);
		const disputed = await run(w, "webhooks/stripe", dispute.input, { headers: dispute.headers });
		expect((disputed.result as Response).status).toBe(500);

		const foreign = await signed(
			stripeEvent(
				"charge.refunded",
				charge({ id: "ch_o", paymentIntent: "pi_o", refunded: true }),
				"evt_foreign",
			),
		);
		const ignored = await run(w, "webhooks/stripe", foreign.input, { headers: foreign.headers });
		expect((ignored.result as Response).status).toBe(200);
		expect(w.doc("events", "stripe:evt_foreign")).toMatchObject({ state: "ignored" });
	});
});

// ---------------------------------------------------------------------------

describe("P87: supporters/list reads the account email of grants by user ID", () => {
	it("30 readers granted a tier by user ID: 12 lookups a call, a cursor within the page", async () => {
		const users = Array.from({ length: 30 }, (_, i) => ({
			id: `reader-${i}`,
			email: `Reader${i}@Example.org`,
			role: 10,
		}));
		const w = world({ users });
		for (const user of users) {
			await run(w, "grants/manual", { userId: user.id, tier: "supporter" }, { user: USER });
		}
		const seen: Array<{ userId: string | null; email: string | null }> = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const { result, calls } = await run(w, "supporters/list", cursor ? { cursor } : {});
			expect(calls).toBeLessThan(LIMIT);
			const page = result as {
				supporters: Array<{ userId: string | null; email: string | null }>;
				cursor: string | null;
			};
			expect(page.supporters.length).toBeLessThanOrEqual(USER_LOOKUPS);
			seen.push(...page.supporters);
			cursor = page.cursor;
			pages++;
		} while (cursor && pages < 10);
		expect(pages).toBe(3);
		expect(seen).toHaveLength(30);
		expect(new Set(seen.map((entry) => entry.userId)).size).toBe(30);
		for (const entry of seen) {
			expect(entry.email).toBe(`${String(entry.userId).replace("reader-", "reader")}@example.org`);
		}
	});
});

// ---------------------------------------------------------------------------

describe("queued fix 4: the overview lists problems only for providers in use", () => {
	it("a Patreon-only or Ko-fi-only site isn't asked for Stripe keys", async () => {
		const noStripe = { stripeSecretKey: "", stripeWebhookSecret: "" };
		for (const settings of [
			{ ...noStripe, ...PATREON_SETTINGS, kofiVerificationToken: "" },
			{ ...noStripe, turnstileSecretKey: "" },
		]) {
			const w = world({ settings });
			w.seed("tiers", "supporter", {
				slug: "supporter",
				name: "Supporter",
				rank: 1,
				description: null,
				refs: ["patreon:54321", "kofi:gold"],
				updatedAt: "x",
			});
			const { result } = await run(w, "overview", {});
			const { problems } = result as { problems: string[] };
			expect(problems.join(" ")).not.toMatch(/Stripe/);
		}
	});
});

// ---------------------------------------------------------------------------

describe("bridge calls the review found untested", () => {
	const counts: Record<string, number> = {};

	it("the hourly sweep, with everything to do", async () => {
		counts.sweep = await worst(async (options) => {
			const w = world(options);
			const past = new Date(Date.now() - DAY).toISOString();
			for (let i = 0; i < 40; i++) {
				w.seed("grants", `stripe:sub_${i}`, grant({ sourceId: `sub_${i}`, validUntil: past }));
			}
			const old = new Date(Date.now() - 100 * DAY).toISOString();
			for (let i = 0; i < 150; i++) {
				w.seed("events", `stripe:evt_${i}`, { state: "applied", receivedAt: old });
				w.seed("limits", `guest-net:${i}:1`, { count: 1, expiresAt: Date.now() - DAY });
				w.seed("tombstones", `purged:${i}`, {
					kind: "purged",
					reason: null,
					at: old,
					expiresAt: 1,
				});
				w.seed("linked_emails", `e${i}`, { status: "pending", expiresAt: past });
			}
			for (let i = 0; i < 1000; i++) {
				w.seed("limits", `guest-net:x${i}:1`, { count: 1, expiresAt: Date.now() - DAY });
			}
			return hook(w, "cron", { name: "sweep", scheduledAt: new Date().toISOString() });
		});
	});

	it("account/purge with 150 orders, 60 customers and 120 grants", async () => {
		counts["account/purge (largest call)"] = await worst(async (options) => {
			const { most, last } = await purgeAll(bigReader(options));
			expect(last).toMatchObject({ ok: true });
			return { calls: most };
		});
	});

	it("webhooks/patreon: a new paying member with a remembered revocation", async () => {
		counts["webhooks/patreon"] = await worst(async (options) => {
			const w = world({
				...options,
				settings: PATREON_SETTINGS,
				responses: responses([[memberUrl(MEMBER_A), memberDocument({ email: USER.email })]]),
			});
			await rememberRevocations(
				w.ctx.storage.tombstones as never,
				[
					{
						key: `patreon:${MEMBER_A}`,
						grant: grant({ provider: "patreon", revokedReason: "refunded" }) as never,
					},
				],
				new Date(),
			);
			const delivery = patreonDelivery("members:pledge:create", {
				data: { id: MEMBER_A, type: "member" },
			});
			const out = await run(w, "webhooks/patreon", delivery.input, { headers: delivery.headers });
			expect((out.result as Response).status).toBe(200);
			return out;
		});
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts)).toHaveLength(3);
		for (const [name, calls] of Object.entries(counts)) expect(calls, name).toBeLessThan(LIMIT);
	});
});
