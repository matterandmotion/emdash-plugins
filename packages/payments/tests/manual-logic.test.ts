import { describe, expect, it } from "vitest";
import { decideAccess, decideProduct, isActive, productsOf, tiersOf } from "../src/access.js";
import type { Grant } from "../src/ledger.js";
import { manualCustomerId, NO_END, parseEndDate, parseManualGrant } from "../src/manual.js";
import { parseGrantKey } from "../src/orders.js";
import type { Product } from "../src/products.js";
import { readPrice } from "../src/providers/stripe.js";
import { addGrant, monthlyAmount, type StatsFigures } from "../src/stats.js";
import type { Tier } from "../src/tiers.js";
import {
	decodeCursor,
	encodeCursor,
	freshId,
	idPrefix,
	money,
	parseInteraction,
	when,
} from "../src/ui.js";

const NOW = new Date("2026-12-05T10:00:00.000Z");

const tiers: Tier[] = [
	{
		slug: "gold",
		name: "Gold",
		rank: 2,
		description: null,
		refs: ["stripe:price_gold"],
		updatedAt: "x",
	},
	{
		slug: "basic",
		name: "Basic",
		rank: 1,
		description: null,
		refs: ["stripe:price_basic"],
		updatedAt: "x",
	},
];
const products: Product[] = [
	{
		slug: "artbook",
		name: "Artbook",
		description: null,
		refs: ["stripe:price_book"],
		updatedAt: "x",
	},
];

function manualGrant(refs: string[], validUntil: string | null, extra: Partial<Grant> = {}): Grant {
	return {
		provider: "manual",
		kind: "membership",
		sourceId: "user-u1.tier-gold",
		customer: "manual:user-u1",
		refs,
		status: "active",
		providerStatus: "manual",
		validUntil,
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		createdAt: "x",
		updatedAt: "x",
		...extra,
	};
}

