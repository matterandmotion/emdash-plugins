import { utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import {
	callRoute,
	errorText,
	feedUrl,
	formatAmount,
	formatLastDay,
	guestOffer,
	httpsUrl,
	membershipState,
	openPortal,
	pageLinks,
	parseAmount,
	priceChoices,
	routeBase,
	signInUrl,
	singlePrice,
	sitePath,
	startCheckout,
	tipAllowed as tipAllowedHere,
} from "../astro/ui.js";
import { decideAccess, heldTiers, isActive } from "../src/access.js";
import { MIN_TIER_RANK, publicCommentRule } from "../src/comments.js";
import { FEED_TOKEN, newFeedToken, parseFeedToken } from "../src/feeds.js";
import type { Grant } from "../src/ledger.js";
import { normalizeEmail } from "../src/ledger.js";
import {
	checkoutParams,
	formEncode,
	parseSignatureHeader,
	RENEWAL_LEEWAY_MS,
	readStripeEvent,
	readSubscription,
	type StripeSubscription,
	stripeAction,
	subscriptionAccess,
	subscriptionUrl,
	verifyStripeSignature,
} from "../src/providers/stripe.js";
import {
	COMMENT_RULE_TTL_MS,
	commentRule,
	DEFAULT_SETTINGS,
	forgetCommentRule,
	pageUrlSetting,
	parseSettings,
	settingsProblems,
	stripeMode,
} from "../src/settings.js";
import { parseTierInput, stripePrices, type Tier, tierProblems } from "../src/tiers.js";

const DAY = 86_400_000;
const NOW = new Date("2027-01-10T12:00:00.000Z");

function tier(slug: string, rank: number, prices: string[]): Tier {
	return {
		slug,
		name: slug[0]?.toUpperCase() + slug.slice(1),
		rank,
		description: null,
		refs: prices.map((price) => `stripe:${price}`),
		updatedAt: NOW.toISOString(),
	};
}

function grant(overrides: Partial<Grant> = {}): Grant {
	return {
		provider: "stripe",
		kind: "subscription",
		sourceId: "sub_1",
		customer: "stripe:cus_1",
		refs: ["stripe:price_basic"],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(NOW.getTime() + 10 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: NOW.getTime(),
		createdAt: NOW.toISOString(),
		updatedAt: NOW.toISOString(),
		...overrides,
	};
}

const TIERS = [tier("supporter", 1, ["price_basic"]), tier("patron", 2, ["price_plus"])];

describe("settings", () => {
	it("defaults and validates", () => {
		expect(parseSettings([])).toEqual(DEFAULT_SETTINGS);
		expect(
			parseSettings([
				{ key: "stripeSecretKey", value: " rk_test_abc123 " },
				{ key: "settings:stripeWebhookSecret", value: "whsec_abc/123+=" },
				{ key: "successPath", value: "//evil.example/steal" },
				{ key: "cancelPath", value: "https://example.com/support" },
				{ key: "graceDays", value: "99" },
			]),
		).toMatchObject({
			stripeSecretKey: "rk_test_abc123",
			stripeWebhookSecret: "whsec_abc/123+=",
			successPath: DEFAULT_SETTINGS.successPath,
			cancelPath: "https://example.com/support",
			graceDays: 30,
		});
		expect(
			parseSettings([{ key: "stripeSecretKey", value: "pk_test_public" }]).stripeSecretKey,
		).toBe(null);
		expect(stripeMode("sk_live_abc")).toBe("live");
		expect(stripeMode("rk_test_abc")).toBe("test");
		expect(stripeMode(null)).toBeNull();
	});

	it("tells a missing key from a malformed one", () => {
		expect(settingsProblems([])).toEqual([
			"Set up a payment provider to take payments: Stripe (an API key and a webhook signing secret), Patreon or Ko-fi.",
		]);
		expect(settingsProblems([{ key: "stripeWebhookSecret", value: "whsec_abc123" }])).toEqual([
			"Add a Stripe API key to take payments.",
		]);
		expect(settingsProblems([{ key: "stripeSecretKey", value: "pk_test_nope" }])[0]).toContain(
			"doesn't look like a Stripe key",
		);
	});
});

describe("supporter-only comment settings", () => {
	it("parses collections and the tier, dropping what isn't a slug", () => {
		expect(
			parseSettings([
				{ key: "supporterCommentCollections", value: " Chapters, posts\nchapters, bad-slug, 9x" },
				{ key: "supporterCommentTier", value: " Supporter " },
			]),
		).toMatchObject({
			supporterCommentCollections: ["chapters", "posts"],
			supporterCommentTier: "supporter",
		});
		expect(
			parseSettings([{ key: "supporterCommentTier", value: "not a slug!" }]).supporterCommentTier,
		).toBeNull();
		expect(
			settingsProblems([
				{ key: "stripeSecretKey", value: "rk_test_abc" },
				{ key: "stripeWebhookSecret", value: "whsec_abc" },
				{ key: "supporterCommentCollections", value: "chapters, bad-slug" },
				{ key: "supporterCommentTier", value: "?" },
			]),
		).toEqual([
			"These supporter-only comment collections aren't collection slugs, so they're left out: bad-slug.",
			"The supporter comment tier should be a tier's slug; any tier counts until it is.",
		]);
	});

	it("keeps the rule in memory for a while, and reads it again after", async () => {
		forgetCommentRule();
		let reads = 0;
		let value = "chapters";
		const settings = {
			list: async () => {
				reads++;
				return [{ key: "supporterCommentCollections", value }];
			},
		};
		const start = 1_000_000;
		expect(await commentRule(settings, start)).toEqual({ collections: ["chapters"], tier: null });
		value = "posts";
		expect(await commentRule(settings, start + COMMENT_RULE_TTL_MS - 1)).toMatchObject({
			collections: ["chapters"],
		});
		expect(reads).toBe(1);
		expect(await commentRule(settings, start + COMMENT_RULE_TTL_MS)).toMatchObject({
			collections: ["posts"],
		});
		// A clock that went backwards reads again rather than trusting the cache.
		expect(await commentRule(settings, start)).toMatchObject({ collections: ["posts"] });
		expect(reads).toBe(3);
		forgetCommentRule();
	});
});

describe("the comment rule as pages see it", () => {
	const rule = (collections: string[], ruleTier: string | null) => ({
		collections,
		tier: ruleTier,
	});
	const supporter = TIERS[0] as Tier;
	const patron = TIERS[1] as Tier;

	it("says whether a collection is for supporters, and which tier", () => {
		expect(publicCommentRule(rule(["chapters"], null), "posts", null)).toEqual({
			supportersOnly: false,
			tier: null,
			minRank: 0,
		});
		expect(publicCommentRule(rule(["chapters"], null), "chapters", null)).toEqual({
			supportersOnly: true,
			tier: null,
			minRank: MIN_TIER_RANK,
		});
		expect(publicCommentRule(rule(["chapters"], "patron"), "chapters", patron)).toEqual({
			supportersOnly: true,
			tier: patron,
			minRank: 2,
		});
		// A tier the setting names but the site doesn't have: nobody qualifies.
		expect(publicCommentRule(rule(["chapters"], "gold"), "chapters", null)).toEqual({
			supportersOnly: true,
			tier: null,
			minRank: null,
		});
		// A tier that isn't the one the setting names counts as missing.
		expect(publicCommentRule(rule(["chapters"], "gold"), "chapters", supporter).minRank).toBeNull();
		// Slugs are compared as they are, like the hook does.
		expect(publicCommentRule(rule(["chapters"], null), "Chapters", null).supportersOnly).toBe(
			false,
		);
	});

	it("lets a reader through exactly when the hook's access decision does", () => {
		const readers: Array<[string, Grant[]]> = [
			["no grants", []],
			["a lapsed supporter", [grant({ validUntil: new Date(NOW.getTime() - DAY).toISOString() })]],
			["a revoked supporter", [grant({ revokedReason: "refunded" })]],
			["a supporter", [grant()]],
			["a patron", [grant({ refs: ["stripe:price_plus"] })]],
			["both", [grant(), grant({ sourceId: "sub_2", refs: ["stripe:price_plus"] })]],
		];
		for (const required of [null, "supporter", "patron", "gold"]) {
			const named = TIERS.find((item) => item.slug === required) ?? null;
			const page = publicCommentRule(rule(["chapters"], required), "chapters", named);
			for (const [label, grants] of readers) {
				const hook = decideAccess(grants, TIERS, required, NOW).allowed;
				const best = heldTiers(grants, TIERS, NOW)[0]?.rank ?? 0;
				const shown = page.minRank !== null && best >= page.minRank;
				expect({ required, label, shown }).toEqual({ required, label, shown: hook });
			}
		}
	});
});

describe("support page settings and links", () => {
	it("keeps https page addresses only", () => {
		expect(pageUrlSetting(" https://www.patreon.com/someone ")).toBe(
			"https://www.patreon.com/someone",
		);
		expect(pageUrlSetting("https://ko-fi.com/someone?ref=site")).toBe(
			"https://ko-fi.com/someone?ref=site",
		);
		for (const bad of [
			"http://www.patreon.com/someone",
			"javascript:alert(1)",
			"//ko-fi.com/someone",
			"/support",
			"https://",
			"https:///path",
			"https://user:pass@ko-fi.com/x",
			"https://ko-fi.com/some one",
			`https://ko-fi.com/${"a".repeat(500)}`,
			"",
			42,
			null,
		]) {
			expect(pageUrlSetting(bad), String(bad)).toBeNull();
		}
		expect(parseSettings([])).toMatchObject({ patreonPageUrl: null, kofiPageUrl: null });
		expect(
			parseSettings([
				{ key: "patreonPageUrl", value: "https://www.patreon.com/someone" },
				{ key: "settings:kofiPageUrl", value: "https://ko-fi.com/someone" },
			]),
		).toMatchObject({
			patreonPageUrl: "https://www.patreon.com/someone",
			kofiPageUrl: "https://ko-fi.com/someone",
		});
		const problems = settingsProblems([
			{ key: "kofiVerificationToken", value: "abcd-1234-efgh" },
			{ key: "patreonPageUrl", value: "http://www.patreon.com/someone" },
			{ key: "kofiPageUrl", value: "ko-fi.com/someone" },
		]);
		expect(problems).toEqual([
			"Your Patreon page should be an https:// address, such as https://www.patreon.com/yourname; it isn't shown until it is.",
			"Your Ko-fi page should be an https:// address, such as https://ko-fi.com/yourname; it isn't shown until it is.",
		]);
		expect(
			settingsProblems([
				{ key: "kofiVerificationToken", value: "abcd-1234-efgh" },
				{ key: "patreonPageUrl", value: "" },
			]),
		).toEqual([]);
	});

	it("lists the pages that are set, Patreon first, https only", () => {
		expect(
			pageLinks({ kofi: "https://ko-fi.com/a", patreon: "https://www.patreon.com/a" }),
		).toEqual([
			{ provider: "patreon", href: "https://www.patreon.com/a" },
			{ provider: "kofi", href: "https://ko-fi.com/a" },
		]);
		expect(pageLinks({ patreon: null, kofi: "javascript:alert(1)" })).toEqual([]);
		expect(pageLinks(null)).toEqual([]);
		expect(pageLinks(undefined)).toEqual([]);
		expect(httpsUrl("https://ko-fi.com/a")).toBe("https://ko-fi.com/a");
		expect(httpsUrl("http://ko-fi.com/a")).toBeNull();
	});

	it("offers guest checkout only when it can work", () => {
		expect(guestOffer(undefined, undefined)).toEqual({ enabled: false, turnstile: null });
		expect(guestOffer(null, "key")).toEqual({ enabled: false, turnstile: null });
		expect(guestOffer(true, undefined)).toEqual({ enabled: true, turnstile: null });
		expect(guestOffer({ enabled: false, turnstile: false }, "key")).toEqual({
			enabled: false,
			turnstile: null,
		});
		expect(guestOffer({ enabled: true, turnstile: false }, undefined)).toEqual({
			enabled: true,
			turnstile: null,
		});
		// Turnstile without a site key can never pass: visitors sign in instead.
		expect(guestOffer({ enabled: true, turnstile: true }, undefined)).toEqual({
			enabled: false,
			turnstile: null,
		});
		expect(guestOffer({ enabled: true, turnstile: true }, " ")).toEqual({
			enabled: false,
			turnstile: null,
		});
		expect(guestOffer({ enabled: true, turnstile: true }, "0x4AAA")).toEqual({
			enabled: true,
			turnstile: "0x4AAA",
		});
		// No widget for a reader known to be signed in; unknown (cached pages) gets one.
		expect(guestOffer({ enabled: true, turnstile: true }, "0x4AAA", true)).toEqual({
			enabled: true,
			turnstile: null,
		});
		expect(guestOffer({ enabled: true, turnstile: true }, "0x4AAA", false).turnstile).toBe(
			"0x4AAA",
		);
	});

	it("buys a product: checkout/product signed in, checkout/guest for guests, never the portal", async () => {
		const calls: Array<{ url: string; body: unknown }> = [];
		const fake =
			(answers: Record<string, [number, unknown]>) =>
			async (url: string | URL | Request, init?: RequestInit) => {
				calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
				const [status, body] = answers[String(url)] ?? [404, { error: { code: "NOT_FOUND" } }];
				return new Response(JSON.stringify(body), { status });
			};
		const base = "/_emdash/api/plugins/mm-payments";
		const plan = { base, signedIn: null, guest: true, signInHref: "/sign-in?next=%2Fsupport" };
		const reader = { route: "checkout/product", body: { product: "artbook", price: "price_b" } };
		const guest = { kind: "product", product: "artbook", price: "price_b" };
		const url = "https://checkout.stripe.com/c/9";

		expect(
			await startCheckout(
				plan,
				reader,
				guest,
				() => "tt",
				fake({ [`${base}/checkout/product`]: [200, { data: { ok: true, url } }] }) as typeof fetch,
			),
		).toEqual({ url });
		expect(calls).toEqual([
			{ url: `${base}/checkout/product`, body: { product: "artbook", price: "price_b" } },
		]);

		calls.length = 0;
		expect(
			await startCheckout(
				plan,
				reader,
				guest,
				() => "tt",
				fake({
					[`${base}/checkout/product`]: [200, { data: { ok: false, error: "already-owned" } }],
				}) as typeof fetch,
			),
		).toEqual({ error: "already-owned" });
		expect(calls.map((call) => call.url)).toEqual([`${base}/checkout/product`]);

		calls.length = 0;
		expect(
			await startCheckout(
				plan,
				reader,
				guest,
				() => "tt",
				fake({
					[`${base}/checkout/product`]: [401, {}],
					[`${base}/checkout/guest`]: [200, { data: { ok: true, url } }],
				}) as typeof fetch,
			),
		).toEqual({ url });
		expect(calls[1]).toEqual({
			url: `${base}/checkout/guest`,
			body: { kind: "product", product: "artbook", price: "price_b", turnstileToken: "tt" },
		});
	});
});

describe("feed tokens", () => {
	it("are 256 random bits in lowercase base32", () => {
		const a = newFeedToken();
		expect(a).toMatch(FEED_TOKEN);
		expect(newFeedToken()).not.toBe(a);
		expect(parseFeedToken(` ${a} `)).toBe(a);
		expect(parseFeedToken(a.toUpperCase())).toBeNull();
		expect(parseFeedToken(`${a}a`)).toBeNull();
		expect(parseFeedToken(null)).toBeNull();
	});
});

describe("component logic (astro/ui.ts)", () => {
	it("builds route, sign-in and feed URLs", () => {
		expect(routeBase()).toBe("/_emdash/api/plugins/mm-payments");
		expect(routeBase("r_abc")).toBe("/_emdash/api/plugins/r_abc");
		expect(signInUrl("/sign-in", "/support?tier=a b")).toBe(
			"/sign-in?next=%2Fsupport%3Ftier%3Da%20b",
		);
		expect(signInUrl("/login?x=1", "/a")).toBe("/login?x=1&next=%2Fa");
		expect(signInUrl("//evil.example", "https://evil.example")).toBe("/sign-in?next=%2F");
		expect(sitePath("/\\evil", "/")).toBe("/");
		expect(feedUrl("https://example.com", "/feed/supporters.xml", "abc")).toBe(
			"https://example.com/feed/supporters.xml?token=abc",
		);
		expect(feedUrl("https://example.com", "//evil.example/x", "abc")).toBe(
			"https://example.com/?token=abc",
		);
	});

	it("formats and parses amounts in the currency's smallest unit", () => {
		expect(formatAmount(500, "usd", "en-US")).toBe("$5");
		expect(formatAmount(750, "usd", "en-US")).toBe("$7.50");
		expect(formatAmount(500, "jpy", "en-US")).toBe("¥500");
		expect(parseAmount("7.50", "usd")).toBe(750);
		expect(parseAmount(" 7,5 ", "eur")).toBe(750);
		expect(parseAmount("8", "usd")).toBe(800);
		expect(parseAmount("500", "jpy")).toBe(500);
		expect(parseAmount("5.5", "jpy")).toBeNull();
		expect(parseAmount("1.005", "usd")).toBeNull();
		expect(parseAmount("-3", "usd")).toBeNull();
		expect(parseAmount("abc", "usd")).toBeNull();
		const rules = { min: 100, max: 50_000, presets: [50] };
		expect(tipAllowedHere(50, rules)).toBe(true);
		expect(tipAllowedHere(99, rules)).toBe(false);
		expect(tipAllowedHere(50_001, rules)).toBe(false);
		expect(tipAllowedHere(null, rules)).toBe(false);
	});

	it("offers monthly or yearly only when a tier has both", () => {
		const month = {
			id: "price_m",
			amount: 500,
			currency: "usd",
			interval: "month",
			intervalCount: 1,
		} as const;
		const year = {
			id: "price_y",
			amount: 5000,
			currency: "usd",
			interval: "year",
			intervalCount: 1,
		} as const;
		expect(priceChoices([year, month], "en-US")).toEqual([
			{ id: "price_m", period: "month", amount: "$5" },
			{ id: "price_y", period: "year", amount: "$50" },
		]);
		expect(priceChoices([month])).toEqual([]);
		expect(priceChoices([{ ...month, intervalCount: 3 }, year])).toEqual([]);
		expect(priceChoices(undefined)).toEqual([]);
		expect(priceChoices([{ ...month, amount: null }, year], "en-US")[0]?.amount).toBeNull();

		// Without a choice, the price checkout takes: the first.
		expect(singlePrice([month], "en-US")).toEqual({
			amount: "$5",
			interval: "month",
			intervalCount: 1,
		});
		expect(singlePrice([{ ...month, intervalCount: 3 }, year], "en-US")).toEqual({
			amount: "$5",
			interval: "month",
			intervalCount: 3,
		});
		expect(singlePrice([month, year])).toBeNull();
		expect(singlePrice([{ ...month, amount: null }])).toBeNull();
		expect(singlePrice([])).toBeNull();
		expect(singlePrice(undefined)).toBeNull();
	});

	it("names the last day access lasts", () => {
		// "Through 25 December" is stored as the midnight after it.
		expect(formatLastDay("2026-12-26T00:00:00.000Z", "en-US")).toBe("Dec 25, 2026");
		expect(formatLastDay("2027-01-12T18:51:17.000Z", "en-US")).toBe("Jan 12, 2027");
		expect(formatLastDay(null)).toBeNull();
		expect(formatLastDay("soon")).toBeNull();
	});

	it("describes memberships", () => {
		const base = {
			provider: "stripe",
			tiers: [],
			status: "active",
			periodEnd: "2027-02-01T00:00:00.000Z",
		};
		expect(
			membershipState({
				...base,
				active: true,
				renews: true,
				validUntil: "2027-02-03T00:00:00.000Z",
			}),
		).toEqual({
			kind: "renews",
			date: "2027-02-01T00:00:00.000Z",
		});
		expect(membershipState({ ...base, active: true, renews: false, validUntil: null })).toEqual({
			kind: "ends",
			date: null,
		});
		expect(
			membershipState({
				...base,
				active: false,
				renews: false,
				validUntil: "2026-01-01T00:00:00.000Z",
			}).kind,
		).toBe("ended");
		expect(errorText("busy", { busy: "Busy" }, "Oops")).toBe("Busy");
		expect(errorText(undefined, {}, "Oops")).toBe("Oops");
	});

	it("calls routes and starts checkouts in the right order", async () => {
		const calls: Array<{ url: string; body: unknown; headers: unknown }> = [];
		const fake =
			(answers: Record<string, [number, unknown]>) =>
			async (url: string | URL | Request, init?: RequestInit) => {
				calls.push({
					url: String(url),
					body: JSON.parse(String(init?.body ?? "{}")),
					headers: init?.headers,
				});
				const [status, body] = answers[String(url)] ?? [404, { error: { code: "NOT_FOUND" } }];
				return new Response(JSON.stringify(body), { status });
			};
		const base = "/_emdash/api/plugins/mm-payments";
		const plan = { base, signedIn: null, guest: false, signInHref: "/sign-in?next=%2Fsupport" };
		const reader = { route: "checkout/create", body: { tier: "supporter" } };
		const ok = (url: string) => [200, { data: { ok: true, url } }] as [number, unknown];

		// Signed in: straight to Stripe.
		expect(
			await startCheckout(
				plan,
				reader,
				{},
				undefined,
				fake({
					[`${base}/checkout/create`]: ok("https://checkout.stripe.com/c/1"),
				}) as typeof fetch,
			),
		).toEqual({ url: "https://checkout.stripe.com/c/1" });
		expect(calls[0]?.headers).toMatchObject({ "X-EmDash-Request": "1" });

		// Already subscribed: the billing portal.
		expect(
			await startCheckout(
				plan,
				reader,
				{},
				undefined,
				fake({
					[`${base}/checkout/create`]: [200, { data: { ok: false, error: "already-subscribed" } }],
					[`${base}/portal`]: ok("https://billing.stripe.com/p/1"),
				}) as typeof fetch,
			),
		).toEqual({ url: "https://billing.stripe.com/p/1" });

		// Signed out, no guests: the sign-in page.
		const signedOut = fake({
			[`${base}/checkout/create`]: [401, { error: { code: "UNAUTHORIZED" } }],
		});
		expect(await startCheckout(plan, reader, {}, undefined, signedOut as typeof fetch)).toEqual({
			url: plan.signInHref,
		});

		// Signed out with guests: checkout/guest with the Turnstile token.
		calls.length = 0;
		const guest = fake({
			[`${base}/checkout/create`]: [401, {}],
			[`${base}/checkout/guest`]: ok("https://checkout.stripe.com/c/2"),
		});
		expect(
			await startCheckout(
				{ ...plan, guest: true },
				reader,
				{ kind: "tier", tier: "supporter" },
				() => "tt",
				guest as typeof fetch,
			),
		).toEqual({ url: "https://checkout.stripe.com/c/2" });
		expect(calls.map((call) => call.url)).toEqual([
			`${base}/checkout/create`,
			`${base}/checkout/guest`,
		]);
		expect(calls[1]?.body).toEqual({ kind: "tier", tier: "supporter", turnstileToken: "tt" });

		// Known to be signed out: no request to the reader's route at all.
		calls.length = 0;
		await startCheckout(
			{ ...plan, signedIn: false, guest: true },
			reader,
			{ kind: "tip", amount: 500 },
			undefined,
			guest as typeof fetch,
		);
		expect(calls.map((call) => call.url)).toEqual([`${base}/checkout/guest`]);

		// Errors come back as codes.
		expect(
			await startCheckout(
				plan,
				reader,
				{},
				undefined,
				fake({
					[`${base}/checkout/create`]: [200, { data: { ok: false, error: "rate-limited" } }],
				}) as typeof fetch,
			),
		).toEqual({ error: "rate-limited" });
		expect(
			await callRoute(base, "x", {}, (async () => {
				throw new Error("offline");
			}) as typeof fetch),
		).toEqual({
			ok: false,
			error: "network",
		});
		expect(
			await callRoute(
				base,
				"x",
				{},
				fake({
					[`${base}/x`]: [503, { error: { code: "STORAGE_INDEXES_NOT_READY" } }],
				}) as typeof fetch,
			),
		).toEqual({
			ok: false,
			error: "STORAGE_INDEXES_NOT_READY",
		});
		expect(await openPortal(plan, signedOut as typeof fetch)).toEqual({ error: "NOT_FOUND" });
		expect(await openPortal(plan, fake({ [`${base}/portal`]: [401, {}] }) as typeof fetch)).toEqual(
			{ url: plan.signInHref },
		);
	});
});

describe("tiers", () => {
	it("validates a tier and its prices", () => {
		const saved = parseTierInput(
			{
				slug: "Supporter",
				name: " Supporter ",
				rank: "1",
				stripePrices: "price_a, price_b price_a",
			},
			[],
			NOW,
		);
		expect(saved).toEqual({
			ok: true,
			tier: {
				slug: "supporter",
				name: "Supporter",
				rank: 1,
				description: null,
				refs: ["stripe:price_a", "stripe:price_b"],
				updatedAt: NOW.toISOString(),
			},
		});
		expect(parseTierInput({ slug: "x y", name: "X", rank: 1 }, [], NOW)).toMatchObject({
			error: "invalid-slug",
		});
		expect(parseTierInput({ slug: "x", name: "", rank: 1 }, [], NOW)).toMatchObject({
			error: "invalid-name",
		});
		expect(parseTierInput({ slug: "x", name: "X", rank: 0 }, [], NOW)).toMatchObject({
			error: "invalid-rank",
		});
		expect(
			parseTierInput({ slug: "x", name: "X", rank: 1, stripePrices: ["prod_123"] }, [], NOW),
		).toMatchObject({ error: "invalid-price", detail: "prod_123" });
	});

	it("gives each price to one tier only", () => {
		expect(
			parseTierInput(
				{ slug: "patron", name: "Patron", rank: 2, stripePrices: ["price_basic"] },
				TIERS,
				NOW,
			),
		).toMatchObject({ ok: false, error: "price-in-use", detail: "supporter" });
		// Re-saving a tier with its own prices is fine.
		expect(
			parseTierInput(
				{ slug: "supporter", name: "Supporter", rank: 1, stripePrices: ["price_basic"] },
				TIERS,
				NOW,
			),
		).toMatchObject({ ok: true });
	});

	it("lists prices and setup problems", () => {
		expect(stripePrices(TIERS[0] as Tier)).toEqual(["price_basic"]);
		expect(tierProblems([])).toEqual(["Add at least one supporter tier."]);
		expect(tierProblems([tier("free", 1, [])])).toEqual([
			'Tier "Free" has no Stripe price, Patreon tier or Ko-fi tier, so nobody can get it yet.',
		]);
	});
});

describe("access decision", () => {
	it("counts only active grants within their validity", () => {
		expect(isActive(grant(), NOW)).toBe(true);
		expect(isActive(grant({ status: "ended" }), NOW)).toBe(false);
		expect(isActive(grant({ validUntil: new Date(NOW.getTime() - 1).toISOString() }), NOW)).toBe(
			false,
		);
		expect(isActive(grant({ validUntil: null }), NOW)).toBe(true);
	});

	it("compares the highest tier held with the one required", () => {
		const supporter = [grant()];
		expect(decideAccess(supporter, TIERS, "supporter", NOW)).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["supporter"],
		});
		expect(decideAccess(supporter, TIERS, "patron", NOW)).toMatchObject({
			allowed: false,
			reason: "no-tier",
		});
		const patron = [grant({ refs: ["stripe:price_plus"] })];
		expect(decideAccess(patron, TIERS, "supporter", NOW).allowed).toBe(true);
		expect(decideAccess(patron, TIERS, null, NOW).allowed).toBe(true);
		expect(decideAccess([], TIERS, null, NOW)).toMatchObject({ allowed: false, reason: "no-tier" });
		expect(decideAccess(patron, TIERS, "gold", NOW)).toMatchObject({
			allowed: false,
			reason: "unknown-tier",
		});
	});

	it("ignores grants whose prices give no tier", () => {
		const unmapped = [grant({ refs: ["stripe:price_other"] })];
		expect(heldTiers(unmapped, TIERS, NOW)).toEqual([]);
		expect(decideAccess(unmapped, TIERS, null, NOW).allowed).toBe(false);
	});
});

