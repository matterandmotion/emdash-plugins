import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkedEmailKey, signLinkToken } from "../src/links.js";
import { createHost, routes, saveTier, type User } from "./host.js";
import { TIER_BASIC, webhookPayload } from "./patreon-samples.js";

/**
 * Linked emails end to end through EmDash's runtime: the confirmation email
 * goes through the site's email pipeline (captured by the test host), and the
 * link's token comes back through `emails/confirm`.
 */

let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
let reader: User;
let other: User;
const PATREON_EMAIL = "pledges@example.org";

beforeEach(async () => {
	host = await createHost();
	api = routes(host);
	await saveTier(host, "supporter", 1, [`patreon:${TIER_BASIC}`]);
	reader = (await host.fixtures.user({ email: "reader@example.com", role: "subscriber" })) as User;
	other = (await host.fixtures.user({ email: "other@example.com", role: "subscriber" })) as User;
});

afterEach(async () => {
	await host.dispose();
});

async function emails() {
	return (await host.inspect.email()) as Array<{
		to: string;
		subject: string;
		text: string;
		html?: string;
	}>;
}

/** The token in the most recent confirmation email. */
async function lastToken(): Promise<string> {
	const sent = (await emails()).at(-1);
	const match = /\?token=([^\s"&]+)/.exec(sent?.text ?? "");
	if (!match?.[1]) throw new Error("No confirmation link in the email");
	return decodeURIComponent(match[1]);
}

/** A patron who pledges on Patreon with PATREON_EMAIL. */
async function patronOnPatreon() {
	await api.patreonHas({ email: PATREON_EMAIL });
	expect((await api.deliver("members:pledge:create", webhookPayload())).text).toBe("Applied.");
}

describe("linking an email", () => {
	it("emails a confirmation link and counts the address once confirmed", async () => {
		await patronOnPatreon();
		expect(await api.check(reader, "supporter")).toMatchObject({ allowed: false });

		const requested = await api.asUser(reader, "emails/link", { email: " Pledges@Example.org " });
		expect(requested.body).toEqual({ ok: true });
		const [sent] = await emails();
		expect(sent).toMatchObject({
			to: PATREON_EMAIL,
			subject: "Confirm your email address for Demo",
		});
		expect(sent?.text).toContain("https://example.com/account/emails/confirm?token=");
		expect(sent?.text).toContain("open this link while signed in to that account");
		expect(sent?.html).toContain('href="https://example.com/account/emails/confirm?token=');

		const listed = await api.asUser(reader, "emails/list");
		expect(listed.body).toMatchObject({
			ok: true,
			emails: [{ email: PATREON_EMAIL, status: "pending" }],
		});

		// Opened while signed in to another account: refused.
		const token = await lastToken();
		expect((await api.asUser(other, "emails/confirm", { token })).body).toEqual({
			ok: false,
			error: "invalid-token",
		});
		expect((await api.asUser(reader, "emails/confirm", { token })).body).toEqual({
			ok: true,
			email: PATREON_EMAIL,
		});
		// Opening it again is fine.
		expect((await api.asUser(reader, "emails/confirm", { token })).body).toMatchObject({
			ok: true,
		});

		expect((await api.asUser(reader, "emails/list")).body).toMatchObject({
			emails: [{ email: PATREON_EMAIL, status: "confirmed" }],
		});
		// The Patreon membership now counts for the reader, in every check.
		expect(await api.check(reader, "supporter")).toEqual({
			allowed: true,
			reason: "ok",
			tiers: ["supporter"],
		});
		const me = await api.asUser(reader, "access/me");
		expect(me.body).toMatchObject({ tiers: [{ slug: "supporter" }] });
		expect(await api.check(other, "supporter")).toMatchObject({ allowed: false });

		// Unlinking takes it away again.
		expect((await api.asUser(reader, "emails/unlink", { email: PATREON_EMAIL })).body).toEqual({
			ok: true,
			removed: 1,
		});
		expect(await api.check(reader, "supporter")).toMatchObject({ allowed: false });
	});

	it("gives the same answer for an address linked to another account, and sends nothing", async () => {
		await api.asUser(reader, "emails/link", { email: PATREON_EMAIL });
		await api.asUser(reader, "emails/confirm", { token: await lastToken() });
		const before = (await emails()).length;

		expect((await api.asUser(other, "emails/link", { email: PATREON_EMAIL })).body).toEqual({
			ok: true,
		});
		expect((await emails()).length).toBe(before);
		expect((await api.asUser(other, "emails/list")).body).toEqual({ ok: true, emails: [] });
		// And other can't remove it.
		expect((await api.asUser(other, "emails/unlink", { email: PATREON_EMAIL })).body).toEqual({
			ok: true,
			removed: 0,
		});
	});

	it("lets the account whose link is opened win a contested address", async () => {
		await api.asUser(reader, "emails/link", { email: PATREON_EMAIL });
		const readerToken = await lastToken();
		await api.asUser(other, "emails/link", { email: PATREON_EMAIL });
		const otherToken = await lastToken();
		expect((await api.asUser(other, "emails/confirm", { token: otherToken })).body).toMatchObject({
			ok: true,
		});
		expect((await api.asUser(reader, "emails/confirm", { token: readerToken })).body).toEqual({
			ok: false,
			error: "linked-elsewhere",
		});
	});

	it("refuses expired and forged links", async () => {
		await api.asUser(reader, "emails/link", { email: PATREON_EMAIL });
		const key = (await host.inspect.kv.get("state:link-key")) as string;
		const expired = await signLinkToken(
			key,
			await linkedEmailKey(PATREON_EMAIL),
			reader.id,
			Date.now() - 1000,
		);
		expect((await api.asUser(reader, "emails/confirm", { token: expired })).body).toEqual({
			ok: false,
			error: "expired",
		});
		const forged = await signLinkToken(
			"f".repeat(64),
			await linkedEmailKey(PATREON_EMAIL),
			reader.id,
			Date.now() + 60_000,
		);
		expect((await api.asUser(reader, "emails/confirm", { token: forged })).body).toEqual({
			ok: false,
			error: "invalid-token",
		});
	});

	it("checks the address and rate-limits requests", async () => {
		expect((await api.asUser(reader, "emails/link", { email: "nope" })).body).toEqual({
			ok: false,
			error: "invalid-email",
		});
		expect((await api.asUser(reader, "emails/link", { email: "Reader@Example.com" })).body).toEqual(
			{ ok: false, error: "own-email" },
		);
		for (let i = 0; i < 5; i++) {
			expect(
				(await api.asUser(reader, "emails/link", { email: `a${i}@example.org` })).body,
			).toEqual({ ok: true });
		}
		expect((await api.asUser(reader, "emails/link", { email: "a9@example.org" })).body).toEqual({
			ok: false,
			error: "rate-limited",
		});
		expect((await emails()).length).toBe(5);
	});

	it("sends one address at most three emails an hour, without saying so", async () => {
		const users = [reader, other];
		for (let i = 0; i < 4; i++) {
			const user = users[i % 2] as User;
			expect((await api.asUser(user, "emails/link", { email: PATREON_EMAIL })).body).toEqual({
				ok: true,
			});
		}
		expect((await emails()).length).toBe(3);
	});

	it("keeps the routes for signed-in readers and the hub", async () => {
		expect((await api.asUser(null, "emails/link", { email: PATREON_EMAIL })).status).toBe(401);
		expect((await api.asUser(null, "emails/confirm", { token: "x" })).status).toBe(401);
		expect((await api.asUser(reader, "account/export", { userId: reader.id })).status).toBe(403);
	});
});

describe("account export and deletion", () => {
	async function linked() {
		await patronOnPatreon();
		await api.asUser(reader, "emails/link", { email: PATREON_EMAIL });
		await api.asUser(reader, "emails/confirm", { token: await lastToken() });
		// An open request too.
		await api.asUser(reader, "emails/link", { email: "later@example.org" });
	}

	it("exports the reader's records without tokens", async () => {
		await linked();
		const exported = await api.asAdmin("account/export", {
			userId: reader.id,
			email: reader.email,
		});
		expect(exported.body).toEqual({
			ok: true,
			data: {
				customers: [
					{
						provider: "patreon",
						customerId: "1001",
						email: PATREON_EMAIL,
						linkedToAccount: false,
						createdAt: expect.any(String),
						updatedAt: expect.any(String),
					},
				],
				memberships: [
					expect.objectContaining({
						provider: "patreon",
						refs: [`patreon:${TIER_BASIC}`],
						status: "active",
						providerStatus: "active_patron",
					}),
				],
				orders: [],
				linkedEmails: [
					expect.objectContaining({ email: PATREON_EMAIL, status: "confirmed" }),
					expect.objectContaining({ email: "later@example.org", status: "pending" }),
				],
				preferences: { supporterEmails: true },
				privateFeed: { exists: false, createdAt: null },
			},
		});
		expect(JSON.stringify(exported.body)).not.toMatch(/token|secret/i);
		expect((await api.asAdmin("account/export", {})).body).toEqual({ ok: false, error: "no-user" });
	});

	it("deletes linked emails and Patreon records, and cancels nothing on Patreon", async () => {
		await linked();
		const requestsBefore = api.patreonRequests().length;
		const purged = await api.asAdmin("account/purge", { userId: reader.id, email: reader.email });
		expect(purged.body).toEqual({
			ok: true,
			cancelled: 0,
			deleted: {
				customers: 1,
				grants: 1,
				linked_emails: 2,
				orders: 0,
				preferences: 0,
				feed_tokens: 0,
			},
			anonymised: { orders: 0 },
		});
		expect(api.patreonRequests()).toHaveLength(requestsBefore);
		expect(await host.inspect.storage.list("linked_emails")).toEqual([]);
		expect(await api.check(reader, "supporter")).toMatchObject({ allowed: false });

		const again = await api.asAdmin("account/purge", { userId: reader.id, email: reader.email });
		expect(again.body).toEqual({
			ok: true,
			cancelled: 0,
			deleted: {
				customers: 0,
				grants: 0,
				linked_emails: 0,
				orders: 0,
				preferences: 0,
				feed_tokens: 0,
			},
			anonymised: { orders: 0 },
		});
	});
});
