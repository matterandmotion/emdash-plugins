import type { PluginContext } from "emdash/plugin";
import { describe, expect, it } from "vitest";
import { linkedEmailKey } from "../src/links.js";
import { pastedFingerprint, sealPair } from "../src/patreon-auth.js";
import { blankConnection, CONNECTION_KEY } from "../src/patreon-record.js";
import { campaignsUrl, PATREON_TOKEN_URL } from "../src/providers/patreon.js";
import { priceUrl } from "../src/providers/stripe.js";
import { runStats } from "../src/stats.js";
import { encodeCursor } from "../src/ui.js";
import {
	countingContext,
	DAY,
	type Doc,
	LIMIT,
	type Options,
	responses,
	run,
	USER,
	worst,
} from "./counting.js";
import { RENEWAL, RENEWAL_SETTINGS, renewedPair, tokenAnswer } from "./patreon-samples.js";

/**
 * Bridge calls of every admin page render and action, and of the counting
 * runs behind the dashboard widget, on a site with a lot in it: 1,200
 * current memberships, 1,100 orders, 60 webhook events and 60 linked
 * emails. Counted normally and contended (see `counting.ts`); each must stay
 * under 30.
 */

const ADMIN = { id: "admin-1", email: "admin@example.com", name: null, role: 50 };
const PATREON = {
	patreonAccessToken: "creatorToken_budget123",
	patreonWebhookSecret: "pw_budgetSecret1",
	patreonCampaignId: "12345",
};