describe("Stripe signatures", () => {
	// Reference value computed outside this code (Python hmac/hashlib).
	const secret = "whsec_unitTestSecret123";
	const timestamp = 1767225600;
	const body = utf8('{"id":"evt_1Abc","object":"event","type":"invoice.paid"}');
	const expected = "76680e5a82cb950590e506fbfbad30ab191dfeadc3a51149f28767014f58f558";

	it("accepts a valid signature, including during a secret rotation", async () => {
		expect(
			await verifyStripeSignature(secret, `t=${timestamp},v1=${expected}`, body, timestamp),
		).toBe(true);
		const rotating = `t=${timestamp},v1=${"0".repeat(64)},v1=${expected},v0=${"1".repeat(64)}`;
		expect(await verifyStripeSignature(secret, rotating, body, timestamp + 60)).toBe(true);
	});

	it("rejects wrong secrets, bodies and old timestamps", async () => {
		const header = `t=${timestamp},v1=${expected}`;
		expect(await verifyStripeSignature("whsec_other", header, body, timestamp)).toBe(false);
		expect(await verifyStripeSignature(secret, header, utf8("{}"), timestamp)).toBe(false);
		expect(await verifyStripeSignature(secret, header, body, timestamp + 301)).toBe(false);
		expect(await verifyStripeSignature(secret, undefined, body, timestamp)).toBe(false);
		expect(parseSignatureHeader(`t=${timestamp},v0=${expected}`)).toBeNull();
	});
});

