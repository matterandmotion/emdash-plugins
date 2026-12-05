import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkedEmailKey } from "../src/links.js";
import { createHost, routes, saveTier, type User } from "./host.js";

/**
 * `supporters/list` (hub-only), readers' opt-outs (`emails/preferences`) and
 * the checkout options, through EmDash's runtime. Memberships are stored as
 * fixtures, the way the webhooks write them.
 */

let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
const DAY = 86_400_000;

beforeEach(async () => {
	host = await createHost({ patreon: false });
	api = routes(host);
	await saveTier(host, "supporter", 1, ["stripe:price_basic"]);
	await saveTier(host, "patron", 2, ["stripe:price_plus"]);
});

afterEach(async () => {
	await host.dispose();
});

/** A supporter: a customer and an active (or ended) membership. */
async function supporter(
	n: number,
	options: {
		price?: string;
		email?: string | null;
		userId?: string | null;
		ended?: boolean;
		revoked?: boolean;
	} = {},
) {
	const customer = `stripe:cus_${n}`;
	await host.fixtures.plugin.storage("customers", customer, {
		provider: "stripe",
		providerId: `cus_${n}`,
		email: options.email === undefined ? `s${n}@example.com` : options.email,
		userId: options.userId ?? null,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
	});
	await host.fixtures.plugin.storage("grants", `stripe:sub_${n}`, {
		provider: "stripe",
		kind: "subscription",
		sourceId: `sub_${n}`,
		customer,
		refs: [`stripe:${options.price ?? "price_basic"}`],
		status: options.ended ? "ended" : "active",
		providerStatus: "active",
		validUntil: new Date(Date.now() + (options.ended ? -DAY : 20 * DAY)).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		...(options.revoked ? { revokedReason: "refunded", revokedAt: new Date().toISOString() } : {}),
		createdAt: new Date(n * 1000).toISOString(),
		updatedAt: new Date(0).toISOString(),
	});
}

type Page = {
	ok: boolean;
	supporters: Array<{ userId: string | null; email: string | null; tiers: string[] }>;
	cursor: string | null;
	error?: string;
};

async function list(body: Record<string, unknown> = {}) {
	return (await api.asAdmin("supporters/list", body)).body as Page;
}

