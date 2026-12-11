import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pastedFingerprint, sealPair } from "../src/patreon-auth.js";
import { blankConnection, HOLD_MS, type PatreonConnection } from "../src/patreon-record.js";
import { campaignMembersUrl, memberUrl, PATREON_TOKEN_URL } from "../src/providers/patreon.js";
import { blocksOf, type Response, textOf } from "./blocks.js";
import { createHost, json, routes, runCron, saveTier, type User } from "./host.js";
import {
	CAMPAIGN_ID,
	MEMBER_A,
	memberDocument,
	membersPage,
	patreonError,
	RENEWAL,
	RENEWAL_SETTINGS,
	renewedPair,
	TIER_BASIC,
	tokenAnswer,
	tokenError,
	webhookPayload,
} from "./patreon-samples.js";

/**
 * The creator's token renewed by the plugin, end to end through EmDash's
 * runtime with the plugin sandboxed: webhook deliveries, the nightly check,
 * the overview and the widget, the alert email, and the hold on Patreon
 * supporters' access. Patreon has no test mode: its answers are queued fakes
 * and every token and secret is made up.
 */

const DAY = 86_400_000;
const MEMBERS = campaignMembersUrl(CAMPAIGN_ID, null);
const SECRETS = [
	RENEWAL.clientSecret,
	RENEWAL.accessToken,
	RENEWAL.refreshToken,
	"pw_runtimeWebhookSecret",
	...[1, 2, 3].flatMap((n) => Object.values(renewedPair(n))),
	"accessToken_pastedAgain0003",
	"refreshToken_pastedAgain003",
];

let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
let patron: User;

beforeEach(async () => {
	host = await createHost();
	api = routes(host);
	for (const [key, value] of Object.entries(RENEWAL_SETTINGS)) {
		await host.fixtures.plugin.setting(key, value);
	}
	await host.fixtures.plugin.setting("alertEmail", "creator@example.com");
	await saveTier(host, "supporter", 1, ["stripe:price_basic", `patreon:${TIER_BASIC}`]);
	patron = (await host.fixtures.user({ email: "patron@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	await host.dispose();
});

/** A record holding renewed pair `n`, as an earlier renewal left it. */
async function seedConnection(n: number, changes: Partial<PatreonConnection> = {}) {
	const stamp = new Date(Date.now() - DAY).toISOString();
	const record: PatreonConnection = {
		...blankConnection(stamp),
		sealed: await sealPair(RENEWAL, renewedPair(n)),
		pasted: await pastedFingerprint(RENEWAL),
		expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
		revision: 5,
		importedAt: stamp,
		refreshedAt: stamp,
		attemptedAt: stamp,
		...changes,
	};
	await host.fixtures.plugin.storage("connections", "patreon", record);
}

const record = () =>
	host.inspect.storage.get("connections", "patreon") as Promise<PatreonConnection | null>;

function requests() {
	return api.patreonRequests().map((request) => ({
		method: request.method,
		url: request.url,
		authorization: new Headers(request.headers).get("authorization"),
		body: request.body ? new TextDecoder().decode(request.body) : "",
		contentType: new Headers(request.headers).get("content-type"),
	}));
}

const load = (page: string) => host.admin.loadPage(page) as Promise<Response>;
const act = (page: string, action: string) => host.admin.act(page, action, {}) as Promise<Response>;

describe("renewing through webhook deliveries", () => {
	it("imports the pasted values, renews them at once, and reads the member with the new token", async () => {
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(1)));
		await api.patreonHas({ email: patron.email });
		const delivered = await api.deliver("members:pledge:create", webhookPayload());
		expect(delivered.status).toBe(200);

		const [token, member] = requests();
		expect(token).toMatchObject({
			method: "POST",
			url: "https://www.patreon.com/api/oauth2/token",
			contentType: "application/x-www-form-urlencoded",
			authorization: null,
		});
		expect(Object.fromEntries(new URLSearchParams(token?.body))).toEqual({
			grant_type: "refresh_token",
			refresh_token: RENEWAL.refreshToken,
			client_id: RENEWAL.clientId,
			client_secret: RENEWAL.clientSecret,
		});
		expect(member).toMatchObject({
			url: memberUrl(MEMBER_A),
			authorization: `Bearer ${renewedPair(1).accessToken}`,
		});
		expect(await record()).toMatchObject({ state: "ok", revision: 3, lastError: null });
		const stored = JSON.stringify(await host.inspect.storage.list("connections"));
		for (const secret of SECRETS) expect(stored).not.toContain(secret);
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: true });
	});

	it("after a 401 re-reads, renews once and retries once", async () => {
		await seedConnection(1);
		await host.http.respond(
			memberUrl(MEMBER_A),
			json(patreonError(401, "The access token is invalid."), 401),
		);
		await host.http.respond(memberUrl(MEMBER_A), json(memberDocument({ email: patron.email })));
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(2)));
		expect((await api.deliver("members:update", webhookPayload())).status).toBe(200);
		expect(requests().map((r) => [r.method, r.url, r.authorization])).toEqual([
			["GET", memberUrl(MEMBER_A), `Bearer ${renewedPair(1).accessToken}`],
			["POST", PATREON_TOKEN_URL, null],
			["GET", memberUrl(MEMBER_A), `Bearer ${renewedPair(2).accessToken}`],
		]);
		expect(new URLSearchParams(requests()[1]?.body).get("refresh_token")).toBe(
			renewedPair(1).refreshToken,
		);
		expect(await record()).toMatchObject({ state: "ok", revision: 7 });
	});
});