describe("Stripe events", () => {
	function event(type: string, object: Record<string, unknown> | undefined) {
		const parsed = readStripeEvent({
			id: "evt_1",
			object: "event",
			type,
			livemode: false,
			data: object ? { object } : undefined,
		});
		if (!parsed) throw new Error("unreadable event");
		return parsed;
	}

	it("reads the envelope", () => {
		expect(readStripeEvent({ id: "nope", type: "x" })).toBeNull();
		expect(event("invoice.paid", { id: "in_1" })).toMatchObject({ id: "evt_1", livemode: false });
	});

	it("links a finished subscription checkout to the site user", () => {
		expect(
			stripeAction(
				event("checkout.session.completed", {
					id: "cs_1",
					mode: "subscription",
					customer: "cus_1",
					subscription: "sub_1",
					client_reference_id: "01USER",
					customer_details: { email: "Reader@Example.com" },
				}),
			),
		).toEqual({
			kind: "checkout",
			customerId: "cus_1",
			userId: "01USER",
			email: "reader@example.com",
			subscriptionId: "sub_1",
		});
		expect(stripeAction(event("checkout.session.completed", { mode: "payment" }))).toMatchObject({
			kind: "ignore",
		});
	});

	it("finds the subscription behind subscription and invoice events", () => {
		expect(stripeAction(event("customer.subscription.updated", { id: "sub_9" }))).toEqual({
			kind: "subscription",
			subscriptionId: "sub_9",
		});
		// Older API versions.
		expect(stripeAction(event("invoice.paid", { id: "in_1", subscription: "sub_2" }))).toEqual({
			kind: "subscription",
			subscriptionId: "sub_2",
		});
		// Basil and later.
		expect(
			stripeAction(
				event("invoice.payment_failed", {
					id: "in_2",
					parent: { type: "subscription_details", subscription_details: { subscription: "sub_3" } },
				}),
			),
		).toEqual({ kind: "subscription", subscriptionId: "sub_3" });
		expect(stripeAction(event("invoice.paid", { id: "in_3", parent: null }))).toMatchObject({
			kind: "ignore",
		});
	});

	it("ignores thin events and events it doesn't use", () => {
		expect(stripeAction(event("customer.subscription.updated", undefined))).toMatchObject({
			kind: "ignore",
		});
		expect(stripeAction(event("payment_intent.created", { id: "pi_1" }))).toMatchObject({
			kind: "ignore",
		});
	});
});