describe("supporters/list", () => {
	it("pages through current holders of a tier or a higher one", async () => {
		for (let i = 1; i <= 120; i++) {
			await supporter(i, { price: i % 3 === 0 ? "price_plus" : "price_basic" });
		}
		await supporter(500, { ended: true });
		await supporter(501, { revoked: true });

		// Pages of 50 memberships (D1 allows about 100 bound parameters a query).
		const pages: Page[] = [await list({ tier: "supporter" })];
		while (pages.at(-1)?.cursor) {
			pages.push(await list({ tier: "supporter", cursor: pages.at(-1)?.cursor }));
		}
		// 121 active memberships (one revoked, so left out): three pages.
		expect(pages).toHaveLength(3);
		expect(pages.every((page) => page.supporters.length <= 50)).toBe(true);
		expect(pages.every((page) => page.ok)).toBe(true);
		const emails = pages.flatMap((page) => page.supporters.map((entry) => entry.email));
		expect(new Set(emails).size).toBe(120);
		expect(emails).not.toContain("s500@example.com");
		expect(emails).not.toContain("s501@example.com");

		// Patrons only: rank 2 and up.
		const patrons: Page["supporters"] = [];
		let cursor: string | null = null;
		do {
			const page: Page = await list({ tier: "patron", ...(cursor ? { cursor } : {}) });
			patrons.push(...page.supporters);
			cursor = page.cursor;
		} while (cursor);
		expect(patrons).toHaveLength(40);
		expect(patrons).toContainEqual({ userId: null, email: "s3@example.com", tiers: ["patron"] });

		expect(await list({ tier: "gold" })).toEqual({ ok: false, error: "unknown-tier" });
	});

	it("names the user behind a linked email, and leaves out readers who opted out", async () => {
		const linkedReader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
		const optedOut = (await host.fixtures.user({
			email: "quiet@example.com",
			role: "subscriber",
		})) as User;
		const byEmail = (await host.fixtures.user({
			email: "s4@example.com",
			role: "subscriber",
		})) as User;
		await supporter(1, { userId: "user-direct" });
		await supporter(2, { email: "pledges@example.org" });
		await host.fixtures.plugin.storage(
			"linked_emails",
			await linkedEmailKey("pledges@example.org"),
			{
				email: "pledges@example.org",
				status: "confirmed",
				userId: linkedReader.id,
				requestedBy: linkedReader.id,
				requestedAt: new Date(0).toISOString(),
				confirmedAt: new Date(0).toISOString(),
				expiresAt: null,
			},
		);
		await supporter(3, { userId: optedOut.id });
		await supporter(4);

		// Opting out: by the user on the membership, and by the account email.
		expect(await api.asUser(optedOut, "emails/preferences")).toMatchObject({
			body: { ok: true, supporterEmails: true },
		});
		expect(
			(await api.asUser(optedOut, "emails/preferences", { supporterEmails: false })).body,
		).toEqual({ ok: true, supporterEmails: false });
		await api.asUser(byEmail, "emails/preferences", { supporterEmails: false });
		expect(
			(await api.asUser(byEmail, "emails/preferences", { supporterEmails: "no" })).body,
		).toEqual({
			ok: false,
			error: "invalid-value",
		});

		const page = await list();
		expect(page.supporters).toHaveLength(2);
		expect(page.supporters).toEqual(
			expect.arrayContaining([
				{ userId: "user-direct", email: "s1@example.com", tiers: ["supporter"] },
				{ userId: linkedReader.id, email: "pledges@example.org", tiers: ["supporter"] },
			]),
		);

		// Opting back in.
		await api.asUser(optedOut, "emails/preferences", { supporterEmails: true });
		expect((await list()).supporters).toHaveLength(3);
	});

	it("is off when the site turns supporter emails off, and hub-only", async () => {
		await supporter(1);
		const reader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
		expect((await api.asUser(reader, "supporters/list", {})).status).toBe(403);
		expect((await api.asUser(null, "emails/preferences", {})).status).toBe(401);
		await host.fixtures.plugin.setting("supporterEmails", false);
		expect(await list()).toEqual({ ok: false, error: "disabled" });
	});
});

describe("checkout options", () => {
	it("tells support pages about tips, products and guest checkout", async () => {
		await host.fixtures.plugin.setting("tipPresets", "200, 500");
		await host.fixtures.plugin.setting("currency", "EUR");
		await host.fixtures.plugin.storage("products", "artbook", {
			slug: "artbook",
			name: "Artbook",
			description: "All the sketches.",
			refs: ["stripe:price_book", "kofi:shop:abc123"],
			updatedAt: new Date(0).toISOString(),
		});
		expect((await api.asAdmin("checkout/options")).body).toEqual({
			stripe: false,
			currency: "eur",
			tip: { min: 100, max: 50_000, presets: [200, 500] },
			guest: { enabled: true, turnstile: false },
			links: { patreon: null, kofi: null },
			products: [
				{
					slug: "artbook",
					name: "Artbook",
					description: "All the sketches.",
					stripePrices: ["price_book"],
				},
			],
		});
	});

	it("gives the creator's Patreon and Ko-fi pages, https only", async () => {
		await host.fixtures.plugin.setting("patreonPageUrl", " https://www.patreon.com/someone ");
		await host.fixtures.plugin.setting("kofiPageUrl", "http://ko-fi.com/someone");
		expect((await api.asAdmin("checkout/options")).body).toMatchObject({
			links: { patreon: "https://www.patreon.com/someone", kofi: null },
		});
		await host.fixtures.plugin.setting("kofiPageUrl", "https://ko-fi.com/someone");
		expect((await api.asAdmin("checkout/options")).body).toMatchObject({
			links: { patreon: "https://www.patreon.com/someone", kofi: "https://ko-fi.com/someone" },
		});
		const reader = (await host.fixtures.user({
			email: "reader@example.com",
			role: "subscriber",
		})) as User;
		expect((await api.asUser(reader, "checkout/options")).status).toBe(403);
	});
});