describe("the nightly check", () => {
	it("renews when under 7 days remain, then reads the members with the new token", async () => {
		await seedConnection(1, { expiresAt: new Date(Date.now() + 3 * DAY).toISOString() });
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(2)));
		await host.http.respond(MEMBERS, json(membersPage([{ email: patron.email }], null)));
		await runCron(host, "patreon-reconcile");
		expect(requests().map((r) => [r.method, r.authorization])).toEqual([
			["POST", null],
			["GET", `Bearer ${renewedPair(2).accessToken}`],
		]);
		const renewed = await record();
		expect(Date.parse(renewed?.expiresAt ?? "") - Date.now()).toBeGreaterThan(30 * DAY);
	});

	it("leaves a token with more than 7 days alone", async () => {
		await seedConnection(1);
		await host.http.respond(MEMBERS, json(membersPage([], null)));
		await runCron(host, "patreon-reconcile");
		expect(requests().map((r) => r.method)).toEqual(["GET"]);
	});
});

describe("when Patreon refuses to renew", () => {
	it("needs reconnecting: the overview and widget say so, the alert goes out once, and new values fix it", async () => {
		await seedConnection(1, { expiresAt: new Date(Date.now() + 3 * DAY).toISOString() });
		await host.http.respond(PATREON_TOKEN_URL, json(tokenError("invalid_grant"), 400));
		await host.http.respond(MEMBERS, json(membersPage([], null)));
		await runCron(host, "patreon-reconcile");
		const broken = await record();
		expect(broken).toMatchObject({ state: "needs_reconnect", breakCause: "reconnect" });
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("patreon-connection");

		// The alert, once a day.
		await runCron(host, "patreon-connection");
		await runCron(host, "patreon-connection");
		const emails = (await host.inspect.email()) as Array<{
			to: string;
			subject: string;
			text: string;
		}>;
		expect(emails).toHaveLength(1);
		expect(emails[0]).toMatchObject({
			to: "creator@example.com",
			subject: "Patreon needs reconnecting on Demo",
		});
		expect(emails[0]?.text).toContain("invalid_grant");
		expect(emails[0]?.text).toContain(
			"https://example.com/_emdash/admin/plugins/mm-payments/overview",
		);

		const overview = await api.asAdmin("overview");
		const problems = (overview.body.problems as string[]).join("\n");
		expect(problems).toContain("Patreon needs reconnecting: Patreon refused the refresh token");
		expect(problems).toContain("While it's broken, Patreon supporters keep the access they had");
		expect(overview.body.patreon).toMatchObject({
			connection: { renews: true, state: "needs_reconnect", broken: { holding: true } },
		});
		const page = textOf(await load("/overview"));
		expect(page).toContain("Needs reconnecting");
		expect(page).toContain("Access hold");
		expect(textOf(await host.admin.loadWidget("supporters"))).toContain(
			"Patreon needs reconnecting.",
		);

		// Renew now can't help until new values are pasted.
		const tried = await act("/overview", "overview:renew");
		expect(tried.toast).toMatchObject({ type: "error" });
		expect(requests().filter((r) => r.method === "POST")).toHaveLength(1);

		// New values: imported and renewed when the overview opens.
		await host.fixtures.plugin.setting("patreonAccessToken", "accessToken_pastedAgain0003");
		await host.fixtures.plugin.setting("patreonRefreshToken", "refreshToken_pastedAgain003");
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(3)));
		const fixed = await api.asAdmin("overview");
		expect(fixed.body.patreon).toMatchObject({ connection: { state: "ok" } });
		expect((fixed.body.problems as string[]).join("\n")).toContain("Patreon works again");
		const last = requests().at(-1);
		expect(new URLSearchParams(last?.body).get("refresh_token")).toBe(
			"refreshToken_pastedAgain003",
		);
		expect(await record()).toMatchObject({
			fixedAt: expect.any(String),
			brokenAt: broken?.brokenAt,
		});
		expect(textOf(await host.admin.loadWidget("supporters"))).not.toContain("needs reconnecting");
	});
});