describe("manual grants", () => {
	it("read end dates as the end of that day, UTC, today or later", () => {
		expect(parseEndDate("2026-12-05", NOW)).toEqual({
			ok: true,
			validUntil: "2026-12-06T00:00:00.000Z",
		});
		expect(parseEndDate(" 2027-01-31 ", NOW)).toEqual({
			ok: true,
			validUntil: "2027-02-01T00:00:00.000Z",
		});
		expect(parseEndDate("", NOW)).toEqual({ ok: true, validUntil: null });
		expect(parseEndDate(undefined, NOW)).toEqual({ ok: true, validUntil: null });
		for (const bad of [
			"2026-12-04",
			"2027-02-30",
			"2026-13-01",
			"05/12/2026",
			"tomorrow",
			20261205,
		]) {
			expect(parseEndDate(bad, NOW), String(bad)).toEqual({ ok: false });
		}
	});

	it("take one reader and one tier or product that exist", () => {
		const parse = (input: Record<string, unknown>) => parseManualGrant(input, tiers, products, NOW);
		expect(
			parse({ userId: "01ABC", tier: "gold", endsOn: "2026-12-31", note: "  Guest\n artist " }),
		).toEqual({
			ok: true,
			grant: {
				reader: { userId: "01ABC", email: null },
				item: { kind: "tier", slug: "gold" },
				validUntil: "2027-01-01T00:00:00.000Z",
				note: "Guest artist",
			},
		});
		expect(parse({ email: " Fan@Example.com ", product: "artbook" })).toMatchObject({
			ok: true,
			grant: {
				reader: { userId: null, email: "fan@example.com" },
				item: { kind: "product" },
				validUntil: null,
			},
		});
		expect(parse({ tier: "gold" })).toEqual({ ok: false, error: "no-reader" });
		expect(parse({ userId: "u", email: "a@example.com", tier: "gold" })).toEqual({
			ok: false,
			error: "no-reader",
		});
		expect(parse({ userId: "a b", tier: "gold" })).toEqual({ ok: false, error: "invalid-user" });
		expect(parse({ email: "nope", tier: "gold" })).toEqual({ ok: false, error: "invalid-email" });
		expect(parse({ userId: "u" })).toEqual({ ok: false, error: "no-item" });
		expect(parse({ userId: "u", tier: "gold", product: "artbook" })).toEqual({
			ok: false,
			error: "no-item",
		});
		expect(parse({ userId: "u", tier: "platinum" })).toEqual({ ok: false, error: "unknown-tier" });
		expect(parse({ userId: "u", product: "poster" })).toEqual({
			ok: false,
			error: "unknown-product",
		});
		expect(parse({ userId: "u", tier: "gold", endsOn: "2020-01-01" })).toEqual({
			ok: false,
			error: "invalid-end-date",
		});
		const long = parse({ userId: "u", tier: "gold", note: "x".repeat(500) });
		expect(long.ok && long.grant.note?.length).toBe(200);
	});

	it("key customers by user or by a hash of the email", async () => {
		expect(await manualCustomerId({ userId: "01ABC", email: null })).toBe("user-01ABC");
		const byEmail = await manualCustomerId({ userId: null, email: "fan@example.com" });
		expect(byEmail).toMatch(/^email-[0-9a-f]{32}$/);
		expect(parseGrantKey(`manual:${byEmail}.tier-gold`)).toBe(`manual:${byEmail}.tier-gold`);
		expect(parseGrantKey("manual:user-01ABC.product-artbook")).toBe(
			"manual:user-01ABC.product-artbook",
		);
	});

	it("give the tier or product they name, until their end", () => {
		const gold = manualGrant(["tier:gold"], "2026-12-06T00:00:00.000Z");
		expect(tiersOf(gold, tiers).map((tier) => tier.slug)).toEqual(["gold"]);
		expect(productsOf(gold, products)).toEqual([]);
		expect(decideAccess([gold], tiers, "basic", NOW)).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["gold"],
		});
		expect(decideAccess([gold], tiers, "gold", new Date("2026-12-05T23:59:59.999Z")).allowed).toBe(
			true,
		);
		expect(decideAccess([gold], tiers, "gold", new Date("2026-12-06T00:00:00.000Z"))).toEqual({
			allowed: false,
			reason: "no-tier",
			tiers: [],
		});
		const forever = manualGrant(["tier:basic"], NO_END);
		expect(isActive(forever, new Date("2100-01-01T00:00:00.000Z"))).toBe(true);
		expect(decideAccess([forever], tiers, "gold", NOW).allowed).toBe(false);
		const book = manualGrant(["product:artbook"], NO_END, { kind: "product" });
		expect(decideProduct([book], products, tiers, "artbook", NOW)).toMatchObject({ allowed: true });
		expect(decideAccess([book], tiers, null, NOW).allowed).toBe(false);
		const revoked = manualGrant(["tier:gold"], NO_END, { revokedReason: "revoked by an admin" });
		expect(decideAccess([revoked], tiers, "basic", NOW).allowed).toBe(false);
		// A deleted tier's manual grants give nothing, and count again if it comes back.
		expect(decideAccess([manualGrant(["tier:gone"], NO_END)], tiers, null, NOW).allowed).toBe(
			false,
		);
	});
});

describe("supporter figures", () => {
	it("normalise prices to a month", () => {
		const price = (
			amount: number | null,
			interval: "day" | "week" | "month" | "year",
			intervalCount = 1,
		) => ({
			amount,
			currency: "usd",
			interval,
			intervalCount,
		});
		expect(monthlyAmount(price(500, "month"))).toBe(500);
		expect(monthlyAmount(price(6000, "year"))).toBe(500);
		expect(monthlyAmount(price(1500, "month", 3))).toBe(500);
		expect(monthlyAmount(price(100, "week"))).toBeCloseTo(434.82, 1);
		expect(monthlyAmount(price(null, "month"))).toBeNull();
		expect(monthlyAmount(undefined)).toBeNull();
	});

	it("count active memberships per tier and the renewing ones' prices", () => {
		const priced: Tier[] = [
			{
				...(tiers[1] as Tier),
				prices: {
					price_basic: { amount: 500, currency: "usd", interval: "month", intervalCount: 1 },
				},
			},
		];
		const figures: StatsFigures = { tiers: {}, memberships: 0, scanned: 0 };
		const sub = (extra: Partial<Grant> = {}): Grant =>
			manualGrant(["stripe:price_basic"], "2027-01-01T00:00:00.000Z", {
				provider: "stripe",
				kind: "subscription",
				...extra,
			});
		addGrant(figures, sub(), priced, NOW);
		addGrant(figures, sub({ cancelAtPeriodEnd: true }), priced, NOW);
		addGrant(figures, sub({ revokedReason: "refunded" }), priced, NOW);
		addGrant(figures, sub({ validUntil: "2026-01-01T00:00:00.000Z" }), priced, NOW);
		addGrant(figures, sub({ refs: ["stripe:price_other"] }), priced, NOW);
		addGrant(figures, manualGrant(["tier:basic"], NO_END), priced, NOW);
		expect(figures).toEqual({
			scanned: 6,
			memberships: 3,
			tiers: { basic: { memberships: 3, renewing: 1, monthly: { usd: 500 }, unpriced: 0 } },
		});
	});
});