describe("Stripe subscriptions", () => {
	const start = NOW.getTime() - 5 * DAY;
	const end = NOW.getTime() + 25 * DAY;
	const basil = {
		id: "sub_1",
		object: "subscription",
		status: "active",
		customer: { id: "cus_1", object: "customer", email: "Reader@Example.com" },
		cancel_at_period_end: false,
		cancel_at: null,
		metadata: { userId: "01USER", tier: "supporter" },
		items: {
			data: [
				{
					id: "si_1",
					price: { id: "price_basic" },
					current_period_start: start / 1000,
					current_period_end: end / 1000,
				},
			],
		},
	};

	function read(overrides: Record<string, unknown> = {}): StripeSubscription {
		const subscription = readSubscription({ ...basil, ...overrides });
		if (!subscription) throw new Error("unreadable subscription");
		return subscription;
	}

	it("reads periods from items (basil) or the subscription (older)", () => {
		expect(read()).toEqual({
			id: "sub_1",
			status: "active",
			customerId: "cus_1",
			customerEmail: "reader@example.com",
			userId: "01USER",
			priceIds: ["price_basic"],
			periodStart: start,
			periodEnd: end,
			cancelAtPeriodEnd: false,
			cancelAt: null,
		});
		const older = read({
			customer: "cus_1",
			current_period_start: start / 1000 + 60,
			current_period_end: end / 1000 + 60,
			items: { data: [{ price: { id: "price_basic" } }] },
		});
		expect(older).toMatchObject({ periodStart: start + 60_000, periodEnd: end + 60_000 });
		expect(older.customerEmail).toBeNull();
		expect(readSubscription({ id: "sub_1" })).toBeNull();
	});

	const options = { graceDays: 3, now: NOW };

	it("gives access to the end of the paid period, with leeway for renewals", () => {
		expect(subscriptionAccess(read(), options)).toEqual({
			status: "active",
			validUntil: new Date(end + RENEWAL_LEEWAY_MS).toISOString(),
		});
		expect(subscriptionAccess(read({ status: "trialing" }), options).status).toBe("active");
		expect(subscriptionAccess(read({ cancel_at_period_end: true }), options)).toEqual({
			status: "active",
			validUntil: new Date(end).toISOString(),
		});
		const cancelAt = NOW.getTime() + DAY;
		expect(subscriptionAccess(read({ cancel_at: cancelAt / 1000 }), options).validUntil).toBe(
			new Date(cancelAt).toISOString(),
		);
	});

	it("keeps access for the grace period after a failed renewal", () => {
		const renewed = NOW.getTime() - DAY;
		const pastDue = read({
			status: "past_due",
			items: {
				data: [
					{
						price: { id: "price_basic" },
						current_period_start: renewed / 1000,
						current_period_end: (renewed + 30 * DAY) / 1000,
					},
				],
			},
		});
		expect(subscriptionAccess(pastDue, options)).toEqual({
			status: "active",
			validUntil: new Date(renewed + 3 * DAY).toISOString(),
		});
		expect(subscriptionAccess(pastDue, { graceDays: 0, now: NOW }).status).toBe("ended");
		// Five days into the unpaid period: past the grace period.
		expect(subscriptionAccess(read({ status: "past_due" }), options).status).toBe("ended");
	});

	it("ends access for cancelled, unpaid, paused and unpaid-first-invoice subscriptions", () => {
		for (const status of ["canceled", "unpaid", "paused", "incomplete", "incomplete_expired"]) {
			expect(subscriptionAccess(read({ status }), options).status).toBe("ended");
		}
	});
});

