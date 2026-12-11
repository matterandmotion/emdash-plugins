import { beforeEach, describe, expect, it } from "vitest";
import { applyHold, decideAccess, heldUntil } from "../src/access.js";
import type { Grant } from "../src/ledger.js";
import { alertIfDue, breakAlert } from "../src/patreon-hold.js";
import {
	blankConnection,
	CONNECTION_KEY,
	CONNECTION_TASK,
	forgetHold,
	HOLD_MS,
	type PatreonConnection,
} from "../src/patreon-record.js";
import { campaignMembersUrl, webhooksUrl, webhookUrl } from "../src/providers/patreon.js";
import { parseSettings } from "../src/settings.js";
import type { Tier } from "../src/tiers.js";
import {
	type Answer,
	countingContext,
	type Doc,
	hook,
	LIMIT,
	type Options,
	run,
} from "./counting.js";
import {
	CAMPAIGN_ID,
	MEMBER_A,
	membersPage,
	patreonError,
	RENEWAL,
	TIER_BASIC,
	webhooksList,
} from "./patreon-samples.js";

/**
 * A broken Patreon connection: what starts and ends a break, the hold that
 * keeps Patreon supporters' access meanwhile (access checks and the hourly
 * sweep), the follow-up task (alert, webhook check), and the alert.
 */

const DAY = 86_400_000;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const ahead = (ms: number) => new Date(NOW + ms).toISOString();
const MEMBERS = campaignMembersUrl(CAMPAIGN_ID, null);
const WEBHOOK_URI = "https://example.com/_emdash/api/plugins/mm-payments/webhooks/patreon";

function grant(overrides: Partial<Grant> = {}): Grant {
	return {
		provider: "patreon",
		kind: "membership",
		sourceId: MEMBER_A,
		customer: "patreon:1001",
		refs: [`patreon:${TIER_BASIC}`],
		status: "active",
		providerStatus: "active_patron",
		validUntil: ago(DAY),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		revokedReason: null,
		revokedAt: null,
		createdAt: ago(60 * DAY),
		updatedAt: ago(60 * DAY),
		...overrides,
	} as Grant;
}

const TIER: Tier = {
	slug: "supporter",
	name: "Supporter",
	rank: 1,
	description: null,
	refs: [`patreon:${TIER_BASIC}`, "stripe:price_basic", "kofi:Gold"],
	updatedAt: ago(0),
};

/** A record with an open break, `days` old. */
function broken(days: number, extra: Partial<PatreonConnection> = {}): PatreonConnection {
	const brokenAt = NOW - days * DAY;
	return {
		...blankConnection(ago(90 * DAY)),
		brokenAt: new Date(brokenAt).toISOString(),
		breakCause: "refused",
		holdUntil: new Date(brokenAt + HOLD_MS).toISOString(),
		...extra,
	};
}

function world(options: Options & { members?: Answer[] } = {}) {
	const responses = new Map<string, Answer | Answer[]>(options.responses ?? []);
	if (options.members) responses.set(MEMBERS, options.members);
	const created = countingContext({
		...options,
		responses,
		settings: {
			patreonAccessToken: RENEWAL.accessToken,
			patreonWebhookSecret: "pw_budgetSecret1",
			patreonCampaignId: CAMPAIGN_ID,
			alertEmail: "creator@example.com",
			...options.settings,
		},
	});
	return {
		...created,
		responses,
		record: () => created.doc("connections", CONNECTION_KEY) as PatreonConnection | undefined,
		cron: (name: string) => hook(created, "cron", { name, scheduledAt: new Date().toISOString() }),
		tasks: () => created.seen.scheduled.map((task) => task.name),
	};
}

beforeEach(() => forgetHold());

