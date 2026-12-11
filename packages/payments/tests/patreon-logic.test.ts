import { hmacMd5, md5, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { RENEWAL_LEEWAY_MS } from "../src/access.js";
import type { Grant } from "../src/ledger.js";
import {
	LINK_TTL_MS,
	linkedEmailKey,
	linkMessage,
	signLinkToken,
	verifyLinkToken,
	withToken,
} from "../src/links.js";
import {
	addMonths,
	campaignMembersUrl,
	memberAccess,
	memberGrant,
	memberUrl,
	type PatreonMember,
	patreonAction,
	patreonEventId,
	readCampaigns,
	readMember,
	readMemberDocument,
	readMembersPage,
	reconcileDecision,
	UNDATED_WINDOW_MS,
	verifyPatreonSignature,
} from "../src/providers/patreon.js";
import { parseSettings, patreonReady, settingsProblems } from "../src/settings.js";
import { parseTierInput, patreonTiers, type Tier } from "../src/tiers.js";
import {
	CAMPAIGN_ID,
	DOCS_MEMBERS_EXAMPLE,
	DOCS_WEBHOOK_EXAMPLE,
	MEMBER_A,
	type MemberShape,
	memberDocument,
	TIER_BASIC,
	TIER_PLUS,
} from "./patreon-samples.js";

const DAY = 86_400_000;
const NOW = new Date("2027-01-10T12:00:00.000Z");

describe("Patreon signatures", () => {
	// Reference values computed outside this code (Python hmac/hashlib, md5).
	const secret = "pw_unitTestWebhookSecret";
	const body = utf8('{"data":{"id":"03ca69c3-ebea-4b9a-8fac-e4a837873254","type":"member"}}');
	const expected = "187c4c61c4803d78632cde452bd7b75b";

	it("matches the reference HMAC-MD5", () => {
		expect(toHex(hmacMd5(secret, body))).toBe(expected);
		// RFC 2104 keys longer than a block are hashed first.
		expect(toHex(hmacMd5("k".repeat(100), "what do ya want for nothing?"))).toBe(
			"40c6ded59cb72315e192ffffd6962c8f",
		);
		expect(toHex(md5(utf8("")))).toBe("d41d8cd98f00b204e9800998ecf8427e");
	});

	it("accepts the hex digest in either case", () => {
		expect(verifyPatreonSignature(secret, expected, body)).toBe(true);
		expect(verifyPatreonSignature(secret, ` ${expected.toUpperCase()} `, body)).toBe(true);
	});

	it("rejects wrong secrets, changed bodies and malformed headers", () => {
		expect(verifyPatreonSignature("pw_someoneElse", expected, body)).toBe(false);
		expect(verifyPatreonSignature(secret, expected, utf8('{"data":{}}'))).toBe(false);
		expect(verifyPatreonSignature(secret, undefined, body)).toBe(false);
		expect(verifyPatreonSignature(secret, `${expected}00`, body)).toBe(false);
		expect(verifyPatreonSignature("", expected, body)).toBe(false);
	});

	it("derives a stable event ID from the trigger and the body", async () => {
		// SHA-256("members:update\n" + body), first 32 hex digits (Python hashlib).
		expect(await patreonEventId("members:update", body)).toBe("112b1d5c376b6dcd5cc26e0d08d3ca1c");
		expect(await patreonEventId("members:create", body)).not.toBe(
			await patreonEventId("members:update", body),
		);
	});
});

describe("Patreon events", () => {
	it("re-reads the member behind members:* triggers", () => {
		expect(patreonAction("members:create", DOCS_WEBHOOK_EXAMPLE)).toEqual({
			kind: "member",
			memberId: "d485d5ac-6c82-42c6-9c08-c50cf01b73d7",
		});
		expect(patreonAction("members:pledge:delete", DOCS_WEBHOOK_EXAMPLE)).toMatchObject({
			kind: "member",
		});
	});

	it("ignores posts, the retired pledges:* triggers and payloads without a member", () => {
		expect(patreonAction("posts:publish", { data: { type: "post", id: "1" } })).toEqual({
			kind: "ignore",
			note: "Not used: posts:publish.",
		});
		expect(patreonAction("pledges:create", DOCS_WEBHOOK_EXAMPLE)).toMatchObject({
			kind: "ignore",
		});
		expect(patreonAction("members:update", { data: { type: "user", id: "1" } })).toEqual({
			kind: "ignore",
			note: "No member in the payload.",
		});
	});
});

describe("Patreon members", () => {
	it("reads the docs' webhook example (a free member)", () => {
		expect(readMember(DOCS_WEBHOOK_EXAMPLE.data)).toEqual({
			id: "d485d5ac-6c82-42c6-9c08-c50cf01b73d7",
			userId: "987654321",
			campaignId: CAMPAIGN_ID,
			email: null,
			patronStatus: null,
			lastChargeStatus: null,
			lastChargeDate: null,
			nextChargeDate: null,
			cadenceMonths: null,
			isFreeTrial: false,
			isGifted: false,
			tierIds: [],
		});
	});

	it("reads the docs' campaign members example and its cursor", () => {
		const page = readMembersPage(DOCS_MEMBERS_EXAMPLE);
		expect(page).toMatchObject({ next: "12345678ab1231cdefg", total: 100 });
		expect(page?.members[0]).toMatchObject({
			id: "03ca69c3-ebea-4b9a-8fac-e4a837873254",
			userId: null,
			patronStatus: "active_patron",
			lastChargeStatus: "Paid",
			lastChargeDate: Date.parse("2018-04-01T21:28:06+00:00"),
			tierIds: [TIER_BASIC],
		});
		expect(
			readMembersPage({ data: [], meta: { pagination: { cursors: { next: null } } } }),
		).toEqual({ members: [], next: null, total: null });
		expect(readMembersPage({ errors: [] })).toBeNull();
	});

	it("reads a member document with email, cadence and tiers", () => {
		const member = readMemberDocument(
			memberDocument({ tiers: [TIER_PLUS, TIER_BASIC], cadence: 12, email: " A@Example.COM " }),
		);
		expect(member).toMatchObject({
			id: MEMBER_A,
			userId: "1001",
			campaignId: CAMPAIGN_ID,
			email: "a@example.com",
			cadenceMonths: 12,
			tierIds: [TIER_BASIC, TIER_PLUS],
		});
		expect(readMemberDocument({ data: { type: "member", id: "not-a-uuid" } })).toBeNull();
	});

	it("builds the API URLs it asks for", () => {
		expect(memberUrl(MEMBER_A)).toBe(
			`https://www.patreon.com/api/oauth2/v2/members/${MEMBER_A}?include=currently_entitled_tiers,user,campaign&fields%5Bmember%5D=email,patron_status,last_charge_date,last_charge_status,next_charge_date,pledge_cadence,is_free_trial,is_gifted,currently_entitled_amount_cents`,
		);
		expect(campaignMembersUrl(CAMPAIGN_ID, "abc+/=")).toMatch(
			/\/campaigns\/123456\/members\?include=currently_entitled_tiers,user&fields%5Bmember%5D=.+&page%5Bcount%5D=100&page%5Bcursor%5D=abc%2B%2F%3D$/,
		);
	});

	it("reads campaigns and their tiers", () => {
		expect(
			readCampaigns({
				data: [
					{
						type: "campaign",
						id: CAMPAIGN_ID,
						attributes: { creation_name: "A Project", url: "https://www.patreon.com/a" },
						relationships: { tiers: { data: [{ id: TIER_BASIC, type: "tier" }] } },
					},
				],
				included: [
					{
						type: "tier",
						id: TIER_BASIC,
						attributes: { title: "Supporter", amount_cents: 500, published: true },
					},
				],
			}),
		).toEqual([
			{
				id: CAMPAIGN_ID,
				name: "A Project",
				url: "https://www.patreon.com/a",
				tiers: [{ id: TIER_BASIC, title: "Supporter", amountCents: 500, published: true }],
			},
		]);
	});
});

describe("Patreon access", () => {
	const options = { graceDays: 3, now: NOW };
	function member(shape: MemberShape = {}): PatreonMember {
		const base: PatreonMember = {
			id: MEMBER_A,
			userId: "1001",
			campaignId: CAMPAIGN_ID,
			email: "patron@example.com",
			patronStatus: "active_patron",
			lastChargeStatus: "Paid",
			lastChargeDate: NOW.getTime() - 5 * DAY,
			nextChargeDate: NOW.getTime() + 25 * DAY,
			cadenceMonths: 1,
			isFreeTrial: false,
			isGifted: false,
			tierIds: [TIER_BASIC],
		};
		return {
			...base,
			...(shape.patronStatus !== undefined ? { patronStatus: shape.patronStatus } : {}),
			...(shape.lastChargeStatus !== undefined ? { lastChargeStatus: shape.lastChargeStatus } : {}),
			...(shape.lastChargeDate !== undefined ? { lastChargeDate: shape.lastChargeDate } : {}),
			...(shape.nextChargeDate !== undefined ? { nextChargeDate: shape.nextChargeDate } : {}),
			...(shape.cadence !== undefined ? { cadenceMonths: shape.cadence } : {}),
			...(shape.tiers !== undefined ? { tierIds: shape.tiers } : {}),
		};
	}
	const at = (ms: number) => new Date(ms).toISOString();

	it("gives active patrons access to the next charge, plus leeway", () => {
		const next = NOW.getTime() + 25 * DAY;
		expect(memberAccess(member(), options)).toEqual({
			status: "active",
			validUntil: at(next + RENEWAL_LEEWAY_MS),
			periodEnd: at(next),
			cancelAtPeriodEnd: false,
		});
		// No next charge date (an annual downgrade): the last charge plus the cadence.
		const charged = Date.parse("2026-12-31T10:00:00.000Z");
		const yearly = memberAccess(
			member({ nextChargeDate: null, lastChargeDate: charged, cadence: 12 }),
			options,
		);
		expect(yearly.periodEnd).toBe("2027-12-31T10:00:00.000Z");
		expect(memberAccess(member({ lastChargeStatus: "Pending" }), options).status).toBe("active");
	});

	it("gives gifts and trials without dates a window the reconcile renews", () => {
		expect(
			memberAccess(
				member({ lastChargeStatus: null, lastChargeDate: null, nextChargeDate: null }),
				options,
			),
		).toEqual({
			status: "active",
			validUntil: at(NOW.getTime() + UNDATED_WINDOW_MS),
			periodEnd: null,
			cancelAtPeriodEnd: false,
		});
	});

	it("keeps access for the grace period after a declined charge", () => {
		const yesterday = NOW.getTime() - DAY;
		const declined = member({
			patronStatus: "declined_patron",
			lastChargeStatus: "Declined",
			lastChargeDate: yesterday,
		});
		expect(memberAccess(declined, options)).toMatchObject({
			status: "active",
			validUntil: at(yesterday + 3 * DAY),
		});
		expect(memberAccess(declined, { graceDays: 0, now: NOW }).status).toBe("ended");
		expect(
			memberAccess(member({ lastChargeStatus: "Declined", lastChargeDate: yesterday }), options)
				.validUntil,
		).toBe(at(yesterday + 3 * DAY));
		expect(
			memberAccess(
				member({ patronStatus: "declined_patron", lastChargeDate: NOW.getTime() - 5 * DAY }),
				options,
			).status,
		).toBe("ended");
	});

	it("lets former patrons finish a paid period, and no longer", () => {
		const charged = NOW.getTime() - 10 * DAY;
		expect(
			memberAccess(member({ patronStatus: "former_patron", lastChargeDate: charged }), options),
		).toMatchObject({
			status: "active",
			validUntil: at(addMonths(charged, 1)),
			cancelAtPeriodEnd: true,
		});
		expect(
			memberAccess(
				member({ patronStatus: "former_patron", lastChargeDate: charged, tiers: [] }),
				options,
			).status,
		).toBe("ended");
		expect(
			memberAccess(
				member({ patronStatus: "former_patron", lastChargeDate: NOW.getTime() - 40 * DAY }),
				options,
			).status,
		).toBe("ended");
	});

	it("ends access for refunds, fraud and free members", () => {
		for (const status of ["Refunded", "Refunded by Patreon", "Fraud"]) {
			expect(memberAccess(member({ lastChargeStatus: status }), options).status).toBe("ended");
		}
		expect(memberAccess(member({ patronStatus: null }), options).status).toBe("ended");
		expect(memberAccess(member({ patronStatus: "something_new" }), options).status).toBe("ended");
	});

	it("adds calendar months, keeping the day where it can", () => {
		expect(new Date(addMonths(Date.parse("2027-01-31T08:00:00Z"), 1)).toISOString()).toBe(
			"2027-02-28T08:00:00.000Z",
		);
		expect(new Date(addMonths(Date.parse("2027-11-15T00:00:00Z"), 3)).toISOString()).toBe(
			"2028-02-15T00:00:00.000Z",
		);
	});
});

describe("reconcile decisions", () => {
	function grant(overrides: Partial<Grant> = {}): Grant {
		const member: PatreonMember & { userId: string } = {
			id: MEMBER_A,
			userId: "1001",
			campaignId: null,
			email: null,
			patronStatus: "active_patron",
			lastChargeStatus: "Paid",
			lastChargeDate: NOW.getTime() - 5 * DAY,
			nextChargeDate: NOW.getTime() + 25 * DAY,
			cadenceMonths: 1,
			isFreeTrial: false,
			isGifted: false,
			tierIds: [TIER_BASIC],
		};
		const access = memberAccess(member, { graceDays: 3, now: NOW });
		return { ...memberGrant(member, access, NOW.getTime(), NOW), ...overrides };
	}
	const later = NOW.getTime() + 1000;

	it("creates grants that give access, and only those", () => {
		expect(reconcileDecision(null, grant(), NOW)).toBe("create");
		expect(reconcileDecision(null, grant({ status: "ended" }), NOW)).toBe("skip");
	});

	it("updates what changed and leaves the rest", () => {
		const stored = grant();
		expect(reconcileDecision(stored, grant({ sourceUpdatedAt: later }), NOW)).toBe("skip");
		expect(
			reconcileDecision(
				stored,
				grant({ sourceUpdatedAt: later, status: "ended", providerStatus: "former_patron" }),
				NOW,
			),
		).toBe("update");
		expect(
			reconcileDecision(
				stored,
				grant({ sourceUpdatedAt: later, refs: [`patreon:${TIER_PLUS}`] }),
				NOW,
			),
		).toBe("update");
		// Never older state over newer.
		expect(
			reconcileDecision(
				stored,
				grant({ sourceUpdatedAt: NOW.getTime() - 1, status: "ended" }),
				NOW,
			),
		).toBe("skip");
	});

	it("renews an undated grant only when it ends within two weeks", () => {
		const undated = (until: number, sourceUpdatedAt = NOW.getTime()) =>
			grant({ periodEnd: null, validUntil: new Date(until).toISOString(), sourceUpdatedAt });
		const desired = undated(NOW.getTime() + 35 * DAY, later);
		expect(reconcileDecision(undated(NOW.getTime() + 30 * DAY), desired, NOW)).toBe("skip");
		expect(reconcileDecision(undated(NOW.getTime() + 10 * DAY), desired, NOW)).toBe("update");
	});
});

const RENEWAL_MISSING =
	"Add the client ID, the client secret and the Creator's Refresh Token from Patreon's client page, so the plugin renews the Patreon access token by itself. Until then it uses the access token as pasted, and Patreon stops answering when it expires.";

describe("Patreon settings and tiers", () => {
	it("parses and checks the Patreon settings", () => {
		const settings = parseSettings([
			{ key: "patreonAccessToken", value: " creatorToken_abc123XYZ " },
			{ key: "patreonWebhookSecret", value: "pw_secretValue123" },
			{ key: "patreonCampaignId", value: 123456 },
		]);
		expect(settings).toMatchObject({
			patreonAccessToken: "creatorToken_abc123XYZ",
			patreonWebhookSecret: "pw_secretValue123",
			patreonCampaignId: "123456",
		});
		expect(patreonReady(settings)).toBe(true);
		expect(
			parseSettings([{ key: "patreonCampaignId", value: "my-campaign" }]).patreonCampaignId,
		).toBe(null);
	});

	it("reports Patreon problems only once Patreon is partly set up", () => {
		// Nothing set up: one problem naming every provider, and none of Patreon's own.
		expect(settingsProblems([])).toEqual([
			"Set up a payment provider to take payments: Stripe (an API key and a webhook signing secret), Patreon or Ko-fi.",
		]);
		// Patreon only: Stripe isn't nagged about.
		expect(
			settingsProblems([
				{ key: "patreonAccessToken", value: "creatorToken_abc123XYZ" },
				{ key: "patreonCampaignId", value: "12x" },
			]),
		).toEqual([
			"Add the Patreon webhook secret, or Patreon memberships won't unlock anything.",
			"The Patreon campaign ID should be a number.",
			RENEWAL_MISSING,
		]);
		// Set up as before token renewal: it works, and the overview says what's missing.
		expect(
			settingsProblems([
				{ key: "patreonAccessToken", value: "creatorToken_abc123XYZ" },
				{ key: "patreonWebhookSecret", value: "pw_secretValue123" },
				{ key: "patreonCampaignId", value: "123456" },
			]),
		).toEqual([RENEWAL_MISSING]);
		const complete = [
			{ key: "patreonClientId", value: "clientId_example12345" },
			{ key: "patreonClientSecret", value: "clientSecret_example12345" },
			{ key: "patreonAccessToken", value: "creatorToken_abc123XYZ" },
			{ key: "patreonRefreshToken", value: "refreshToken_abc123XYZ" },
			{ key: "patreonWebhookSecret", value: "pw_secretValue123" },
			{ key: "patreonCampaignId", value: "123456" },
		];
		expect(settingsProblems(complete)).toEqual([]);
		expect(
			settingsProblems([
				...complete.filter((entry) => entry.key !== "patreonRefreshToken"),
				{ key: "patreonClientId", value: "bad id" },
				{ key: "alertEmail", value: "not an address" },
			]),
		).toEqual([
			"The Patreon client ID doesn't look like one.",
			"Add the client ID and the Creator's Refresh Token from Patreon's client page, so the plugin renews the Patreon access token by itself. Until then it uses the access token as pasted, and Patreon stops answering when it expires.",
			"The alert email isn't an email address, so no alerts are sent until it is.",
		]);
		expect(parseSettings([{ key: "alertEmail", value: " Creator@Example.com " }]).alertEmail).toBe(
			"creator@example.com",
		);
	});

	it("maps each Patreon tier to one site tier", () => {
		const supporter: Tier = {
			slug: "supporter",
			name: "Supporter",
			rank: 1,
			description: null,
			refs: ["stripe:price_basic", `patreon:${TIER_BASIC}`],
			updatedAt: NOW.toISOString(),
		};
		expect(patreonTiers(supporter)).toEqual([TIER_BASIC]);
		expect(
			parseTierInput(
				{ slug: "patron", name: "Patron", rank: 2, patreonTiers: `${TIER_PLUS}, ${TIER_PLUS}` },
				[supporter],
				NOW,
			),
		).toMatchObject({ ok: true, tier: { refs: [`patreon:${TIER_PLUS}`] } });
		expect(
			parseTierInput(
				{ slug: "patron", name: "Patron", rank: 2, patreonTiers: [TIER_BASIC] },
				[supporter],
				NOW,
			),
		).toEqual({ ok: false, error: "patreon-tier-in-use", detail: "supporter" });
		expect(
			parseTierInput(
				{ slug: "patron", name: "Patron", rank: 2, patreonTiers: ["tier_1"] },
				[],
				NOW,
			),
		).toEqual({ ok: false, error: "invalid-patreon-tier", detail: "tier_1" });
		expect(
			parseTierInput(
				{ slug: "both", name: "Both", rank: 1, stripePrices: ["price_x"], patreonTiers: 777 },
				[],
				NOW,
			),
		).toMatchObject({ ok: true, tier: { refs: ["stripe:price_x", "patreon:777"] } });
	});
});

describe("linked-email tokens", () => {
	const key = "0123456789abcdef0123456789abcdef";
	const now = NOW.getTime();

	it("keys addresses by their SHA-256", async () => {
		// Python: hashlib.sha256(b"reader@example.com").hexdigest()
		expect(await linkedEmailKey("reader@example.com")).toBe(
			"d108b279434fe1d54ac0f1da633564604b26c2e0e221d108b0fbadb87aba02c0",
		);
	});

	it("works for the account that asked, until it expires", async () => {
		const emailKey = await linkedEmailKey("other@example.com");
		const token = await signLinkToken(key, emailKey, "user-1", now + LINK_TTL_MS);
		expect(token).toMatch(/^[0-9a-f]{64}\.\d+\.[a-z2-7]{32}$/);
		expect(await verifyLinkToken(key, token, "user-1", now)).toEqual({ ok: true, emailKey });
		expect(await verifyLinkToken(key, token, "user-2", now)).toEqual({
			ok: false,
			error: "invalid-token",
		});
		expect(await verifyLinkToken(key, token, "user-1", now + LINK_TTL_MS + 1000)).toEqual({
			ok: false,
			error: "expired",
		});
		expect(await verifyLinkToken("f".repeat(32), token, "user-1", now)).toMatchObject({
			ok: false,
		});
		const [hash, expires, signature] = token.split(".");
		const later = `${hash}.${Number(expires) + 3600}.${signature}`;
		expect(await verifyLinkToken(key, later, "user-1", now)).toMatchObject({ ok: false });
		expect(await verifyLinkToken(key, "nope", "user-1", now)).toMatchObject({ ok: false });
	});

	it("writes the link into the page URL and the email", () => {
		expect(withToken("https://example.com/account/emails/confirm", "a.b.c")).toBe(
			"https://example.com/account/emails/confirm?token=a.b.c",
		);
		expect(withToken("https://example.com/confirm?x=1", "a.b.c")).toBe(
			"https://example.com/confirm?x=1&token=a.b.c",
		);
		const message = linkMessage({
			site: "Demo <Site>",
			email: "other@example.com",
			url: "https://example.com/c?token=a.b.c",
			hours: 24,
		});
		expect(message.subject).toBe("Confirm your email address for Demo <Site>");
		expect(message.text).toContain("https://example.com/c?token=a.b.c");
		expect(message.html).toContain("Demo &lt;Site&gt;");
		expect(message.html).toContain('href="https://example.com/c?token=a.b.c"');
	});
});