describe("Renew now", () => {
	it("renews whatever the expiry, from the overview", async () => {
		await seedConnection(1);
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(2)));
		const before = await load("/overview");
		const buttons = blocksOf(before, "actions").flatMap(
			(block) => block.elements as Array<{ action_id?: string }>,
		);
		expect(buttons.map((button) => button.action_id)).toContain("overview:renew");
		const renewed = await act("/overview", "overview:renew");
		expect(renewed.toast).toEqual({
			message: "Renewed the Patreon access token.",
			type: "success",
		});
		expect(requests().map((r) => r.method)).toEqual(["POST"]);
		expect(textOf(renewed)).toContain("Last renewal");
	});

	it("isn't offered without the four values, and the overview says what's missing", async () => {
		await host.fixtures.plugin.setting("patreonRefreshToken", "");
		await host.fixtures.plugin.setting("patreonClientSecret", "");
		const page = textOf(await load("/overview"));
		expect(page).toContain("Off: add the client secret and the Creator's Refresh Token");
		expect(page).not.toContain("Renew now");
		const { body } = await api.asAdmin("patreon/renew");
		expect(body).toMatchObject({ ok: false, error: "renewal-not-set-up" });
	});
});

describe("the hold", () => {
	async function lapsedPatreonGrant() {
		await host.fixtures.plugin.storage("customers", "patreon:1001", {
			provider: "patreon",
			providerId: "1001",
			email: patron.email,
			userId: patron.id,
			createdAt: new Date(Date.now() - 60 * DAY).toISOString(),
			updatedAt: new Date(Date.now() - 60 * DAY).toISOString(),
		});
		for (const [key, provider] of [
			[`patreon:${MEMBER_A}`, "patreon"],
			["stripe:sub_lapsed", "stripe"],
		] as const) {
			await host.fixtures.plugin.storage("grants", key, {
				provider,
				kind: provider === "stripe" ? "subscription" : "membership",
				sourceId: key.split(":")[1],
				customer: provider === "stripe" ? "stripe:cus_other" : "patreon:1001",
				refs: [provider === "stripe" ? "stripe:price_basic" : `patreon:${TIER_BASIC}`],
				status: "active",
				providerStatus: "active",
				validUntil: new Date(Date.now() - DAY).toISOString(),
				periodEnd: null,
				cancelAtPeriodEnd: false,
				sourceUpdatedAt: 1,
				revokedReason: null,
				revokedAt: null,
				createdAt: new Date(Date.now() - 60 * DAY).toISOString(),
				updatedAt: new Date(Date.now() - 60 * DAY).toISOString(),
			});
		}
	}

	function brokenSince(days: number): Partial<PatreonConnection> {
		const brokenAt = Date.now() - days * DAY;
		return {
			brokenAt: new Date(brokenAt).toISOString(),
			breakCause: "refused",
			holdUntil: new Date(brokenAt + HOLD_MS).toISOString(),
		};
	}

	it("keeps Patreon supporters' access through the sweep for up to 14 days, and nobody else's", async () => {
		await lapsedPatreonGrant();
		await seedConnection(1, brokenSince(3));
		await runCron(host, "sweep");
		expect(await host.inspect.storage.get("grants", `patreon:${MEMBER_A}`)).toMatchObject({
			status: "active",
		});
		expect(await host.inspect.storage.get("grants", "stripe:sub_lapsed")).toMatchObject({
			status: "ended",
		});
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: true });
		const overview = await api.asAdmin("overview");
		expect((overview.body.problems as string[]).join("\n")).toContain(
			"Patreon supporters keep the access they had",
		);

		// Past the 14 days: the sweep ends it and the check refuses.
		await seedConnection(1, brokenSince(15));
		await runCron(host, "sweep");
		expect(await host.inspect.storage.get("grants", `patreon:${MEMBER_A}`)).toMatchObject({
			status: "ended",
		});
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: false });
	});
});