describe("Stripe prices", () => {
	it("read the amount and interval", () => {
		expect(
			readPrice({
				id: "price_1",
				object: "price",
				type: "recurring",
				active: true,
				currency: "EUR",
				unit_amount: 900,
				recurring: { interval: "month", interval_count: 3 },
			}),
		).toEqual({
			id: "price_1",
			type: "recurring",
			active: true,
			amount: 900,
			currency: "eur",
			interval: "month",
			intervalCount: 3,
		});
		expect(
			readPrice({ id: "price_2", type: "one_time", unit_amount: null, recurring: null }),
		).toMatchObject({
			type: "one_time",
			amount: null,
			interval: null,
			intervalCount: null,
		});
		expect(readPrice({ id: "prod_1", type: "recurring" })).toBeNull();
		expect(readPrice(null)).toBeNull();
	});
});

describe("Block Kit helpers", () => {
	it("parse interactions and refuse anything else", () => {
		expect(parseInteraction({ type: "page_load", page: "/tiers" })).toEqual({
			type: "page_load",
			page: "/tiers",
		});
		expect(
			parseInteraction({
				type: "block_action",
				page: "/tiers",
				action_id: "tiers:edit",
				value: "gold",
			}),
		).toEqual({
			type: "block_action",
			page: "/tiers",
			action: "tiers:edit",
			blockId: null,
			value: "gold",
		});
		expect(
			parseInteraction({
				type: "form_submit",
				page: "/tiers",
				action_id: "tiers:save",
				block_id: "f:1",
				values: "x",
			}),
		).toEqual({
			type: "form_submit",
			page: "/tiers",
			action: "tiers:save",
			blockId: "f:1",
			values: {},
		});
		for (const bad of [
			null,
			"page_load",
			{},
			{ type: "page_load" },
			{ type: "block_action", page: "/x" },
			{ type: "other", page: "/x" },
		]) {
			expect(parseInteraction(bad)).toBeNull();
		}
	});

	it("round-trip cursors with their filters and make fresh form IDs", () => {
		const cursor = encodeCursor({ provider: "stripe", status: "current" }, "abc");
		expect(decodeCursor({ cursor }, ["provider", "status", "tier"])).toEqual({
			filters: { provider: "stripe", status: "current" },
			cursor: "abc",
		});
		expect(decodeCursor("not json", ["provider"])).toBeNull();
		expect(decodeCursor({ cursor: JSON.stringify({ f: {}, c: 1 }) }, ["provider"])).toBeNull();
		const id = freshId("tier-form:edit:gold");
		expect(id).not.toBe(freshId("tier-form:edit:gold"));
		expect(idPrefix(id)).toBe("tier-form:edit:gold");
	});

	it("format money and times", () => {
		expect(money(1234, "usd")).toBe("12.34 USD");
		expect(money(500, "jpy")).toBe("500 JPY");
		expect(money(123456789, "eur")).toBe("1,234,567.89 EUR");
		expect(when("2026-12-05T14:03:59.000Z")).toBe("2026-12-05 14:03 UTC");
		expect(when(NO_END)).toBe("no end");
		expect(when(null)).toBe("");
	});
});
