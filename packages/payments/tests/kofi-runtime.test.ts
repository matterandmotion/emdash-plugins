import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kofiSupporterId } from "../src/kofi-sync.js";
import { createHost, routes, saveTier, type User } from "./host.js";
import { KOFI_TOKEN, kofiBody, kofiPayment } from "./kofi-samples.js";

/**
 * Ko-fi end to end through EmDash's runtime: form-encoded sample deliveries
 * go through the public webhook route; access goes through the hub check.
 */

let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
let reader: User;
const DAY = 86_400_000;

beforeEach(async () => {
	host = await createHost({ patreon: false });
	api = routes(host);
	await host.fixtures.plugin.setting("kofiVerificationToken", KOFI_TOKEN);
	await saveTier(host, "supporter", 1, ["kofi:bronze"]);
	await saveTier(host, "patron", 2, ["kofi:gold member"]);
	await host.fixtures.plugin.storage("products", "artbook", {
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["kofi:shop:abc123"],
		updatedAt: new Date(0).toISOString(),
	});
	reader = (await host.fixtures.user({ email: "jo@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	await host.dispose();
});

async function send(payload: unknown, body: string = kofiBody(payload)) {
	const response = await host.actions.routes.request("webhooks/kofi", {
		method: "POST",
		rawBody: body,
		headers: { "content-type": "application/x-www-form-urlencoded" },
	});
	return { status: response.status, text: await response.text() };
}

async function wall() {
	const response = await host.actions.routes.request("supporters/wall", {
		method: "GET",
		url: `https://plugin.test/_emdash/api/plugins/mm-payments/supporters/wall?limit=10`,
	});
	return {
		status: response.status,
		cache: response.headers.get("cache-control"),
		body: ((await response.json()) as { data: Record<string, unknown> }).data,
	};
}

describe("Ko-fi webhooks", () => {
	it("answers 503 until the verification token is set", async () => {
		await host.fixtures.plugin.setting("kofiVerificationToken", "");
		expect((await send(kofiPayment())).status).toBe(503);
		expect(await host.inspect.storage.list("events")).toEqual([]);
	});

	it("refuses deliveries with a wrong or missing token, and malformed bodies", async () => {
		expect(await send(kofiPayment({ token: "00000000-aaaa-4bbb-8ccc-someoneelse0" }))).toEqual({
			status: 401,
			text: "Invalid verification token.",
		});
		expect((await send(kofiPayment({ token: `${KOFI_TOKEN}x` }))).status).toBe(401);
		expect((await send({ ...kofiPayment(), verification_token: "" })).status).toBe(400);
		expect((await send(null, "data=%7Bnot-json")).status).toBe(400);
		expect((await send(null, JSON.stringify(kofiPayment()))).status).toBe(400);
		expect(await host.inspect.storage.list("events")).toEqual([]);
		expect(await host.inspect.storage.list("orders")).toEqual([]);
	});

	it("records a donation once, however often it's delivered", async () => {
		const payment = kofiPayment({ transactionId: "tx-donation-1", amount: "5.00" });
		expect(await send(payment)).toEqual({ status: 200, text: "Applied." });
		expect(await send(payment)).toEqual({ status: 200, text: "Already handled." });
		// The same payment in a new delivery (another message ID).
		expect(
			(await send({ ...payment, message_id: "3a1fac0c-f960-4506-a60e-ffffffffffff" })).text,
		).toBe("Applied.");
		const orders = await host.inspect.storage.list("orders");
		expect(orders).toHaveLength(1);
		expect(orders[0]).toMatchObject({
			id: "kofi:tx-donation-1",
			data: {
				provider: "kofi",
				kind: "donation",
				amount: 500,
				currency: "usd",
				status: "paid",
				email: "jo@example.com",
				visibility: "public",
				name: "Jo Example",
				message: "Keep it up!",
			},
		});
		const supporter = await kofiSupporterId("jo@example.com");
		expect(await host.inspect.storage.get("customers", `kofi:${supporter}`)).toMatchObject({
			provider: "kofi",
			email: "jo@example.com",
		});
		expect(await host.inspect.storage.get("events", `kofi:${payment.message_id}`)).toMatchObject({
			provider: "kofi",
			type: "Donation",
			state: "applied",
			object: "tx-donation-1",
		});
	});

	it("keeps names and messages only for public donations, shown only when the wall is on", async () => {
		await send(kofiPayment({ fromName: "Ana", message: "Lovely work", isPublic: true }));
		await send(kofiPayment({ fromName: "Private Pat", message: "Shh", isPublic: false }));
		await send(kofiPayment({ type: "Commission", fromName: "Cam", isPublic: true }));
		expect(await wall()).toMatchObject({
			status: 200,
			body: { enabled: false, supporters: [] },
		});
		await host.fixtures.plugin.setting("supporterWall", true);
		const shown = await wall();
		expect(shown.cache).toContain("public");
		expect(shown.body).toEqual({
			enabled: true,
			supporters: [{ name: "Ana", message: "Lovely work" }],
		});
		const hidden = (await host.inspect.storage.list("orders")).find(
			(item) => (item.data as { kind: string; visibility: string }).visibility === "private",
		);
		expect(hidden?.data).toMatchObject({ name: null, message: null });
	});

	it("gives a membership tier for a month plus grace, and never rolls it back", async () => {
		const paid = Date.now() - 2 * DAY;
		const membership = kofiPayment({
			type: "Subscription",
			isSubscriptionPayment: true,
			isFirstSubscriptionPayment: true,
			tierName: "Gold Member",
			timestamp: new Date(paid).toISOString(),
		});
		expect((await send(membership)).text).toBe("Applied.");
		expect(await api.check(reader, "patron")).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["patron"],
		});
		const key = `kofi:member-${await kofiSupporterId("jo@example.com")}`;
		const grant = (await host.inspect.storage.get("grants", key)) as { validUntil: string };
		const until = Date.parse(grant.validUntil);
		expect(until).toBeGreaterThan(paid + 30 * DAY);
		expect(until).toBeLessThanOrEqual(paid + 31 * DAY + 3 * DAY);

		// An older payment (on a lower tier) delivered late changes nothing.
		const older = kofiPayment({
			type: "Subscription",
			isSubscriptionPayment: true,
			tierName: "Bronze",
			timestamp: new Date(paid - 31 * DAY).toISOString(),
		});
		expect((await send(older)).text).toBe("Applied.");
		expect(await api.check(reader, "patron")).toMatchObject({ allowed: true });
		expect(await host.inspect.storage.get("events", `kofi:${older.message_id}`)).toMatchObject({
			note: "A later payment was already recorded.",
		});
		// Memberships aren't orders.
		expect(await host.inspect.storage.list("orders")).toEqual([]);
	});

	it("ignores memberships it can't place", async () => {
		expect(
			(await send(kofiPayment({ type: "Subscription", isSubscriptionPayment: true, email: null })))
				.text,
		).toBe("Ignored.");
		expect(
			(
				await send(
					kofiPayment({ type: "Subscription", isSubscriptionPayment: true, tierName: null }),
				)
			).text,
		).toBe("Ignored.");
		expect((await send(kofiPayment({ type: "Mystery" }))).text).toBe("Ignored.");
		expect(await api.check(reader, null)).toMatchObject({ allowed: false });
	});

	it("turns a shop order into a product grant", async () => {
		const order = kofiPayment({
			type: "Shop Order",
			transactionId: "tx-shop-1",
			amount: "12.50",
			isPublic: true,
			shopItems: [
				{ direct_link_code: "ABC123", variation_name: "PDF", quantity: 1 },
				{ direct_link_code: "zzz999", quantity: 1 },
			],
		});
		expect((await send(order)).text).toBe("Applied.");
		expect(await host.inspect.storage.get("orders", "kofi:tx-shop-1")).toMatchObject({
			kind: "shop",
			amount: 1250,
			refs: ["kofi:shop:abc123", "kofi:shop:zzz999"],
			visibility: "private",
		});
		expect(await host.inspect.storage.get("grants", "kofi:tx-shop-1")).toMatchObject({
			kind: "product",
			refs: ["kofi:shop:abc123", "kofi:shop:zzz999"],
			validUntil: null,
		});
		const access = await api.asAdmin("access/check", {
			userId: reader.id,
			email: reader.email,
			product: "artbook",
		});
		expect(access.body).toMatchObject({ allowed: true, reason: "ok" });
		// A shop order without an email is recorded, but can't give access.
		expect(
			(
				await send(
					kofiPayment({
						type: "Shop Order",
						transactionId: "tx-shop-2",
						email: null,
						shopItems: [{ direct_link_code: "abc123" }],
					}),
				)
			).text,
		).toBe("Applied.");
		expect(await host.inspect.storage.get("grants", "kofi:tx-shop-2")).toBeNull();
	});

	it("lists the Ko-fi webhook in the overview", async () => {
		const { body } = await api.asAdmin("overview");
		expect(body.kofi).toEqual({
			configured: true,
			webhookUrl: "https://example.com/_emdash/api/plugins/mm-payments/webhooks/kofi",
		});
		expect(body.webhookEvents).toEqual(
			expect.arrayContaining(["charge.refunded", "charge.dispute.created"]),
		);
	});

	it("saves Ko-fi tiers and shop items through the admin", async () => {
		expect(
			(
				await api.asAdmin("tiers/save", {
					slug: "silver",
					name: "Silver",
					rank: 3,
					kofiTiers: ["Silver Circle"],
				})
			).body,
		).toMatchObject({ ok: true, tier: { refs: ["kofi:silver circle"] } });
		expect(
			(
				await api.asAdmin("products/save", {
					slug: "poster",
					name: "Poster",
					kofiShopItems: "p0s7er",
				})
			).body,
		).toMatchObject({ ok: true, product: { refs: ["kofi:shop:p0s7er"] } });
		expect(
			(await api.asAdmin("products/save", { slug: "dup", name: "Dup", kofiShopItems: "abc123" }))
				.body,
		).toEqual({ ok: false, error: "shop-item-in-use", detail: "artbook" });
		const listed = (await api.asAdmin("products/list")).body.products as Array<{ slug: string }>;
		expect(listed.map((product) => product.slug)).toEqual(["artbook", "poster"]);
		expect((await api.asAdmin("products/delete", { slug: "poster" })).body).toEqual({
			ok: true,
			deleted: 1,
		});
		expect((await api.asUser(reader, "products/save", { slug: "x", name: "X" })).status).toBe(403);
	});
});