describe("the hold on Patreon grants", () => {
	const hold = { brokenAt: ago(3 * DAY), until: ahead(11 * DAY) };
	const now = new Date(NOW);

	it("keeps Patreon grants that were valid when it broke, until the hold ends", () => {
		expect(heldUntil(grant(), hold, now)).toBe(hold.until);
		const [held] = applyHold([grant()], hold, now);
		expect(held?.validUntil).toBe(hold.until);
		expect(decideAccess([grant()], [TIER], "supporter", now).allowed).toBe(false);
		expect(decideAccess(applyHold([grant()], hold, now), [TIER], "supporter", now).allowed).toBe(
			true,
		);
	});

	it("leaves alone grants that ended before the break, began after it, or were revoked", () => {
		expect(heldUntil(grant({ validUntil: ago(5 * DAY) }), hold, now)).toBeNull();
		expect(heldUntil(grant({ createdAt: ago(2 * DAY), validUntil: ago(DAY / 2) }), hold, now)).toBe(
			null,
		);
		expect(
			heldUntil(grant({ revokedReason: "refunded", revokedAt: ago(DAY) }), hold, now),
		).toBeNull();
		expect(heldUntil(grant({ status: "ended" }), hold, now)).toBeNull();
		// Still valid: nothing to hold.
		expect(heldUntil(grant({ validUntil: ahead(DAY) }), hold, now)).toBeNull();
	});

	it("never touches Stripe, Ko-fi or manual grants", () => {
		for (const provider of ["stripe", "kofi", "manual"] as const) {
			const other = grant({ provider, refs: ["stripe:price_basic"] });
			expect(heldUntil(other, hold, now)).toBeNull();
			expect(applyHold([other], hold, now)[0]).toBe(other);
		}
	});

	it("ends when the hold's 14 days are over", () => {
		expect(heldUntil(grant(), { brokenAt: ago(15 * DAY), until: ago(DAY) }, now)).toBeNull();
	});
});

describe("access checks during a hold", () => {
	function reader(options: Options = {}) {
		const w = world(options);
		w.seed("tiers", "supporter", TIER as unknown as Doc);
		w.seed("customers", "patreon:1001", {
			provider: "patreon",
			providerId: "1001",
			email: "patron@example.com",
			userId: "user-1",
			createdAt: ago(60 * DAY),
			updatedAt: ago(60 * DAY),
		});
		w.seed("grants", `patreon:${MEMBER_A}`, grant() as unknown as Doc);
		return w;
	}
	const input = { userId: "user-1", email: "patron@example.com", tier: "supporter" };

	it("lets a held Patreon supporter in, reading the record once a minute at most", async () => {
		const w = reader();
		w.seed("connections", CONNECTION_KEY, broken(3) as unknown as Doc);
		const cold = await run(w, "access/check", input);
		expect(cold.result).toMatchObject({ allowed: true });
		const warm = await run(w, "access/check", input);
		expect(warm.result).toMatchObject({ allowed: true });
		// The second check found the hold in memory: one call fewer.
		expect(warm.calls).toBe(cold.calls - 1);
		expect(cold.calls).toBeLessThan(LIMIT);
	});

	it("doesn't once the hold is over, or without a break", async () => {
		const over = reader();
		over.seed("connections", CONNECTION_KEY, broken(15) as unknown as Doc);
		expect((await run(over, "access/check", input)).result).toMatchObject({ allowed: false });
		forgetHold();
		const none = reader();
		expect((await run(none, "access/check", input)).result).toMatchObject({ allowed: false });
	});

	it("makes no extra call for readers whose grants are current", async () => {
		const w = reader();
		w.seed("grants", `patreon:${MEMBER_A}`, grant({ validUntil: ahead(DAY) }) as unknown as Doc);
		const before = await run(w, "access/check", input);
		w.seed("connections", CONNECTION_KEY, broken(3) as unknown as Doc);
		forgetHold();
		const during = await run(w, "access/check", input);
		expect(during.calls).toBe(before.calls);
	});
});

describe("the hourly sweep during a hold", () => {
	function seeded(record: PatreonConnection | null) {
		const w = world();
		if (record) w.seed("connections", CONNECTION_KEY, record as unknown as Doc);
		const grants: Array<[string, Partial<Grant>]> = [
			["patreon:held", { sourceId: "held", validUntil: ago(DAY) }],
			["patreon:before", { sourceId: "before", validUntil: ago(5 * DAY) }],
			["stripe:sub_1", { provider: "stripe", kind: "subscription", validUntil: ago(DAY) }],
			["kofi:k1", { provider: "kofi", validUntil: ago(DAY) }],
			["manual:m1", { provider: "manual", kind: "membership", validUntil: ago(DAY) }],
		];
		for (const [key, overrides] of grants) {
			w.seed("grants", key, grant(overrides) as unknown as Doc);
		}
		return w;
	}
	const status = (w: ReturnType<typeof seeded>, key: string) =>
		(w.doc("grants", key) as Grant | undefined)?.status;

	it("leaves held Patreon grants active and ends the rest", async () => {
		const w = seeded(broken(3));
		const { calls } = await w.cron("sweep");
		expect(calls).toBeLessThan(LIMIT);
		expect(status(w, "patreon:held")).toBe("active");
		for (const key of ["patreon:before", "stripe:sub_1", "kofi:k1", "manual:m1"]) {
			expect(status(w, key), key).toBe("ended");
		}
	});

	it("ends them once the hold is over, and without a break", async () => {
		for (const record of [broken(15), null]) {
			forgetHold();
			const w = seeded(record);
			await w.cron("sweep");
			expect(status(w, "patreon:held")).toBe("ended");
			expect(status(w, "stripe:sub_1")).toBe("ended");
		}
	});
});

