import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkedEmailKey } from "../src/links.js";
import { manualCustomerId, NO_END } from "../src/manual.js";
import { campaignsUrl } from "../src/providers/patreon.js";
import { priceUrl } from "../src/providers/stripe.js";
import {
	blocksOf,
	buttonValue,
	fieldOf,
	formOf,
	type Response,
	rowsOf,
	statsOf,
	tableOf,
	textOf,
} from "./blocks.js";
import { createHost, json, routes, runCron, saveTier, type User } from "./host.js";
import { CAMPAIGN_ID } from "./patreon-samples.js";

/**
 * The Block Kit admin pages and the dashboard widget, through EmDash's
 * runtime with the plugin sandboxed: every response is checked by the host
 * against Block Kit's schema (an invalid one fails the request), as it is for
 * sandboxed plugins on a real site.
 */

let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
const DAY = 86_400_000;
const STRIPE_KEY = "rk_test_adminPages123";

beforeEach(async () => {
	host = await createHost({ patreon: false });
	api = routes(host);
	await host.fixtures.plugin.setting("stripeSecretKey", STRIPE_KEY);
});

afterEach(async () => {
	await host.dispose();
});

const load = (page: string) => host.admin.loadPage(page) as Promise<Response>;
const act = (page: string, action: string, value?: unknown) =>
	host.admin.act(page, action, value === undefined ? {} : { value }) as Promise<Response>;
const submit = (page: string, action: string, values: Record<string, unknown>, blockId?: string) =>
	host.admin.submit(page, action, values, blockId ? { blockId } : {}) as Promise<Response>;

function price(id: string, shape: { type?: string; amount?: number; interval?: string } = {}) {
	return json({
		id,
		object: "price",
		active: true,
		currency: "usd",
		type: shape.type ?? "recurring",
		unit_amount: shape.amount ?? 500,
		recurring:
			(shape.type ?? "recurring") === "recurring"
				? { interval: shape.interval ?? "month", interval_count: 1, usage_type: "licensed" }
				: null,
	});
}

async function customer(id: string, data: { email?: string | null; userId?: string | null }) {
	const [provider, ...rest] = id.split(":");
	await host.fixtures.plugin.storage("customers", id, {
		provider,
		providerId: rest.join(":"),
		email: data.email ?? null,
		userId: data.userId ?? null,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
	});
}