describe("secrets", () => {
	// Log lines from the sandbox don't reach the test; `patreon-auth.test.ts`
	// checks them against the in-memory context.
	it("never appear in admin responses, webhook events, stored records, emails or exports", async () => {
		await host.http.respond(PATREON_TOKEN_URL, json(tokenAnswer(1)));
		await api.patreonHas({ email: patron.email });
		await api.deliver("members:pledge:create", webhookPayload());
		// A failed renewal, a failed nightly read, then a refused renewal and its alert.
		await host.http.respond(PATREON_TOKEN_URL, json({ error: "server_error" }, 503));
		await act("/overview", "overview:renew");
		await host.http.respond(MEMBERS, json(patreonError(503, "Service unavailable"), 503));
		await runCron(host, "patreon-reconcile");
		await host.http.respond(PATREON_TOKEN_URL, json(tokenError("invalid_grant"), 401));
		await act("/overview", "overview:renew");
		await runCron(host, "patreon-connection");

		const overview = (await api.asAdmin("overview")).body;
		expect(JSON.stringify(overview)).toContain("needs_reconnect");
		expect(await host.inspect.email()).toHaveLength(1);
		const outputs = [
			JSON.stringify(overview),
			JSON.stringify((await api.asAdmin("patreon/renew")).body),
			JSON.stringify((await api.asAdmin("events", {})).body),
			JSON.stringify(await load("/overview")),
			JSON.stringify(await load("/webhooks")),
			JSON.stringify(await host.admin.loadWidget("supporters")),
			JSON.stringify(await host.inspect.storage.list("events")),
			JSON.stringify(await host.inspect.storage.list("connections")),
			JSON.stringify(await host.inspect.kv.list()),
			JSON.stringify(await host.inspect.email()),
			JSON.stringify(
				(await api.asAdmin("account/export", { userId: patron.id, email: patron.email })).body,
			),
		];
		for (const output of outputs) {
			for (const secret of SECRETS) expect(output).not.toContain(secret);
		}
	});
});
