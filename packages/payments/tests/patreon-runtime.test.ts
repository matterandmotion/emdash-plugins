import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	campaignMembersUrl,
	campaignsUrl,
	memberUrl,
	PATREON_USER_AGENT,
} from "../src/providers/patreon.js";
import { createHost, json, PATREON_TOKEN, routes, runCron, saveTier, type User } from "./host.js";
import {
	CAMPAIGN_ID,
	DOCS_WEBHOOK_EXAMPLE,
	MEMBER_A,
	membersPage,
	patreonError,
	TIER_BASIC,
	TIER_PLUS,
	webhookPayload,
} from "./patreon-samples.js";

/**
 * Patreon end to end through EmDash's runtime: signed sample deliveries go
 * through the webhook route, and the Patreon API is a queued fake.
 */

const DAY = 86_400_000;
let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
let patron: User;

beforeEach(async () => {
	host = await createHost();
	api = routes(host);
	await saveTier(host, "supporter", 1, ["stripe:price_basic", `patreon:${TIER_BASIC}`]);
	await saveTier(host, "patron", 2, [`patreon:${TIER_PLUS}`]);
	// The reader's account email is the one they pledge with on Patreon.
	patron = (await host.fixtures.user({ email: "patron@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	await host.dispose();
});

async function grantOf(memberId = MEMBER_A) {
	return (await host.inspect.storage.get(`grants`, `patreon:${memberId}`)) as Record<
		string,
		unknown
	> | null;
}

describe("setup", () => {
	it("schedules the nightly reconcile", async () => {
		const tasks = JSON.stringify(await host.inspect.scheduledTasks());
		expect(tasks).toContain("patreon-reconcile");
		expect(tasks).toContain("15 3 * * *");
	});

	it("reports missing Patreon settings once Patreon is partly set up", async () => {
		await host.fixtures.plugin.setting("patreonWebhookSecret", "");
		const { body } = await api.asAdmin("overview");
		expect(body.problems).toContain(
			"Add the Patreon webhook secret, or Patreon memberships won't unlock anything.",
		);
		expect(body.patreon).toMatchObject({
			configured: false,
			campaignId: CAMPAIGN_ID,
			webhookUrl: "https://example.com/_emdash/api/plugins/mm-payments/webhooks/patreon",
			webhookEvents: expect.arrayContaining(["members:pledge:create", "members:update"]),
		});
	});

	it("lists the creator's campaigns and tiers", async () => {
		await host.http.respond(
			campaignsUrl(),
			json({
				data: [
					{
						type: "campaign",
						id: CAMPAIGN_ID,
						attributes: {
							creation_name: "A Project",
							vanity: "a",
							url: "https://www.patreon.com/a",
						},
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
		);
		const { body } = await api.asAdmin("patreon/campaigns");
		expect(body).toEqual({
			ok: true,
			campaigns: [
				{
					id: CAMPAIGN_ID,
					name: "A Project",
					url: "https://www.patreon.com/a",
					tiers: [{ id: TIER_BASIC, title: "Supporter", amountCents: 500, published: true }],
				},
			],
		});
		const [request] = api.patreonRequests();
		expect(request?.headers.authorization).toBe(`Bearer ${PATREON_TOKEN}`);
		expect(request?.headers["user-agent"]).toBe(PATREON_USER_AGENT);
	});

	it("saves tiers with Patreon tier IDs", async () => {
		const saved = await api.asAdmin("tiers/save", {
			slug: "gold",
			name: "Gold",
			rank: 3,
			patreonTiers: ["99001"],
		});
		expect(saved.body).toMatchObject({ ok: true, tier: { refs: ["patreon:99001"] } });
		expect(
			(
				await api.asAdmin("tiers/save", {
					slug: "x",
					name: "X",
					rank: 1,
					patreonTiers: [TIER_PLUS],
				})
			).body,
		).toEqual({ ok: false, error: "patreon-tier-in-use", detail: "patron" });
	});
});

describe("Patreon webhooks", () => {
	it("refuses unsigned and wrongly signed deliveries", async () => {
		const payload = webhookPayload();
		expect((await api.deliver("members:pledge:create", payload, { signature: null })).status).toBe(
			400,
		);
		expect(
			(await api.deliver("members:pledge:create", payload, { secret: "pw_someoneElse1" })).status,
		).toBe(400);
		expect(
			(await api.deliver("members:pledge:create", payload, { eventHeader: null })).status,
		).toBe(400);
		expect(await host.inspect.storage.list("events")).toEqual([]);
		expect(api.patreonRequests()).toEqual([]);
	});

	it("answers 503 until Patreon is set up, and applies the retry afterwards", async () => {
		await host.fixtures.plugin.setting("patreonWebhookSecret", "");
		const payload = webhookPayload();
		expect(await api.deliver("members:pledge:create", payload)).toMatchObject({
			status: 503,
			text: "Patreon isn't set up on this site.",
		});
		expect(await host.inspect.storage.list("events")).toEqual([]);

		await host.fixtures.plugin.setting("patreonWebhookSecret", "pw_runtimeWebhookSecret");
		await api.patreonHas();
		expect(await api.deliver("members:pledge:create", payload)).toMatchObject({
			status: 200,
			text: "Applied.",
		});
	});

	it("applies a new pledge and gives the patron the tier", async () => {
		await api.patreonHas();
		const delivery = await api.deliver("members:pledge:create", webhookPayload());
		expect(delivery).toMatchObject({ status: 200, text: "Applied." });

		const [request] = api.patreonRequests();
		expect(request?.url).toBe(memberUrl(MEMBER_A));
		expect(request?.headers.authorization).toBe(`Bearer ${PATREON_TOKEN}`);
		expect(request?.headers["user-agent"]).toBe(PATREON_USER_AGENT);

		expect(await host.inspect.storage.get("customers", "patreon:1001")).toMatchObject({
			provider: "patreon",
			providerId: "1001",
			email: "patron@example.com",
			userId: null,
		});
		expect(await grantOf()).toMatchObject({
			provider: "patreon",
			kind: "membership",
			customer: "patreon:1001",
			refs: [`patreon:${TIER_BASIC}`],
			status: "active",
			providerStatus: "active_patron",
		});
		const [event] = await host.inspect.storage.list<Record<string, unknown>>("events");
		expect(event?.id).toMatch(/^patreon:[0-9a-f]{32}$/);
		expect(event?.data).toMatchObject({
			provider: "patreon",
			type: "members:pledge:create",
			state: "applied",
			object: MEMBER_A,
			attempts: 1,
		});

		// Matched by the account email the site passes.
		expect(await api.check(patron, "supporter")).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["supporter"],
		});
		expect(await api.check(patron, "patron")).toMatchObject({ allowed: false });
		const me = await api.asUser(patron, "access/me");
		expect(me.body).toMatchObject({ tiers: [{ slug: "supporter" }], canManage: false });
		expect((me.body.memberships as unknown[])[0]).toMatchObject({
			provider: "patreon",
			active: true,
			status: "active_patron",
			renews: true,
		});
	});

	it("applies a repeated delivery once", async () => {
		await api.patreonHas();
		const payload = webhookPayload();
		expect((await api.deliver("members:pledge:create", payload)).text).toBe("Applied.");
		expect(await api.deliver("members:pledge:create", payload)).toMatchObject({
			status: 200,
			text: "Already handled.",
		});
		expect(api.patreonRequests()).toHaveLength(1);
		// The same body under another trigger is another delivery.
		await api.patreonHas();
		expect((await api.deliver("members:update", payload)).text).toBe("Applied.");
	});

	it("re-reads the member, so a late delivery can't bring back a pledge", async () => {
		// The patron upgraded, then left; the create arrives last.
		await api.patreonHas({ tiers: [TIER_PLUS] });
		await api.deliver("members:pledge:update", webhookPayload({ tiers: [TIER_PLUS] }));
		expect(await api.check(patron, "patron")).toMatchObject({ allowed: true });

		await api.patreonHas({
			patronStatus: "former_patron",
			tiers: [],
			nextChargeDate: null,
			lastChargeDate: Date.now() - 40 * DAY,
		});
		await api.deliver("members:pledge:create", webhookPayload());
		expect(await api.check(patron, null)).toMatchObject({ allowed: false });
		expect(await grantOf()).toMatchObject({ status: "ended", providerStatus: "former_patron" });
	});

	it("never lets an older read overwrite a newer one", async () => {
		const future = Date.now() + 60 * 60 * 1000;
		await host.fixtures.plugin.storage("grants", `patreon:${MEMBER_A}`, {
			provider: "patreon",
			kind: "membership",
			sourceId: MEMBER_A,
			customer: "patreon:1001",
			refs: [],
			status: "ended",
			providerStatus: "former_patron",
			validUntil: new Date(0).toISOString(),
			periodEnd: null,
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: future,
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
		});
		await api.patreonHas();
		expect((await api.deliver("members:update", webhookPayload())).text).toBe("Applied.");
		const [event] = await host.inspect.storage.list<Record<string, unknown>>("events");
		expect(event?.data.note).toBe("A newer state was already recorded.");
		expect(await grantOf()).toMatchObject({ status: "ended", sourceUpdatedAt: future });
	});

	it("keeps access for the grace period after a declined charge", async () => {
		const yesterday = Date.now() - DAY;
		await api.patreonHas({
			patronStatus: "declined_patron",
			lastChargeStatus: "Declined",
			lastChargeDate: yesterday,
		});
		await api.deliver("members:update", webhookPayload());
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: true });
		const grant = await grantOf();
		expect(Date.parse(String(grant?.validUntil))).toBe(
			Date.parse(new Date(yesterday).toISOString()) + 3 * DAY,
		);

		// Still declined four days later: past the three-day grace period.
		await api.patreonHas({
			patronStatus: "declined_patron",
			lastChargeStatus: "Declined",
			lastChargeDate: Date.now() - 4 * DAY,
		});
		await api.deliver("members:update", webhookPayload({ lastChargeStatus: "Declined" }));
		expect(await api.check(patron, null)).toMatchObject({ allowed: false });
	});

	it("answers 500 when Patreon fails, and applies the retry", async () => {
		await host.http.respond(memberUrl(MEMBER_A), json(patreonError(500, "Server error"), 500));
		const payload = webhookPayload();
		expect((await api.deliver("members:pledge:create", payload)).status).toBe(500);
		const [failed] = await host.inspect.storage.list<Record<string, unknown>>("events");
		expect(failed?.data).toMatchObject({ state: "received", lastError: "Patreon: Server error" });
		const overview = await api.asAdmin("overview");
		expect((overview.body.problems as string[]).join(" ")).toContain(
			"1 webhook event hasn't applied yet; the provider retries them.",
		);

		await api.patreonHas();
		expect(await api.deliver("members:pledge:create", payload)).toMatchObject({
			status: 200,
			text: "Applied.",
		});
		const [retried] = await host.inspect.storage.list<Record<string, unknown>>("events");
		expect(retried?.data).toMatchObject({ state: "applied", attempts: 2, lastError: null });
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: true });
	});

	it("keeps the event retryable when the token is refused", async () => {
		await host.http.respond(
			memberUrl(MEMBER_A),
			json(patreonError(401, "The access token is invalid."), 401),
		);
		expect((await api.deliver("members:update", webhookPayload())).status).toBe(500);
		const [event] = await host.inspect.storage.list<Record<string, unknown>>("events");
		expect(event?.data).toMatchObject({
			state: "received",
			lastError: "Patreon: The access token is invalid.",
		});
	});

	it("ends access for a membership Patreon deleted", async () => {
		await api.patreonHas();
		await api.deliver("members:pledge:create", webhookPayload());
		await host.http.respond(memberUrl(MEMBER_A), json(patreonError(404, "Not found"), 404));
		expect((await api.deliver("members:delete", webhookPayload())).text).toBe("Applied.");
		expect(await grantOf()).toMatchObject({ status: "ended", providerStatus: "deleted" });
		expect(await api.check(patron, null)).toMatchObject({ allowed: false });
	});

	it("keeps no records for free members, other campaigns or unused triggers", async () => {
		await host.http.respond(
			memberUrl(DOCS_WEBHOOK_EXAMPLE.data.id),
			json({ data: DOCS_WEBHOOK_EXAMPLE.data, included: DOCS_WEBHOOK_EXAMPLE.included }),
		);
		expect((await api.deliver("members:create", DOCS_WEBHOOK_EXAMPLE)).text).toBe("Ignored.");

		await api.patreonHas({ campaignId: "999" });
		expect((await api.deliver("members:create", webhookPayload())).text).toBe("Ignored.");

		expect((await api.deliver("posts:publish", { data: { type: "post", id: "1" } })).text).toBe(
			"Ignored.",
		);
		expect(await host.inspect.storage.list("customers")).toEqual([]);
		expect(await host.inspect.storage.list("grants")).toEqual([]);
		const notes = (await host.inspect.storage.list<{ note: string }>("events")).map(
			(event) => event.data.note,
		);
		expect(notes.sort()).toEqual([
			"A member of another campaign.",
			"Not a paying member.",
			"Not used: posts:publish.",
		]);
	});
});

describe("nightly reconcile", () => {
	const member = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

	async function pages(
		list: Array<{
			cursor: string | null;
			members: Parameters<typeof membersPage>[0];
			next: string | null;
		}>,
	) {
		for (const page of list) {
			await host.http.respond(
				campaignMembersUrl(CAMPAIGN_ID, page.cursor),
				json(membersPage(page.members, page.next)),
			);
		}
	}

	async function reconcileState() {
		return (await host.inspect.kv.get("state:patreon-reconcile")) as {
			pass: { cursor: string | null; skip: number; pages: number } | null;
			lastPass: { pages: number; members: number; written: number; closed: number } | null;
			lastRun: { error: string | null } | null;
		} | null;
	}

	it("pages through the campaign across runs with a cursor", async () => {
		// Seven pages of one new patron each. A page with writes costs six bridge
		// calls (fetch, grants, customers twice, remembered revocations, the
		// grant), so a run reads three pages, and the third run the last one.
		await pages(
			Array.from({ length: 7 }, (_, i) => ({
				cursor: i === 0 ? null : `cursor-${i}`,
				members: [{ id: member(i), userId: String(2000 + i), email: `p${i}@example.com` }],
				next: i < 6 ? `cursor-${i + 1}` : null,
			})),
		);
		await runCron(host, "patreon-reconcile");
		expect(await reconcileState()).toMatchObject({
			pass: { cursor: "cursor-3", skip: 0, pages: 3 },
			lastRun: { error: null },
		});
		expect(await host.inspect.storage.list("grants")).toHaveLength(3);
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("patreon-reconcile-next");

		await runCron(host, "patreon-reconcile-next");
		expect(await reconcileState()).toMatchObject({ pass: { cursor: "cursor-6", pages: 6 } });
		await runCron(host, "patreon-reconcile-next");
		expect(await reconcileState()).toMatchObject({
			pass: null,
			lastPass: { pages: 7, members: 7, written: 7, closed: 0 },
		});
		expect(await host.inspect.storage.list("grants")).toHaveLength(7);
		expect(await host.inspect.storage.get("customers", "patreon:2006")).toMatchObject({
			email: "p6@example.com",
			userId: null,
		});
		expect(api.patreonRequests()).toHaveLength(7);

		// A continuation with nothing in progress does nothing.
		await runCron(host, "patreon-reconcile-next");
		expect(api.patreonRequests()).toHaveLength(7);
	});

	it("closes grants of members who left or stopped paying, and skips the unchanged", async () => {
		const stale = Date.now() - DAY;
		const active = (id: string, refs: string[]) => ({
			provider: "patreon",
			kind: "membership",
			sourceId: id,
			customer: "patreon:1001",
			refs,
			status: "active",
			providerStatus: "active_patron",
			validUntil: new Date(Date.now() + 20 * DAY).toISOString(),
			periodEnd: new Date(Date.now() + 18 * DAY).toISOString(),
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: stale,
			createdAt: new Date(stale).toISOString(),
			updatedAt: new Date(stale).toISOString(),
		});
		await host.fixtures.plugin.storage(
			"grants",
			`patreon:${member(1)}`,
			active(member(1), [`patreon:${TIER_BASIC}`]),
		);
		await host.fixtures.plugin.storage(
			"grants",
			`patreon:${member(2)}`,
			active(member(2), [`patreon:${TIER_BASIC}`]),
		);

		const now = Date.now();
		const renewal = {
			userId: "1003",
			lastChargeDate: now - 5 * DAY,
			nextChargeDate: now + 25 * DAY,
		};
		await pages([
			{
				cursor: null,
				next: null,
				members: [
					// Left a month ago.
					{
						id: member(1),
						patronStatus: "former_patron",
						tiers: [],
						nextChargeDate: null,
						lastChargeDate: now - 40 * DAY,
					},
					// A charge declined a week ago: past the grace period.
					{
						id: member(2),
						patronStatus: "declined_patron",
						lastChargeStatus: "Declined",
						lastChargeDate: now - 7 * DAY,
					},
					// New to the site: written once, then left alone.
					{ id: member(3), ...renewal },
					// A former patron the site never knew: nothing to copy in.
					{
						id: member(4),
						userId: "1004",
						patronStatus: "former_patron",
						tiers: [],
						lastChargeDate: now - 400 * DAY,
						nextChargeDate: null,
					},
				],
			},
		]);
		await runCron(host, "patreon-reconcile");
		expect(await reconcileState()).toMatchObject({
			pass: null,
			lastPass: { pages: 1, members: 4, written: 3, closed: 2 },
		});
		expect(await grantOf(member(1))).toMatchObject({
			status: "ended",
			providerStatus: "former_patron",
		});
		expect(await grantOf(member(2))).toMatchObject({
			status: "ended",
			providerStatus: "declined_patron",
		});
		expect(await grantOf(member(4))).toBeNull();
		const kept = await grantOf(member(3));
		expect(kept).toMatchObject({ status: "active", customer: "patreon:1003" });

		// The next night: nothing changed, so nothing is written.
		await pages([{ cursor: null, next: null, members: [{ id: member(3), ...renewal }] }]);
		await runCron(host, "patreon-reconcile");
		expect((await reconcileState())?.lastPass).toMatchObject({ members: 1, written: 0 });
		expect((await grantOf(member(3)))?.sourceUpdatedAt).toBe(kept?.sourceUpdatedAt);
	});

	it("stops mid-page when the call budget runs out, and resumes there", async () => {
		const many = Array.from({ length: 30 }, (_, i) => ({
			id: member(100 + i),
			userId: String(3000 + i),
			email: `m${i}@example.com`,
		}));
		await pages([
			{ cursor: null, members: many, next: null },
			{ cursor: null, members: many, next: null },
		]);
		await runCron(host, "patreon-reconcile");
		const first = await reconcileState();
		expect(first?.pass?.cursor).toBeNull();
		expect(first?.pass?.skip).toBeGreaterThan(0);
		const written = (await host.inspect.storage.list("grants")).length;
		expect(written).toBe(first?.pass?.skip);
		expect(written).toBeLessThan(30);

		await runCron(host, "patreon-reconcile-next");
		expect(await reconcileState()).toMatchObject({
			pass: null,
			lastPass: { pages: 1, members: 30, written: 30 },
		});
		expect(await host.inspect.storage.list("grants")).toHaveLength(30);
		expect(await host.inspect.storage.list("customers")).toHaveLength(30);
	});

	it("records a failure and keeps the cursor for the next run", async () => {
		await host.http.respond(
			campaignMembersUrl(CAMPAIGN_ID, null),
			json(patreonError(401, "The access token is invalid."), 401),
		);
		await runCron(host, "patreon-reconcile");
		expect(await reconcileState()).toMatchObject({
			pass: { cursor: null, pages: 0 },
			lastRun: { error: "Patreon: The access token is invalid." },
		});
		// Not retried before the night: a refused token needs the creator.
		expect(JSON.stringify(await host.inspect.scheduledTasks())).not.toContain(
			"patreon-reconcile-next",
		);
		const overview = await api.asAdmin("overview");
		expect(overview.body.problems).toContain(
			"The nightly Patreon check stopped: Patreon: The access token is invalid.",
		);
	});

	it("starts a pass on request (the first import)", async () => {
		const started = await api.asAdmin("patreon/sync");
		expect(started.body).toMatchObject({ ok: true, pass: { cursor: null, pages: 0 } });
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("patreon-reconcile-next");
		await pages([{ cursor: null, members: [{ userId: "1001" }], next: null }]);
		await runCron(host, "patreon-reconcile-next");
		expect(await api.check(patron, "supporter")).toMatchObject({ allowed: true });
	});

	it("does nothing until Patreon is set up", async () => {
		await host.fixtures.plugin.setting("patreonAccessToken", "");
		await runCron(host, "patreon-reconcile");
		expect(await reconcileState()).toBeNull();
		expect((await api.asAdmin("patreon/sync")).body).toEqual({
			ok: false,
			error: "not-configured",
		});
	});
});