describe("breaks in the nightly check", () => {
	it("starts a break when Patreon refuses the token, then fixes it and ends the hold after a full check", async () => {
		const w = world({
			members: [{ status: 401, body: patreonError(401, "The access token is invalid.") }],
		});
		await w.cron("patreon-reconcile");
		const opened = w.record();
		expect(opened).toMatchObject({ breakCause: "refused", fixedAt: null });
		expect(Date.parse(opened?.holdUntil ?? "") - Date.parse(opened?.brokenAt ?? "")).toBe(HOLD_MS);
		// The alert goes out from the connection task.
		expect(w.tasks()).toContain(CONNECTION_TASK);
		await w.cron(CONNECTION_TASK);
		expect(w.seen.emails).toHaveLength(1);
		await w.cron(CONNECTION_TASK);
		expect(w.seen.emails).toHaveLength(1);

		// Another refused night doesn't move the break or extend the hold.
		await w.cron("patreon-reconcile");
		expect(w.record()).toMatchObject({ brokenAt: opened?.brokenAt, holdUntil: opened?.holdUntil });

		// Fixed: the page is read, the pass started over, and the full check ends the hold.
		w.seen.scheduled.length = 0;
		w.responses.set(MEMBERS, [{ body: membersPage([{ id: MEMBER_A }], null) }]);
		await w.cron("patreon-reconcile");
		expect(w.record()).toMatchObject({ brokenAt: null, holdUntil: null, fixedAt: null });
		expect(w.tasks()).toContain(CONNECTION_TASK);
		expect(w.doc("grants", `patreon:${MEMBER_A}`)).toMatchObject({ status: "active" });
	});

	it("doesn't start a break when Patreon is busy or unreachable", async () => {
		for (const answer of [
			{ status: 503, body: patreonError(503, "Service unavailable") },
			{ status: 429, body: patreonError(429, "Too many requests") },
			{ body: null, throws: true },
		] as Answer[]) {
			const w = world({ members: [answer] });
			await w.cron("patreon-reconcile");
			expect(w.record()?.brokenAt ?? null).toBeNull();
			expect(w.tasks()).toContain("patreon-reconcile-next");
			expect(w.tasks()).not.toContain(CONNECTION_TASK);
		}
	});

	it("starts the pass over when the fix comes partway through it", async () => {
		const page1 = membersPage([{ id: MEMBER_A }], "c1");
		const page2 = membersPage(
			[{ id: "0b1f6a2e-4c3d-4e5f-8a9b-0c1d2e3f4a5c", userId: "1002" }],
			null,
		);
		const w = world({
			responses: new Map<string, Answer | Answer[]>([
				[campaignMembersUrl(CAMPAIGN_ID, "c1"), [{ body: page2 }]],
			]),
			members: [{ body: page1 }],
		});
		// A pass that read page 1 before the break, then broke on page 2.
		w.seed("connections", CONNECTION_KEY, broken(2) as unknown as Doc);
		await w.ctx.kv.set("state:patreon-reconcile", {
			pass: {
				startedAt: ago(3 * DAY),
				cursor: "c1",
				skip: 0,
				pages: 1,
				members: 1,
				written: 1,
				closed: 0,
			},
			lastRun: null,
			lastPass: null,
		});
		await w.cron("patreon-reconcile-next");
		const state = (await w.ctx.kv.get("state:patreon-reconcile")) as {
			pass: null;
			lastPass: { startedAt: string; pages: number };
		};
		// Page 2 worked, so the pass started over from page 1 and read both.
		expect(w.seen.requests.map((request) => request.url)).toEqual([
			campaignMembersUrl(CAMPAIGN_ID, "c1"),
			MEMBERS,
			campaignMembersUrl(CAMPAIGN_ID, "c1"),
		]);
		expect(state.pass).toBeNull();
		expect(state.lastPass.pages).toBe(2);
		expect(w.record()?.brokenAt).toBeNull();
	});
});