describe("Stripe requests", () => {
	it("form-encodes nested parameters", () => {
		expect(
			formEncode({
				mode: "subscription",
				line_items: [{ price: "price_1", quantity: 1 }],
				subscription_data: { metadata: { userId: "u 1" } },
				customer: undefined,
			}),
		).toBe(
			"mode=subscription&line_items%5B0%5D%5Bprice%5D=price_1&line_items%5B0%5D%5Bquantity%5D=1&subscription_data%5Bmetadata%5D%5BuserId%5D=u%201",
		);
		expect(subscriptionUrl("sub_1")).toBe(
			"https://api.stripe.com/v1/subscriptions/sub_1?expand%5B0%5D=customer",
		);
	});

	it("reuses a known customer, or prefills the email for a new one", () => {
		const base = {
			priceId: "price_1",
			userId: "u1",
			tier: "supporter",
			successUrl: "https://example.com/ok",
			cancelUrl: "https://example.com/no",
		};
		expect(checkoutParams({ ...base, customerId: "cus_1", email: "a@example.com" })).toMatchObject({
			customer: "cus_1",
			customer_email: undefined,
			client_reference_id: "u1",
			subscription_data: { metadata: { userId: "u1", tier: "supporter" } },
		});
		expect(checkoutParams({ ...base, customerId: null, email: "a@example.com" })).toMatchObject({
			customer: undefined,
			customer_email: "a@example.com",
		});
	});
});

describe("emails", () => {
	it("normalizes", () => {
		expect(normalizeEmail(" Reader@Example.COM ")).toBe("reader@example.com");
		expect(normalizeEmail("not an email")).toBeNull();
	});
});