function campaigns() {
	return {
		data: [
			{
				type: "campaign",
				id: "12345",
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
	};
}

function price(id: string) {
	return {
		id,
		object: "price",
		type: "recurring",
		active: true,
		currency: "usd",
		unit_amount: 500,
		recurring: { interval: "month", interval_count: 1 },
	};
}

const PRICE_IDS = Array.from({ length: 20 }, (_, i) => `price_new${i}`);

function grantDoc(key: string, customer: string, overrides: Doc = {}): Doc {
	const [provider, ...rest] = key.split(":");
	return {
		provider,
		kind: "subscription",
		sourceId: rest.join(":"),
		customer,
		refs: ["stripe:price_basic"],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(Date.now() + 20 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		createdAt: new Date(Date.now() - DAY).toISOString(),
		updatedAt: "x",
		...overrides,
	};
}

/** A busy site. */
async function busy(options: Options = {}, extra: { stats?: boolean } = {}) {
	const world = countingContext({
		...options,
		settings: { ...PATREON, ...options.settings },
		responses:
			options.responses ??
			responses([
				[campaignsUrl(), campaigns()],
				...PRICE_IDS.map((id): [string, unknown] => [priceUrl(id), price(id)]),
			]),
	});
	world.seed("tiers", "basic", {
		slug: "basic",
		name: "Basic",
		rank: 1,
		description: null,
		refs: ["stripe:price_basic"],
		prices: { price_basic: { amount: 500, currency: "usd", interval: "month", intervalCount: 1 } },
		updatedAt: "x",
	});
	world.seed("tiers", "gold", {
		slug: "gold",
		name: "Gold",
		rank: 2,
		description: null,
		refs: ["stripe:price_gold", "patreon:4567"],
		updatedAt: "x",
	});
	world.seed("products", "artbook", {
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["stripe:price_book"],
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
	world.seed("grants", "stripe:sub_A", grantDoc("stripe:sub_A", "stripe:cus_A"));
	world.seed(
		"grants",
		"stripe:sub_R",
		grantDoc("stripe:sub_R", "stripe:cus_A", { revokedReason: "refunded", revokedAt: "x" }),
	);
	for (let i = 0; i < 1200; i++) {
		world.seed("customers", `stripe:cus_${i}`, {
			provider: "stripe",
			providerId: `cus_${i}`,
			email: `s${i}@example.com`,
			userId: null,
			createdAt: "x",
			updatedAt: "x",
		});
		world.seed("grants", `stripe:sub_${i}`, grantDoc(`stripe:sub_${i}`, `stripe:cus_${i}`));
	}
	for (let i = 0; i < 1100; i++) {
		world.seed("orders", `stripe:pi_${i}`, {
			provider: "stripe",
			paymentId: `pi_${i}`,
			kind: i % 2 ? "tip" : "product",
			amount: 500,
			currency: "usd",
			status: "paid",
			amountRefunded: 0,
			refs: i % 2 ? [] : ["stripe:price_book"],
			customer: i < 20 ? "stripe:cus_A" : null,
			userId: null,
			email: USER.email,
			visibility: "private",
			name: null,
			message: null,
			paidAt: new Date(Date.now() - i * 60_000).toISOString(),
			createdAt: "x",
			updatedAt: "x",
		});
	}
	for (let i = 0; i < 60; i++) {
		world.seed("events", `stripe:evt_${i}`, {
			provider: i % 3 === 0 ? "patreon" : "stripe",
			eventId: `evt_${i}`,
			type: "customer.subscription.updated",
			state: i % 5 === 0 ? "received" : "applied",
			receivedAt: new Date(Date.now() - i * 1000).toISOString(),
			appliedAt: null,
			attempts: 2,
			object: "sub_A",
			note: null,
			lastError: i % 5 === 0 ? "Stripe: down" : null,
		});
		world.seed("linked_emails", await linkedEmailKey(`l${i}@example.org`), {
			email: `l${i}@example.org`,
			status: i % 2 ? "confirmed" : "pending",
			userId: i % 2 ? USER.id : null,
			requestedBy: USER.id,
			requestedAt: "x",
			confirmedAt: null,
			expiresAt: null,
		});
	}
	if (extra.stats) {
		await runStats(world.ctx, "fresh");
		while ((await world.ctx.kv.get<{ pass: unknown }>("state:supporter-stats"))?.pass) {
			await runStats(world.ctx, "continue");
		}
	}
	return world;
}

type World = Awaited<ReturnType<typeof busy>>;

/** One admin interaction as EmDash's admin sends it; fails on an error page. */
async function admin(world: World, interaction: Record<string, unknown>) {
	const out = await run(world, "admin", interaction, { user: ADMIN });
	const text = JSON.stringify(out.result);
	expect(text, JSON.stringify(interaction)).not.toContain("Something went wrong");
	expect(text).not.toContain("This page doesn't exist");
	return out;
}

const load = (page: string) => ({ type: "page_load", page });
const act = (page: string, action: string, value?: unknown) => ({
	type: "block_action",
	page,
	action_id: action,
	...(value === undefined ? {} : { value }),
});
const submit = (
	page: string,
	action: string,
	values: Record<string, unknown>,
	blockId?: string,
) => ({
	type: "form_submit",
	page,
	action_id: action,
	values,
	...(blockId ? { block_id: blockId } : {}),
});

const counts: Record<string, number> = {};

async function count(
	name: string,
	interaction: Record<string, unknown>,
	extra: {
		stats?: boolean;
		settings?: Record<string, unknown>;
		toast?: "success" | "error" | "info";
	} = {},
) {
	counts[name] = await worst(async (options) => {
		const out = await admin(
			await busy({ ...options, ...(extra.settings ? { settings: extra.settings } : {}) }, extra),
			interaction,
		);
		// Contended runs only measure calls: an `updateIf` that "loses" there
		// (revoking, say) can't lose on a real site, where it only needs the document.
		const toast = (out.result as { toast?: { type: string } }).toast;
		if (!options.contended) expect(toast?.type, name).toBe(extra.toast);
		return out;
	});
}

describe("bridge calls of the admin pages stay under 30", () => {
	it("page loads", async () => {
		for (const page of [
			"/overview",
			"/tiers",
			"/products",
			"/supporters",
			"/orders",
			"/linked-emails",
			"/webhooks",
		]) {
			await count(`load ${page}`, load(page));
		}
	});

	it("overview actions", async () => {
		await count("overview:campaigns", act("/overview", "overview:campaigns"));
		await count("overview:sync", act("/overview", "overview:sync"), { toast: "success" });
	});

	it("tiers", async () => {
		await count("tiers:new (Patreon picker)", act("/tiers", "tiers:new"));
		await count("tiers:edit", act("/tiers", "tiers:edit", "gold"));
		await count(
			"tiers:save (20 new prices)",
			submit(
				"/tiers",
				"tiers:save",
				{ name: "Silver", rank: 3, stripePrices: PRICE_IDS.join(", "), patreonTiers: [] },
				"tier-form:new:abc",
			),
			{ toast: "info" },
		);
		await count(
			"tiers:save (invalid)",
			submit("/tiers", "tiers:save", { name: "Silver", rank: 0.5 }, "tier-form:edit:gold:abc"),
			{ toast: "error" },
		);
		await count("tiers:delete", act("/tiers", "tiers:delete", "gold"), { toast: "success" });
	});

	it("products", async () => {
		await count("products:new", act("/products", "products:new"));
		await count("products:edit", act("/products", "products:edit", "artbook"));
		await count(
			"products:save",
			submit(
				"/products",
				"products:save",
				{ name: "Poster", stripePrices: "price_poster", kofiShopItems: "abc123" },
				"product-form:new:abc",
			),
			{ toast: "success" },
		);
		await count(
			"products:save (invalid)",
			submit(
				"/products",
				"products:save",
				{ name: "Poster", stripePrices: "price_basic" },
				"product-form:new:abc",
			),
			{ toast: "error" },
		);
		await count("products:delete", act("/products", "products:delete", "artbook"), {
			toast: "success",
		});
	});

	it("supporters", async () => {
		const filters = { provider: "all", status: "current", tier: "all" };
		await count(
			"supporters:filter (gold: few match)",
			submit("/supporters", "supporters:filter", { ...filters, tier: "gold" }),
		);
		await count(
			"supporters:filter (revoked)",
			submit("/supporters", "supporters:filter", { ...filters, status: "revoked" }),
		);
		await count(
			"supporters:page",
			act("/supporters", "supporters:page", { cursor: encodeCursor(filters, "100") }),
		);
		await count(
			"supporters:open",
			act("/supporters", "supporters:open", { customer: "stripe:cus_A", back: filters }),
		);
		await count("supporters:back", act("/supporters", "supporters:back", filters));
		const grant = { who: USER.id, item: "tier:gold", endsOn: "2099-01-01", note: "Comp" };
		await count(
			"supporters:grant (from a reader)",
			submit("/supporters", "supporters:grant", grant, "grant-form:detail:stripe:cus_A:abc"),
			{ toast: "success" },
		);
		await count(
			"supporters:grant (from the list, by email)",
			submit(
				"/supporters",
				"supporters:grant",
				{ ...grant, who: "fan@example.com" },
				"grant-form:list:abc",
			),
			{ toast: "success" },
		);
		await count(
			"supporters:grant (invalid)",
			submit(
				"/supporters",
				"supporters:grant",
				{ ...grant, endsOn: "2001-01-01" },
				"grant-form:detail:stripe:cus_A:abc",
			),
			{ toast: "error" },
		);
		await count(
			"supporters:revoke",
			act("/supporters", "supporters:revoke", {
				grant: "stripe:sub_A",
				customer: "stripe:cus_A",
				back: filters,
			}),
			{ toast: "success" },
		);
		await count(
			"supporters:clear",
			act("/supporters", "supporters:clear", {
				grant: "stripe:sub_R",
				customer: "stripe:cus_A",
				back: filters,
			}),
			{ toast: "success" },
		);
	});

	it("orders, linked emails and the webhook log", async () => {
		await count(
			"orders:filter",
			submit("/orders", "orders:filter", { kind: "tip", status: "paid" }),
		);
		await count(
			"orders:page",
			act("/orders", "orders:page", { cursor: encodeCursor({ kind: "all", status: "all" }, "50") }),
		);
		await count(
			"emails:filter (email)",
			submit("/linked-emails", "emails:filter", { search: "l1@example.org", status: "all" }),
		);
		await count(
			"emails:filter (user)",
			submit("/linked-emails", "emails:filter", { search: USER.id, status: "confirmed" }),
		);
		await count(
			"emails:page",
			act("/linked-emails", "emails:page", {
				cursor: encodeCursor({ status: "all", search: "" }, "50"),
			}),
		);
		const key = await linkedEmailKey("l1@example.org");
		await count(
			"emails:remove",
			act("/linked-emails", "emails:remove", { key, filters: { status: "all" } }),
			{ toast: "success" },
		);
		await count(
			"webhooks:filter",
			submit("/webhooks", "webhooks:filter", { provider: "stripe", state: "received" }),
		);
		await count(
			"webhooks:page",
			act("/webhooks", "webhooks:page", {
				cursor: encodeCursor({ provider: "all", state: "all" }, "50"),
			}),
		);
	});

	it("the dashboard widget and its counting runs", async () => {
		await count("widget (first load counts)", load("widget:supporters"));
		await count("widget (counted)", load("widget:supporters"), { stats: true });
		await count("widget:refresh", act("widget:supporters", "widget:refresh"), { stats: true });
		const cron = async (mode: "hourly" | "continue", options: Options) => {
			const world = await busy(options);
			if (mode === "continue") await runStats(world.ctx, "fresh");
			world.counter.calls = 0;
			const state = await runStats(world.ctx as PluginContext, mode);
			expect(state.pass ?? state.snapshot).not.toBeNull();
			return { calls: world.counter.calls };
		};
		counts["cron stats (hourly)"] = await worst((options) => cron("hourly", options));
		counts["cron stats-next"] = await worst((options) => cron("continue", options));
		// Grants/manual (the JSON route).
		counts["grants/manual"] = await worst(async (options) =>
			run(await busy(options), "grants/manual", { userId: USER.id, tier: "gold" }, { user: ADMIN }),
		);
	});

	it("Patreon token renewal: the overview, Renew now, and the widget while broken", async () => {
		const settings = { ...PATREON, ...RENEWAL_SETTINGS };
		const answers = () =>
			responses([
				[campaignsUrl(), campaigns()],
				[PATREON_TOKEN_URL, tokenAnswer(2)],
			]);
		const renewal = async (
			name: string,
			interaction: Record<string, unknown>,
			record: Doc | null,
			toast?: string,
		) => {
			counts[name] = await worst(async (options) => {
				const world = await busy({ ...options, settings, responses: answers() });
				if (record) world.seed("connections", CONNECTION_KEY, record);
				const out = await admin(world, interaction);
				const shown = (out.result as { toast?: { type: string } }).toast;
				if (!options.contended) expect(shown?.type, name).toBe(toast);
				return out;
			});
		};
		const stamp = new Date(Date.now() - DAY).toISOString();
		const renewed = {
			...blankConnection(stamp),
			sealed: await sealPair(RENEWAL, renewedPair(1)),
			pasted: await pastedFingerprint(RENEWAL),
			expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
			revision: 3,
			refreshedAt: stamp,
			attemptedAt: stamp,
		} as unknown as Doc;
		const broken = {
			...renewed,
			state: "needs_reconnect",
			brokenAt: stamp,
			breakCause: "reconnect",
			holdUntil: new Date(Date.now() + 13 * DAY).toISOString(),
		} as Doc;
		await renewal("load /overview (import and renewal)", load("/overview"), null);
		await renewal("overview:renew", act("/overview", "overview:renew"), renewed, "success");
		await renewal(
			"overview:renew (import first)",
			act("/overview", "overview:renew"),
			null,
			"success",
		);
		await renewal("load /overview (needs reconnecting)", load("/overview"), broken);
		await renewal("widget (needs reconnecting)", load("widget:supporters"), broken);
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts).length).toBeGreaterThanOrEqual(45);
		for (const [name, calls] of Object.entries(counts)) {
			expect(calls, name).toBeLessThan(LIMIT);
		}
	});
});