describe("the follow-up task after a fix", () => {
	function fixed(answers: Array<[string, Answer | Answer[]]>) {
		const w = world({ responses: new Map(answers) });
		w.seed("connections", CONNECTION_KEY, broken(2, { fixedAt: ago(1000) }) as unknown as Doc);
		return w;
	}

	it("unpauses this site's webhook and starts a full check", async () => {
		const w = fixed([
			[
				webhooksUrl(),
				{
					body: webhooksList([
						{ id: "11", uri: "https://other.example.com/hook", paused: true },
						{ id: "12", uri: WEBHOOK_URI, paused: "true", failures: 40 },
					]),
				},
			],
			[webhookUrl("12"), { body: { data: { type: "webhook", id: "12" } } }],
		]);
		const { calls } = await w.cron(CONNECTION_TASK);
		expect(calls).toBeLessThan(LIMIT);
		const patch = w.seen.requests.find((request) => request.method === "PATCH");
		expect(patch?.url).toBe(webhookUrl("12"));
		expect(JSON.parse(patch?.body ?? "{}")).toEqual({
			data: {
				type: "webhook",
				id: "12",
				attributes: {
					paused: false,
					uri: WEBHOOK_URI,
					triggers: ["members:pledge:create", "members:update"],
				},
			},
		});
		expect(w.record()?.webhookCheck?.result).toContain("unpaused");
		expect(w.tasks()).toContain("patreon-reconcile-next");
		// Once is enough.
		await w.cron(CONNECTION_TASK);
		expect(w.seen.requests.filter((request) => request.method === "PATCH")).toHaveLength(1);
	});

	it("says what it found when the webhook isn't paused, isn't listed, or can't be read", async () => {
		const cases: Array<[Answer, string]> = [
			[{ body: webhooksList([{ id: "12", uri: WEBHOOK_URI, paused: false }]) }, "wasn't paused"],
			[{ body: webhooksList([]) }, "unpause it there"],
			[{ status: 403, body: patreonError(403, "Forbidden") }, "didn't let the plugin read"],
		];
		for (const [answer, expected] of cases) {
			const w = fixed([[webhooksUrl(), answer]]);
			await w.cron(CONNECTION_TASK);
			expect(w.record()?.webhookCheck?.result).toContain(expected);
			expect(w.seen.requests.some((request) => request.method === "PATCH")).toBe(false);
		}
	});
});

describe("the alert", () => {
	const settings = parseSettings([{ key: "alertEmail", value: "creator@example.com" }]);

	it("goes out at most once a day while broken", async () => {
		const w = world();
		w.seed("connections", CONNECTION_KEY, broken(1) as unknown as Doc);
		const today = new Date();
		expect(await alertIfDue(w.ctx, settings, w.record() ?? null, today)).toBe("sent");
		expect(await alertIfDue(w.ctx, settings, w.record() ?? null, today)).toBe("skipped");
		const tomorrow = new Date(today.getTime() + DAY);
		expect(await alertIfDue(w.ctx, settings, w.record() ?? null, tomorrow)).toBe("sent");
		expect(w.seen.emails).toHaveLength(2);
		const [email] = w.seen.emails as Array<{ to: string; subject: string; text: string }>;
		expect(email?.to).toBe("creator@example.com");
		expect(email?.subject).toBe("Patreon needs reconnecting on Demo");
		expect(email?.text).toContain("https://example.com/_emdash/admin/plugins/mm-payments/overview");
		expect(email?.text).toContain("Patreon supporters keep the access they had until");
		expect(email?.text).not.toContain(RENEWAL.accessToken);
	});

	it("isn't emailed without an alert address or the site's email, and not once fixed", async () => {
		const w = world();
		w.seed("connections", CONNECTION_KEY, broken(1) as unknown as Doc);
		expect(await alertIfDue(w.ctx, parseSettings([]), w.record() ?? null, new Date())).toBe(
			"logged",
		);
		expect(w.seen.emails).toHaveLength(0);
		expect(w.seen.logs.join("\n")).toContain("Set an alert email");

		const noEmail = world();
		noEmail.seed("connections", CONNECTION_KEY, broken(1) as unknown as Doc);
		const ctx = { ...noEmail.ctx, email: undefined } as unknown as typeof noEmail.ctx;
		expect(await alertIfDue(ctx, settings, noEmail.record() ?? null, new Date())).toBe("logged");
		expect(noEmail.seen.emails).toHaveLength(0);

		const fixedWorld = world();
		const record = broken(1, { fixedAt: ago(1000) });
		expect(await alertIfDue(fixedWorld.ctx, settings, record, new Date())).toBe("skipped");
	});

	it("says what broke and how to fix it, without a link when the site's URL is unknown", () => {
		const message = breakAlert({
			site: "Demo",
			cause: "reconnect",
			lastError: "Patreon refused the refresh token (invalid_grant).",
			holdUntil: ahead(10 * DAY),
			overviewUrl: null,
			renews: true,
		});
		expect(message.text).toContain("invalid_grant");
		expect(message.text).toContain("Creator's Refresh Token");
		expect(message.text).toContain("Open the Payments overview in the site's admin");
		expect(message.text).not.toContain("http://");
	});
});