async function grant(
	key: string,
	customerKey: string,
	overrides: Record<string, unknown> = {},
	createdAt = new Date().toISOString(),
) {
	const [provider, ...rest] = key.split(":");
	await host.fixtures.plugin.storage("grants", key, {
		provider,
		kind: "subscription",
		sourceId: rest.join(":"),
		customer: customerKey,
		refs: ["stripe:price_basic"],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(Date.now() + 20 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		createdAt,
		updatedAt: createdAt,
		...overrides,
	});
}

async function order(key: string, overrides: Record<string, unknown> = {}) {
	await host.fixtures.plugin.storage("orders", key, {
		provider: "stripe",
		paymentId: key.split(":")[1],
		kind: "tip",
		amount: 500,
		currency: "usd",
		status: "paid",
		amountRefunded: 0,
		refs: [],
		customer: null,
		userId: null,
		email: "tipper@example.com",
		visibility: "private",
		name: null,
		message: null,
		paidAt: new Date().toISOString(),
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		...overrides,
	});
}

async function event(key: string, overrides: Record<string, unknown> = {}) {
	const [provider, eventId] = key.split(":");
	await host.fixtures.plugin.storage("events", key, {
		provider,
		eventId,
		type: "customer.subscription.updated",
		state: "applied",
		receivedAt: new Date().toISOString(),
		appliedAt: new Date().toISOString(),
		attempts: 1,
		object: "sub_A",
		note: "active: access until …",
		lastError: null,
		...overrides,
	});
}

describe("every page loads", () => {
	it("renders each page and the widget with no data", async () => {
		for (const [page, title] of [
			["/overview", "Payments"],
			["/tiers", "Tiers"],
			["/products", "Products"],
			["/supporters", "Supporters"],
			["/orders", "Orders"],
			["/linked-emails", "Linked emails"],
			["/webhooks", "Webhook log"],
		]) {
			const response = await load(page as string);
			expect(blocksOf(response, "header")[0]?.text, page).toBe(title);
		}
		const widget = (await host.admin.loadWidget("supporters")) as Response;
		expect(textOf(widget)).toContain("Count again");
	});

	it("refuses pages that aren't declared, and readers", async () => {
		await expect(load("/nope")).rejects.toThrow(/400/);
		const reader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
		await expect(host.admin.loadPage("/overview", { user: reader })).rejects.toThrow(/403/);
	});
});

describe("overview", () => {
	it("lists setup problems, the webhook URLs, events and failed deliveries", async () => {
		await saveTier(host, "supporter", 1, []);
		await event("stripe:evt_failing", {
			state: "received",
			appliedAt: null,
			attempts: 3,
			lastError: "Stripe: Invalid API key",
		});
		const response = await load("/overview");
		const all = textOf(response);
		expect(all).toContain("https://example.com/_emdash/api/plugins/mm-payments/webhooks/stripe");
		expect(all).toContain("https://example.com/_emdash/api/plugins/mm-payments/webhooks/patreon");
		expect(all).toContain("https://example.com/_emdash/api/plugins/mm-payments/webhooks/kofi");
		expect(all).toContain("charge.dispute.created");
		expect(all).toContain("members:pledge:create");
		expect(all).toContain("Read: Customers, PaymentIntents, Charges, Invoices, Prices");
		expect(all).toContain(
			'Tier "Supporter" has no Stripe price, Patreon tier or Ko-fi tier, so nobody can get it yet.',
		);
		expect(statsOf(response)).toContainEqual({ label: "Tiers", value: 1 });
		const failed = rowsOf(response, "overview:failed-page");
		expect(failed).toEqual([
			expect.objectContaining({
				provider: "stripe",
				attempts: 3,
				lastError: "Stripe: Invalid API key",
			}),
		]);
	});

	it("looks up Patreon campaigns and starts the Patreon check", async () => {
		await host.fixtures.plugin.setting("patreonAccessToken", "creatorToken_admin12345");
		await host.fixtures.plugin.setting("patreonCampaignId", CAMPAIGN_ID);
		await host.http.respond(
			campaignsUrl(),
			json({
				data: [
					{
						type: "campaign",
						id: CAMPAIGN_ID,
						attributes: { creation_name: "A Project" },
						relationships: { tiers: { data: [{ id: "4567", type: "tier" }] } },
					},
				],
				included: [
					{
						type: "tier",
						id: "4567",
						attributes: { title: "Gold", amount_cents: 500, published: true },
					},
				],
			}),
		);
		const found = await act("/overview", "overview:campaigns");
		expect(rowsOf(found, "overview:campaigns-page")).toEqual([
			expect.objectContaining({ campaign: "A Project", id: CAMPAIGN_ID }),
			expect.objectContaining({ tier: "Gold", id: "4567", amount: "5.00" }),
		]);
		const synced = await act("/overview", "overview:sync");
		expect(synced.toast).toMatchObject({ type: "success" });

		// Patreon down: an error banner, not a failed page.
		await host.http.respond(campaignsUrl(), json({ errors: [{ detail: "Unauthorized" }] }, 401));
		const failed = await act("/overview", "overview:campaigns");
		expect(failed.toast).toMatchObject({ type: "error" });
		expect(textOf(failed)).toContain("Unauthorized");
	});
});

describe("tiers", () => {
	it("adds a tier, reading its Stripe prices", async () => {
		const opened = await act("/tiers", "tiers:new");
		const form = formOf(opened, "tiers:save");
		expect(fieldOf(form, "rank")).toMatchObject({ initial_value: 1 });
		await host.http.respond(
			priceUrl("price_gold"),
			price("price_gold", { amount: 1200, interval: "year" }),
		);
		const saved = await submit(
			"/tiers",
			"tiers:save",
			{
				name: "Gold Circle",
				rank: 2,
				description: "Early chapters.",
				stripePrices: "price_gold",
				patreonTiers: "4567, 7654",
				kofiTiers: "Gold Circle\nGold",
			},
			form.block_id,
		);
		expect(saved.toast).toEqual({ message: 'Saved "Gold Circle".', type: "success" });
		const [row] = rowsOf(saved, "tiers:page");
		expect(row).toMatchObject({
			name: "Gold Circle",
			slug: "gold-circle",
			rank: 2,
			stripe: "price_gold (12.00 USD a year)",
			patreon: "4567, 7654",
			kofi: "gold circle, gold",
		});
		const tiers = await api.asAdmin("tiers/list");
		expect(tiers.body.tiers).toEqual([
			expect.objectContaining({
				slug: "gold-circle",
				prices: {
					price_gold: { amount: 1200, currency: "usd", interval: "year", intervalCount: 1 },
				},
			}),
		]);
		const requests = host.http
			.requests()
			.filter((request) => request.url === priceUrl("price_gold"));
		expect(requests[0]?.headers.authorization).toBe(`Bearer ${STRIPE_KEY}`);
	});

	it("refuses invalid input and keeps what was typed", async () => {
		const form = formOf(await act("/tiers", "tiers:new"), "tiers:save");
		const bad = await submit(
			"/tiers",
			"tiers:save",
			{ name: "", rank: 1, stripePrices: "price_x" },
			form.block_id,
		);
		expect(bad.toast).toMatchObject({ type: "error", message: expect.stringContaining("name") });
		expect(fieldOf(formOf(bad, "tiers:save"), "stripePrices")).toMatchObject({
			initial_value: "price_x",
		});
		const badRank = await submit("/tiers", "tiers:save", { name: "A", rank: 2.5 }, form.block_id);
		expect(badRank.toast?.message).toContain("whole number");
		const badPrice = await submit(
			"/tiers",
			"tiers:save",
			{ name: "A", rank: 1, stripePrices: "prod_123" },
			form.block_id,
		);
		expect(badPrice.toast?.message).toContain('"prod_123" isn\'t a Stripe price ID');

		// Stripe has no such price, or it's a one-time price.
		await host.http.respond(
			priceUrl("price_missing"),
			json({ error: { code: "resource_missing", message: "No such price" } }, 404),
		);
		const missing = await submit(
			"/tiers",
			"tiers:save",
			{ name: "A", rank: 1, stripePrices: "price_missing" },
			form.block_id,
		);
		expect(missing.toast?.message).toContain("Stripe has no price price_missing");
		await host.http.respond(priceUrl("price_once"), price("price_once", { type: "one_time" }));
		const once = await submit(
			"/tiers",
			"tiers:save",
			{ name: "A", rank: 1, stripePrices: "price_once" },
			form.block_id,
		);
		expect(once.toast?.message).toContain("one-time price");
		expect((await api.asAdmin("tiers/list")).body.tiers).toEqual([]);
	});

	it("saves with the amount unknown when Stripe can't be read", async () => {
		await host.http.respond(
			priceUrl("price_basic"),
			json(
				{ error: { type: "invalid_request_error", message: "This key lacks rak_price_read" } },
				403,
			),
		);
		const form = formOf(await act("/tiers", "tiers:new"), "tiers:save");
		const saved = await submit(
			"/tiers",
			"tiers:save",
			{ name: "Basic", rank: 1, stripePrices: "price_basic" },
			form.block_id,
		);
		expect(saved.toast).toMatchObject({ type: "info" });
		expect(textOf(saved)).toContain("rak_price_read");
		expect(rowsOf(saved, "tiers:page")[0]).toMatchObject({ stripe: "price_basic" });
	});

	it("edits and deletes a tier, and offers Patreon's tiers when Patreon is set up", async () => {
		await saveTier(host, "basic", 1, ["stripe:price_basic", "patreon:999"]);
		await host.fixtures.plugin.setting("patreonAccessToken", "creatorToken_admin12345");
		await host.http.respond(
			campaignsUrl(),
			json({
				data: [
					{
						type: "campaign",
						id: CAMPAIGN_ID,
						attributes: {},
						relationships: { tiers: { data: [{ id: "4567", type: "tier" }] } },
					},
				],
				included: [{ type: "tier", id: "4567", attributes: { title: "Gold", published: true } }],
			}),
		);
		await host.http.respond(priceUrl("price_basic"), price("price_basic"));
		const list = await load("/tiers");
		const value = buttonValue(rowsOf(list, "tiers:page")[0] ?? {}, "edit");
		const opened = await act("/tiers", "tiers:edit", value);
		const form = formOf(opened, "tiers:save");
		expect(fieldOf(form, "name")).toMatchObject({ initial_value: "Basic" });
		expect(fieldOf(form, "patreonTiers")).toMatchObject({
			type: "checkbox",
			options: [
				{ label: "Gold (4567)", value: "4567" },
				{ label: "999 (not on Patreon now)", value: "999" },
			],
			initial_value: ["999"],
		});
		expect(form.fields).not.toContainEqual(expect.objectContaining({ action_id: "slug" }));
		const saved = await submit(
			"/tiers",
			"tiers:save",
			{ name: "Basic plus", rank: 3, stripePrices: "price_basic", patreonTiers: ["4567"] },
			form.block_id,
		);
		expect(saved.toast?.type).toBe("success");
		expect(rowsOf(saved, "tiers:page")[0]).toMatchObject({
			slug: "basic",
			name: "Basic plus",
			rank: 3,
			patreon: "4567",
			stripe: "price_basic (5.00 USD a month)",
		});
		const deleted = await act("/tiers", "tiers:delete", "basic");
		expect(deleted.toast).toEqual({ message: 'Deleted the tier "basic".', type: "success" });
		expect(rowsOf(deleted, "tiers:page")).toEqual([]);
		const again = await act("/tiers", "tiers:delete", "basic");
		expect(again.toast?.type).toBe("error");
	});
});

describe("products", () => {
	it("adds, edits and deletes a product, and refuses invalid input", async () => {
		const form = formOf(await act("/products", "products:new"), "products:save");
		const bad = await submit(
			"/products",
			"products:save",
			{ name: "Artbook", kofiShopItems: "not a code!" },
			form.block_id,
		);
		expect(bad.toast?.message).toContain("Ko-fi shop item code");
		const saved = await submit(
			"/products",
			"products:save",
			{ name: "Artbook", stripePrices: "price_book", kofiShopItems: "ABC123" },
			form.block_id,
		);
		expect(saved.toast?.type).toBe("success");
		const [row] = rowsOf(saved, "products:page");
		expect(row).toMatchObject({
			slug: "artbook",
			stripe: "price_book",
			kofi: "abc123",
		});
		const opened = await act("/products", "products:edit", buttonValue(row ?? {}, "edit"));
		const edit = formOf(opened, "products:save");
		const renamed = await submit(
			"/products",
			"products:save",
			{ name: "Art book", stripePrices: "price_book" },
			edit.block_id,
		);
		expect(rowsOf(renamed, "products:page")[0]).toMatchObject({
			slug: "artbook",
			name: "Art book",
			kofi: "",
		});
		// A tier's price can't give a product.
		await saveTier(host, "basic", 1, ["stripe:price_basic"]);
		const clash = await submit(
			"/products",
			"products:save",
			{ name: "Clash", stripePrices: "price_basic" },
			form.block_id,
		);
		expect(clash.toast?.message).toContain('the tier "basic"');
		const deleted = await act("/products", "products:delete", "artbook");
		expect(rowsOf(deleted, "products:page")).toEqual([]);
	});
});

describe("supporters", () => {
	beforeEach(async () => {
		await saveTier(host, "basic", 1, ["stripe:price_basic"]);
		await saveTier(host, "gold", 2, ["stripe:price_gold", "patreon:4567"]);
		await host.fixtures.plugin.storage("products", "artbook", {
			slug: "artbook",
			name: "Artbook",
			description: null,
			refs: ["stripe:price_book"],
			updatedAt: new Date(0).toISOString(),
		});
	});

	it("lists current grants with filters and pages", async () => {
		for (let i = 0; i < 60; i++) {
			await customer(`stripe:cus_${i}`, { email: `s${i}@example.com` });
			await grant(
				`stripe:sub_${i}`,
				`stripe:cus_${i}`,
				{},
				new Date(Date.now() - i * 1000).toISOString(),
			);
		}
		await customer("patreon:77", { email: "patron@example.com" });
		await grant("patreon:m1", "patreon:77", {
			kind: "membership",
			refs: ["patreon:4567"],
			providerStatus: "active_patron",
		});
		await grant("stripe:sub_old", "stripe:cus_0", {
			status: "ended",
			validUntil: new Date(Date.now() - DAY).toISOString(),
		});
		await grant("stripe:sub_refunded", "stripe:cus_1", {
			revokedReason: "refunded",
			revokedAt: new Date().toISOString(),
		});
		// A purchase: no end date, and current.
		await customer("kofi:buyer", { email: "buyer@example.com" });
		await grant("kofi:tx-1", "kofi:buyer", {
			kind: "product",
			refs: ["kofi:shop:abc"],
			validUntil: null,
			providerStatus: "paid",
		});

		const first = await load("/supporters");
		const table = tableOf(first, "supporters:page");
		expect((table.rows as unknown[]).length).toBeGreaterThanOrEqual(25);
		expect(table.next_cursor).toEqual(expect.any(String));
		expect(textOf(tableOf(first, "supporters:page"))).not.toContain("refunded");
		const next = await act("/supporters", "supporters:page", { cursor: table.next_cursor });
		const all = [
			...(table.rows as Array<{ who: string }>),
			...(rowsOf(next, "supporters:page") as Array<{ who: string }>),
		];
		expect(all).toHaveLength(62);
		expect(new Set(all.map((row) => row.who)).size).toBe(62);
		expect(all).toContainEqual(
			expect.objectContaining({ who: "buyer@example.com", until: "no end" }),
		);

		const patreon = await submit("/supporters", "supporters:filter", {
			provider: "patreon",
			status: "current",
			tier: "all",
		});
		expect(rowsOf(patreon, "supporters:page")).toEqual([
			expect.objectContaining({
				who: "patron@example.com",
				provider: "patreon",
				gives: "Gold",
				state: "active",
			}),
		]);
		const gold = await submit("/supporters", "supporters:filter", {
			provider: "all",
			status: "current",
			tier: "gold",
		});
		expect(rowsOf(gold, "supporters:page")).toHaveLength(1);
		const ended = await submit("/supporters", "supporters:filter", {
			provider: "all",
			status: "ended",
			tier: "all",
		});
		expect(rowsOf(ended, "supporters:page")).toEqual([expect.objectContaining({ state: "ended" })]);
		const revoked = await submit("/supporters", "supporters:filter", {
			provider: "stripe",
			status: "revoked",
			tier: "all",
		});
		expect(rowsOf(revoked, "supporters:page")).toEqual([
			expect.objectContaining({ who: "s1@example.com", state: "revoked (refunded)" }),
		]);
		// Bad filter values fall back to the defaults.
		const odd = await submit("/supporters", "supporters:filter", {
			provider: "paypal",
			status: "x",
		});
		expect(fieldOf(formOf(odd, "supporters:filter"), "provider")).toMatchObject({
			initial_value: "all",
		});
	});

	it("opens a reader, grants access by hand, revokes and clears it", async () => {
		const reader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
		await customer("stripe:cus_R", { email: reader.email, userId: reader.id });
		await grant("stripe:sub_R", "stripe:cus_R");
		await order("stripe:pi_R", {
			customer: "stripe:cus_R",
			amount: 1500,
			kind: "product",
			refs: ["stripe:price_book"],
		});

		const list = await load("/supporters");
		const open = buttonValue(rowsOf(list, "supporters:page")[0] ?? {}, "open");
		const detail = await act("/supporters", "supporters:open", open);
		expect(blocksOf(detail, "header")[0]?.text).toBe("Supporter: reader@example.com");
		expect(rowsOf(detail, "supporters:grants-page")).toEqual([
			expect.objectContaining({ key: "stripe:sub_R", gives: "Basic", state: "active" }),
		]);
		await grant("stripe:sub_R", "stripe:cus_R", { cancelAtPeriodEnd: true });
		expect(
			rowsOf(await act("/supporters", "supporters:open", open), "supporters:grants-page")[0],
		).toMatchObject({ state: "active (won't renew)" });
		expect(rowsOf(detail, "supporters:orders-page")).toEqual([
			expect.objectContaining({ kind: "product", amount: "15.00 USD" }),
		]);

		// Grant gold by hand to the reader's account, until a date.
		const grantForm = formOf(detail, "supporters:grant");
		expect(fieldOf(grantForm, "who")).toMatchObject({ initial_value: reader.id });
		const endsOn = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
		const granted = await submit(
			"/supporters",
			"supporters:grant",
			{ who: reader.id, item: "tier:gold", endsOn, note: "Guest artist" },
			grantForm.block_id,
		);
		expect(granted.toast).toEqual({ message: `Granted Gold through ${endsOn}.`, type: "success" });
		const key = `manual:user-${reader.id}.tier-gold`;
		expect(rowsOf(granted, "supporters:grants-page")).toContainEqual(
			expect.objectContaining({
				key,
				provider: "manual",
				gives: "Gold",
				state: "active",
				note: "Guest artist",
			}),
		);
		expect(await api.check(reader, "gold")).toMatchObject({
			allowed: true,
			tiers: ["gold", "basic"],
		});

		// Revoke it: no gold; clear it: gold again.
		const row = rowsOf(granted, "supporters:grants-page").find((item) => item.key === key) ?? {};
		const revoked = await act("/supporters", "supporters:revoke", buttonValue(row, "action"));
		expect(revoked.toast).toEqual({ message: "Access revoked.", type: "success" });
		expect(await api.check(reader, "gold")).toMatchObject({ allowed: false });
		const again = rowsOf(revoked, "supporters:grants-page").find((item) => item.key === key) ?? {};
		expect(again.state).toBe("revoked (revoked by an admin)");
		const cleared = await act("/supporters", "supporters:clear", buttonValue(again, "action"));
		expect(cleared.toast).toEqual({ message: "Revocation cleared.", type: "success" });
		expect(await api.check(reader, "gold")).toMatchObject({ allowed: true });

		// Back to the list.
		const back = await act("/supporters", "supporters:back", {
			provider: "manual",
			status: "current",
		});
		expect(rowsOf(back, "supporters:page")).toEqual([
			expect.objectContaining({ provider: "manual", who: `user ${reader.id}` }),
		]);
	});

	it("grants a product to an email address from the list, and refuses bad input", async () => {
		const list = await load("/supporters");
		const form = formOf(list, "supporters:grant");
		expect(fieldOf(form, "item")).toMatchObject({
			options: [
				{ label: "Tier: Gold", value: "tier:gold" },
				{ label: "Tier: Basic", value: "tier:basic" },
				{ label: "Product: Artbook", value: "product:artbook" },
			],
		});
		for (const [values, message] of [
			[{ who: "", item: "tier:gold" }, "Enter a user ID or an email address."],
			[{ who: "not an id!", item: "tier:gold" }, "That isn't a user ID"],
			[{ who: "a@b", item: "tier:gold" }, "That isn't an email address."],
			[{ who: "fan@example.com", item: "" }, "Choose a tier or a product."],
			[{ who: "fan@example.com", item: "tier:gone" }, "That tier doesn't exist any more."],
			[{ who: "fan@example.com", item: "tier:gold", endsOn: "2020-01-01" }, "today or later"],
			[{ who: "fan@example.com", item: "tier:gold", endsOn: "2027-02-30" }, "today or later"],
		] as const) {
			const bad = await submit("/supporters", "supporters:grant", values, form.block_id);
			expect(bad.toast, JSON.stringify(values)).toMatchObject({
				type: "error",
				message: expect.stringContaining(message),
			});
			expect(fieldOf(formOf(bad, "supporters:grant"), "who")).toMatchObject(
				values.who ? { initial_value: values.who } : {},
			);
		}
		const granted = await submit(
			"/supporters",
			"supporters:grant",
			{ who: "Fan@Example.com", item: "product:artbook" },
			form.block_id,
		);
		expect(granted.toast).toEqual({ message: "Granted Artbook.", type: "success" });
		expect(blocksOf(granted, "header")[0]?.text).toBe("Supporter: fan@example.com");
		const reader = (await host.fixtures.user({
			email: "fan@example.com",
			role: "subscriber",
		})) as User;
		const owned = await api.asAdmin("access/check", {
			userId: reader.id,
			email: reader.email,
			product: "artbook",
		});
		expect(owned.body).toMatchObject({ allowed: true, reason: "ok" });
		// Granting it again replaces it.
		const twice = await submit(
			"/supporters",
			"supporters:grant",
			{ who: "fan@example.com", item: "product:artbook", note: "Prize" },
			form.block_id,
		);
		expect(twice.toast?.message).toBe("Updated Artbook.");
		expect(rowsOf(twice, "supporters:grants-page")).toHaveLength(1);
	});
});

describe("orders", () => {
	it("lists orders with filters and totals", async () => {
		await order("stripe:pi_1", { amount: 500 });
		await order("stripe:pi_2", {
			amount: 1500,
			kind: "product",
			refs: ["stripe:price_book"],
			status: "refunded",
			amountRefunded: 1500,
		});
		await order("kofi:tx1", {
			provider: "kofi",
			kind: "donation",
			amount: 300,
			currency: "eur",
			email: null,
			name: "Ann",
		});
		await order("anon:1", { anonymised: true, email: null, amount: 700 });
		await host.fixtures.plugin.storage("products", "artbook", {
			slug: "artbook",
			name: "Artbook",
			description: null,
			refs: ["stripe:price_book"],
			updatedAt: new Date(0).toISOString(),
		});
		const all = await load("/orders");
		expect(statsOf(all)).toEqual([
			{ label: "Orders", value: 4 },
			{ label: "Paid", value: "3.00 EUR, 27.00 USD" },
			{ label: "Refunded", value: "15.00 USD" },
			{ label: "Net", value: "3.00 EUR, 12.00 USD" },
		]);
		const rows = rowsOf(all, "orders:page");
		expect(rows).toHaveLength(4);
		expect(rows).toContainEqual(
			expect.objectContaining({ who: "(deleted account)", amount: "7.00 USD" }),
		);
		expect(rows).toContainEqual(expect.objectContaining({ what: "Artbook", status: "refunded" }));
		const refunded = await submit("/orders", "orders:filter", { kind: "all", status: "refunded" });
		expect(rowsOf(refunded, "orders:page")).toHaveLength(1);
		expect(statsOf(refunded)[0]).toEqual({ label: "Orders", value: 1 });
		const donations = await submit("/orders", "orders:filter", { kind: "donation", status: "all" });
		expect(rowsOf(donations, "orders:page")).toEqual([
			expect.objectContaining({ who: "Ann", amount: "3.00 EUR" }),
		]);
	});

	it("pages through more than one page of orders", async () => {
		for (let i = 0; i < 55; i++) {
			await order(`stripe:pi_${i}`, { paidAt: new Date(Date.now() - i * 60_000).toISOString() });
		}
		const first = await load("/orders");
		const table = tableOf(first, "orders:page");
		expect(table.rows).toHaveLength(50);
		const next = await act("/orders", "orders:page", { cursor: table.next_cursor });
		expect(rowsOf(next, "orders:page")).toHaveLength(5);
		expect(statsOf(next)[0]).toEqual({ label: "Orders", value: 55 });
	});
});

describe("linked emails", () => {
	it("lists, searches and removes linked addresses", async () => {
		const confirmed = await linkedEmailKey("paid@example.org");
		const pending = await linkedEmailKey("waiting@example.org");
		await host.fixtures.plugin.storage("linked_emails", confirmed, {
			email: "paid@example.org",
			status: "confirmed",
			userId: "user-1",
			requestedBy: "user-1",
			requestedAt: new Date().toISOString(),
			confirmedAt: new Date().toISOString(),
			expiresAt: null,
		});
		await host.fixtures.plugin.storage("linked_emails", pending, {
			email: "waiting@example.org",
			status: "pending",
			userId: null,
			requestedBy: "user-2",
			requestedAt: new Date().toISOString(),
			confirmedAt: null,
			expiresAt: new Date(Date.now() + DAY).toISOString(),
		});
		const all = await load("/linked-emails");
		expect(rowsOf(all, "emails:page")).toHaveLength(2);
		const byEmail = await submit("/linked-emails", "emails:filter", {
			search: "PAID@example.org",
			status: "all",
		});
		expect(rowsOf(byEmail, "emails:page")).toEqual([
			expect.objectContaining({ email: "paid@example.org", status: "confirmed", user: "user-1" }),
		]);
		const byUser = await submit("/linked-emails", "emails:filter", {
			search: "user-1",
			status: "all",
		});
		expect(rowsOf(byUser, "emails:page")).toHaveLength(1);
		const waiting = await submit("/linked-emails", "emails:filter", {
			search: "",
			status: "pending",
		});
		const [row] = rowsOf(waiting, "emails:page");
		expect(row).toMatchObject({ email: "waiting@example.org", user: "user-2 (asked)" });
		const removed = await act("/linked-emails", "emails:remove", buttonValue(row ?? {}, "remove"));
		expect(removed.toast).toEqual({ message: "Removed.", type: "success" });
		expect(rowsOf(removed, "emails:page")).toEqual([]);
		const gone = await act("/linked-emails", "emails:remove", { key: pending, filters: {} });
		expect(gone.toast?.type).toBe("error");
	});
});

describe("webhook log", () => {
	it("filters by provider and state, with attempts and the last error", async () => {
		await event("stripe:evt_1");
		await event("patreon:abc", {
			type: "members:pledge:create",
			state: "ignored",
			note: "A member of another campaign.",
		});
		await event("kofi:m1", {
			type: "Donation",
			state: "received",
			appliedAt: null,
			attempts: 2,
			lastError: "D1 is busy",
		});
		const all = await load("/webhooks");
		expect(rowsOf(all, "webhooks:page")).toHaveLength(3);
		const patreon = await submit("/webhooks", "webhooks:filter", {
			provider: "patreon",
			state: "all",
		});
		expect(rowsOf(patreon, "webhooks:page")).toEqual([
			expect.objectContaining({
				provider: "patreon",
				state: "ignored",
				detail: "A member of another campaign.",
			}),
		]);
		const failing = await submit("/webhooks", "webhooks:filter", {
			provider: "all",
			state: "received",
		});
		expect(rowsOf(failing, "webhooks:page")).toEqual([
			expect.objectContaining({
				provider: "kofi",
				state: "failing",
				attempts: 2,
				detail: "D1 is busy",
			}),
		]);
		const none = await submit("/webhooks", "webhooks:filter", {
			provider: "stripe",
			state: "ignored",
		});
		expect(tableOf(none, "webhooks:page")).toMatchObject({
			rows: [],
			empty_text: "No deliveries match.",
		});
	});
});

describe("dashboard widget", () => {
	it("counts memberships per tier and the known recurring revenue", async () => {
		await host.fixtures.plugin.storage("tiers", "basic", {
			slug: "basic",
			name: "Basic",
			rank: 1,
			description: null,
			refs: ["stripe:price_basic", "stripe:price_basic_year"],
			prices: {
				price_basic: { amount: 500, currency: "usd", interval: "month", intervalCount: 1 },
				price_basic_year: { amount: 6000, currency: "usd", interval: "year", intervalCount: 1 },
			},
			updatedAt: new Date(0).toISOString(),
		});
		await saveTier(host, "gold", 2, ["patreon:4567"]);
		await customer("stripe:cus_A", { email: "a@example.com" });
		await grant("stripe:sub_1", "stripe:cus_A");
		await grant("stripe:sub_2", "stripe:cus_A", { refs: ["stripe:price_basic_year"] });
		await grant("stripe:sub_3", "stripe:cus_A", { cancelAtPeriodEnd: true });
		await grant("stripe:sub_4", "stripe:cus_A", { revokedReason: "refunded" });
		await grant("patreon:m1", "stripe:cus_A", { refs: ["patreon:4567"], kind: "membership" });
		await grant("manual:x.tier-gold", "stripe:cus_A", {
			refs: ["tier:gold"],
			kind: "membership",
			validUntil: "9999-12-31T23:59:59.999Z",
		});
		const widget = (await host.admin.loadWidget("supporters")) as Response;
		expect(statsOf(widget)).toEqual([
			{ label: "Gold", value: 2 },
			{ label: "Basic", value: 3, description: "≈ 10.00 USD a month" },
		]);
		const all = textOf(widget);
		expect(all).toContain("≈ 10.00 USD a month, from the list prices");
		expect(all).toContain("1 renewing membership without a known amount");
		// A new membership shows after counting again.
		await grant("stripe:sub_5", "stripe:cus_A");
		expect(statsOf((await host.admin.loadWidget("supporters")) as Response)[1]?.value).toBe(3);
		const counted = (await host.admin.act("widget:supporters", "widget:refresh")) as Response;
		expect(statsOf(counted)[1]).toEqual({
			label: "Basic",
			value: 4,
			description: "≈ 15.00 USD a month",
		});
	});

	it("says there's no recurring revenue when nothing renews, and when it isn't known", async () => {
		await saveTier(host, "basic", 1, ["stripe:price_basic"]);
		await customer("stripe:cus_A", { email: "a@example.com" });
		await grant("stripe:sub_1", "stripe:cus_A", { cancelAtPeriodEnd: true });
		expect(textOf((await host.admin.loadWidget("supporters")) as Response)).toContain(
			"Recurring revenue: none now (no membership renews)",
		);
		// This one renews, but its price's amount was never read.
		await grant("stripe:sub_2", "stripe:cus_A");
		expect(
			textOf((await host.admin.act("widget:supporters", "widget:refresh")) as Response),
		).toContain("Recurring revenue: not known yet");
	});
});

/**
 * Access granted by hand (`grants/manual`): the access check, the reader's
 * own view, the supporters list, revocation, the end date and the sweep, and
 * account export and deletion all see it. (In this file rather than its own,
 * to keep the number of test files within the pool's one worker per file.)
 */
describe("manual grants", () => {
	let reader: User;

	beforeEach(async () => {
		await saveTier(host, "basic", 1, ["stripe:price_basic"]);
		await saveTier(host, "gold", 2, ["stripe:price_gold"]);
		await host.fixtures.plugin.storage("products", "artbook", {
			slug: "artbook",
			name: "Artbook",
			description: null,
			refs: ["stripe:price_book"],
			updatedAt: new Date(0).toISOString(),
		});
		reader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
	});

	const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

	describe("grants/manual", () => {
		it("grants a tier to a user until an end date", async () => {
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: false });
			const granted = await api.asAdmin("grants/manual", {
				userId: reader.id,
				tier: "gold",
				endsOn: day(30),
				note: "Guest artist",
			});
			expect(granted.body).toEqual({
				ok: true,
				grant: `manual:user-${reader.id}.tier-gold`,
				created: true,
				validUntil: `${day(31)}T00:00:00.000Z`,
			});
			expect(await api.check(reader, "gold")).toEqual({
				allowed: true,
				reason: "ok",
				tiers: ["gold"],
			});
			expect(await api.check(reader, "basic")).toMatchObject({ allowed: true });
			// By user ID only: another account with the same email doesn't get it.
			expect(await api.check({ id: "someone-else", email: reader.email }, "gold")).toMatchObject({
				allowed: false,
			});

			const me = await api.asUser(reader, "access/me");
			expect(me.body).toMatchObject({
				tiers: [{ slug: "gold" }],
				memberships: [
					{
						provider: "manual",
						tiers: [{ slug: "gold", name: "Gold" }],
						active: true,
						status: "manual",
						renews: false,
					},
				],
			});
			const listed = await api.asAdmin("grants/list", { userId: reader.id });
			expect(listed.body.grants).toEqual([
				expect.objectContaining({
					grant: `manual:user-${reader.id}.tier-gold`,
					refs: ["tier:gold"],
					status: "active",
				}),
			]);
		});

		it("grants a product to an email address, with no end", async () => {
			const granted = await api.asAdmin("grants/manual", {
				email: "Reader@Example.com",
				product: "artbook",
			});
			expect(granted.body).toMatchObject({ ok: true, created: true, validUntil: null });
			const product = await api.asAdmin("access/check", {
				userId: reader.id,
				email: reader.email,
				product: "artbook",
			});
			expect(product.body).toMatchObject({ allowed: true, reason: "ok" });
			// Any account that proves the address gets it; none without it.
			const other = await api.asAdmin("access/check", {
				userId: "x",
				email: null,
				product: "artbook",
			});
			expect(other.body).toMatchObject({ allowed: false, reason: "no-product" });
			const me = await api.asUser(reader, "access/me");
			expect(me.body).toMatchObject({ products: [{ slug: "artbook" }] });
			const [stored] = await host.inspect.storage.list("grants");
			expect(stored?.data).toMatchObject({ validUntil: NO_END, periodEnd: null, kind: "product" });
		});

		it("refuses bad input", async () => {
			for (const [input, error] of [
				[{ tier: "gold" }, "no-reader"],
				[{ userId: "a b", tier: "gold" }, "invalid-user"],
				[{ email: "x", tier: "gold" }, "invalid-email"],
				[{ userId: reader.id }, "no-item"],
				[{ userId: reader.id, tier: "platinum" }, "unknown-tier"],
				[{ userId: reader.id, product: "poster" }, "unknown-product"],
				[{ userId: reader.id, tier: "gold", endsOn: day(-1) }, "invalid-end-date"],
			] as const) {
				expect((await api.asAdmin("grants/manual", input)).body, JSON.stringify(input)).toEqual({
					ok: false,
					error,
				});
			}
			expect(await host.inspect.storage.list("grants")).toEqual([]);
			const asReader = await api.asUser(reader, "grants/manual", {
				userId: reader.id,
				tier: "gold",
			});
			expect(asReader.status).toBe(403);
		});

		it("shows the reader when a revoked grant ended, not its original end", async () => {
			await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold", endsOn: day(30) });
			const key = `manual:user-${reader.id}.tier-gold`;
			const before = Date.now();
			await api.asAdmin("grants/revoke", { grant: key });
			const membership = async () => {
				const me = await api.asUser(reader, "access/me");
				return (me.body.memberships as Array<{ active: boolean; validUntil: string | null }>)[0];
			};
			const revoked = await membership();
			expect(revoked?.active).toBe(false);
			expect(Date.parse(revoked?.validUntil ?? "")).toBeGreaterThanOrEqual(before);
			expect(Date.parse(revoked?.validUntil ?? "")).toBeLessThanOrEqual(Date.now());
			// It had ended before it was revoked: that end stays.
			const stored = await host.inspect.storage.get<Record<string, unknown>>("grants", key);
			const ended = new Date(Date.now() - 2 * DAY).toISOString();
			await host.fixtures.plugin.storage("grants", key, { ...stored, validUntil: ended });
			expect((await membership())?.validUntil).toBe(ended);
			// Revoked at an unknown time, with an end still to come: no date.
			await host.fixtures.plugin.storage("grants", key, { ...stored, revokedAt: null });
			expect(await membership()).toMatchObject({ active: false, validUntil: null });
		});

		it("replaces an earlier grant of the same thing, revocation included", async () => {
			await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold", endsOn: day(5) });
			const key = `manual:user-${reader.id}.tier-gold`;
			await api.asAdmin("grants/revoke", { grant: key, reason: "mistake" });
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: false });
			await api.asAdmin("grants/clear-revocation", { grant: key });
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: true });
			await api.asAdmin("grants/revoke", { grant: key });
			const again = await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold" });
			expect(again.body).toMatchObject({ ok: true, created: false, validUntil: null });
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: true });
			expect(await host.inspect.storage.list("grants")).toHaveLength(1);
		});

		it("ends on its end date, and the sweep marks it ended", async () => {
			await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold", endsOn: day(1) });
			const key = `manual:user-${reader.id}.tier-gold`;
			const stored = await host.inspect.storage.get<Record<string, unknown>>("grants", key);
			// The end date passes.
			await host.fixtures.plugin.storage("grants", key, {
				...stored,
				validUntil: new Date(Date.now() - 1000).toISOString(),
			});
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: false, reason: "no-tier" });
			await runCron(host, "sweep");
			expect(await host.inspect.storage.get("grants", key)).toMatchObject({ status: "ended" });
		});
	});

	describe("manual grants elsewhere", () => {
		it("are listed by supporters/list, by user and by email", async () => {
			await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold" });
			await api.asAdmin("grants/manual", {
				email: "fan@example.com",
				tier: "basic",
				endsOn: day(3),
			});
			const gold = await api.asAdmin("supporters/list", { tier: "gold" });
			// A grant by user ID has no address of its own: the account's email is read
			// live (users:read), so supporter emails reach the reader (fact P87).
			expect(gold.body).toEqual({
				ok: true,
				supporters: [{ userId: reader.id, email: reader.email, tiers: ["gold"] }],
				cursor: null,
			});
			const any = await api.asAdmin("supporters/list", {});
			expect((any.body.supporters as unknown[]).length).toBe(2);
			expect(any.body.supporters).toContainEqual({
				userId: null,
				email: "fan@example.com",
				tiers: ["basic"],
			});
		});

		it("are exported and purged with the reader's account", async () => {
			await api.asAdmin("grants/manual", { userId: reader.id, tier: "gold", note: "Comp" });
			await api.asAdmin("grants/manual", { email: reader.email, product: "artbook" });
			const exported = await api.asAdmin("account/export", {
				userId: reader.id,
				email: reader.email,
			});
			expect(exported.body).toMatchObject({
				ok: true,
				data: {
					customers: expect.arrayContaining([
						expect.objectContaining({
							provider: "manual",
							customerId: `user-${reader.id}`,
							linkedToAccount: true,
						}),
						expect.objectContaining({
							provider: "manual",
							customerId: await manualCustomerId({ userId: null, email: reader.email }),
							email: reader.email,
						}),
					]),
					memberships: expect.arrayContaining([
						expect.objectContaining({
							provider: "manual",
							refs: ["tier:gold"],
							note: "Comp",
							validUntil: null,
						}),
						expect.objectContaining({
							provider: "manual",
							refs: ["product:artbook"],
							kind: "product",
						}),
					]),
				},
			});
			const purged = await api.asAdmin("account/purge", { userId: reader.id, email: reader.email });
			expect(purged.body).toMatchObject({
				ok: true,
				cancelled: 0,
				deleted: { customers: 2, grants: 2 },
			});
			expect(await host.inspect.storage.list("grants")).toEqual([]);
			expect(await api.check(reader, "gold")).toMatchObject({ allowed: false });
			const twice = await api.asAdmin("account/purge", { userId: reader.id, email: reader.email });
			expect(twice.body).toMatchObject({ ok: true, deleted: { customers: 0, grants: 0 } });
		});
	});
});
