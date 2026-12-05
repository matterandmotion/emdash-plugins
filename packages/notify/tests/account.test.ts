import type { PluginContext } from "emdash/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_CALLS } from "../src/budget.js";
import { newNotice } from "../src/notices.js";
import plugin from "../src/plugin.js";
import { redactError } from "../src/redact.js";
import { SUPPORTERS_SCOPE } from "../src/scopes.js";
import { userKey } from "../src/supporters.js";
import { signToken, subscriptionId } from "../src/tokens.js";
import { countingContext, type Doc, LINK_KEY } from "./counting.js";

/**
 * Account export and deletion (`account/export`, `account/purge`), opt-outs
 * that outlive a deletion, and error messages that keep no address.
 */

type Handler = (routeCtx: unknown, ctx: PluginContext) => Promise<unknown>;
const routes = plugin.routes as Record<string, { handler: Handler }>;
const hooks = plugin.hooks as Record<
	string,
	{ handler: (event: unknown, ctx: PluginContext) => Promise<void> }
>;
const cron = (hooks.cron as { handler: (event: unknown, ctx: PluginContext) => Promise<void> })
	.handler;
const route = (name: string) => (routes[name] as { handler: Handler }).handler;

function routeCtx(input: unknown, url = "https://example.com/", method = "POST") {
	return { input, request: { url, method, headers: {} }, requestMeta: {} };
}

async function runTask(ctx: PluginContext, name: string) {
	await cron({ name, scheduledAt: new Date().toISOString() }, ctx);
}

const RESEND = { resendApiKey: "re_test_key", fromAddress: "Demo <n@example.com>" };
const message = (key: string) => ({ key, title: "Part One", url: "/early/one" });

type QueueAnswer = { queued: number; skipped: { optedOut: number; duplicate: number } };

async function queue(ctx: PluginContext, key: string, recipients: unknown[]) {
	return (await route("supporters/queue")(
		routeCtx({ message: message(key), recipients }),
		ctx,
	)) as QueueAnswer;
}

function everything(docs: (name: string) => Map<string, Doc>): string {
	return JSON.stringify(
		["subscriptions", "deliveries", "notices", "suppressions"].map((name) => [
			...docs(name).values(),
		]),
	);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("account deletion finds the reader's other addresses", () => {
	it("exports and purges supporter records and waiting emails queued for the user", async () => {
		// The review's case: payments lists a linked payment address with the user ID.
		const site = countingContext(RESEND);
		await queue(site.ctx, "early:episodes:e1", [
			{ email: "account@example.com", userId: "u1" },
			{ email: "someone@example.com", userId: "u2" },
		]);
		await queue(site.ctx, "early:episodes:e2", [{ email: "pay@other.example", userId: "u1" }]);
		const account = { userId: "u1", email: "account@example.com" };

		const exported = (await route("account/export")(routeCtx(account), site.ctx)) as {
			data: {
				subscriptions: Array<{ email: string; scope: string }>;
				supporterEmails: Array<{ email: string; title: string }>;
			};
		};
		expect(exported.data.subscriptions.map((item) => item.email).sort()).toEqual([
			"account@example.com",
			"pay@other.example",
		]);
		expect(exported.data.supporterEmails.map((item) => item.email).sort()).toEqual([
			"account@example.com",
			"pay@other.example",
		]);

		site.counter.calls = 0;
		expect(await route("account/purge")(routeCtx(account), site.ctx)).toEqual({
			ok: true,
			deleted: { subscriptions: 2, deliveries: 2 },
			suppressed: 0,
		});
		expect(site.counter.calls).toBeLessThanOrEqual(9);
		expect(everything(site.docs)).not.toMatch(/account@example\.com|pay@other\.example/);
		// Another reader's data stays.
		expect(everything(site.docs)).toMatch(/someone@example\.com/);
		expect(await route("account/purge")(routeCtx(account), site.ctx)).toEqual({
			ok: true,
			deleted: { subscriptions: 0, deliveries: 0 },
			suppressed: 0,
		});
	});

	it("learns whose an address is when it's queued again with the user", async () => {
		const site = countingContext(RESEND);
		await queue(site.ctx, "early:episodes:e1", ["pay@other.example"]);
		await queue(site.ctx, "early:episodes:e2", [{ email: "pay@other.example", userId: "u1" }]);
		expect(await route("account/purge")(routeCtx({ userId: "u1" }), site.ctx)).toMatchObject({
			ok: true,
			deleted: { subscriptions: 1, deliveries: 2 },
		});
		expect(everything(site.docs)).not.toMatch(/pay@other\.example/);
	});

	it("answers incomplete past a page, and finishes when called again", async () => {
		// 150 messages waiting for one reader (sending was broken for a while).
		const site = countingContext(RESEND);
		const user = await userKey(LINK_KEY, "u1");
		for (let i = 0; i < 150; i++) {
			site.docs("deliveries").set(`d${i}`, {
				message: `m${i}`,
				email: `p${i % 2}@example.com`,
				user,
				status: "queued",
				queuedAt: new Date().toISOString(),
				finishedAt: null,
				attempts: 0,
				lastError: null,
			});
		}
		site.counter.calls = 0;
		const first = (await route("account/purge")(routeCtx({ userId: "u1" }), site.ctx)) as {
			ok: boolean;
			error?: string;
			deleted: { deliveries: number };
		};
		expect(first).toMatchObject({ ok: false, error: "incomplete" });
		expect(first.deleted.deliveries).toBe(100);
		expect(site.counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(await route("account/purge")(routeCtx({ userId: "u1" }), site.ctx)).toMatchObject({
			ok: true,
			deleted: { deliveries: 50 },
		});
		expect(everything(site.docs)).not.toMatch(/p\d+@example\.com/);
	});
});

describe("opt-outs outlive account deletion", () => {
	it("keeps an unsubscribe as a hash, so the address isn't emailed again", async () => {
		const site = countingContext(RESEND);
		const email = "patron@example.com";
		await queue(site.ctx, "early:episodes:e1", [{ email, userId: "u1" }]);
		const id = await subscriptionId(email, SUPPORTERS_SCOPE);
		const token = await signToken(LINK_KEY, id);
		await route("unsubscribe")(
			routeCtx("", `https://example.com/_emdash/api/plugins/mm-notify/unsubscribe?token=${token}`),
			site.ctx,
		);
		expect(await route("account/purge")(routeCtx({ userId: "u1", email }), site.ctx)).toMatchObject(
			{ ok: true, suppressed: 1 },
		);
		// No address is kept, only a keyed hash and the status.
		expect(everything(site.docs)).not.toMatch(/patron/);
		expect([...site.docs("suppressions").values()]).toEqual([
			{ status: "unsubscribed", since: expect.any(String) },
		]);

		// Still a patron, so payments lists the address again.
		const again = await queue(site.ctx, "early:episodes:e2", [email]);
		expect(again).toMatchObject({ queued: 0, skipped: { optedOut: 1 } });
		const exported = (await route("account/export")(routeCtx({ email }), site.ctx)) as {
			data: { suppression: { status: string } | null };
		};
		expect(exported.data.suppression).toMatchObject({ status: "unsubscribed" });
	});

	it("keeps a complaint, and nothing for a supporter who never opted out", async () => {
		const site = countingContext(RESEND);
		await queue(site.ctx, "early:episodes:e1", ["angry@example.com", "happy@example.com"]);
		const id = await subscriptionId("angry@example.com", SUPPORTERS_SCOPE);
		site.docs("subscriptions").set(id, {
			...(site.docs("subscriptions").get(id) as Doc),
			status: "complained",
		});
		await route("account/purge")(routeCtx({ email: "angry@example.com" }), site.ctx);
		await route("account/purge")(routeCtx({ email: "happy@example.com" }), site.ctx);
		const again = await queue(site.ctx, "early:episodes:e2", [
			"angry@example.com",
			"happy@example.com",
		]);
		expect(again).toMatchObject({ queued: 1, skipped: { optedOut: 1 } });
	});
});

describe("errors keep no address", () => {
	const smtpError = (email: string) =>
		new Error(
			`Mailbox unavailable (550 5.1.1 <${email}>: Recipient address rejected: User unknown).`,
		);

	it("redacts an SMTP reply on a failed supporter delivery", async () => {
		const email = "bob@example.com";
		const site = countingContext(
			{},
			{
				siteEmail: true,
				send: () => {
					throw smtpError(email);
				},
			},
		);
		await queue(site.ctx, "early:episodes:e1", [email]);
		for (let run = 0; run < 5; run++) await runTask(site.ctx, "supporters");
		const delivery = [...site.docs("deliveries").values()].find((d) => d.status === "failed");
		expect(delivery?.lastError).toContain("[address]");
		await route("account/purge")(routeCtx({ email }), site.ctx);
		expect(everything(site.docs)).not.toMatch(/bob/);
	});

	it("redacts an SMTP reply on a notice, and cleans one saved before", async () => {
		const site = countingContext(
			{ collections: "episodes" },
			{
				siteEmail: true,
				send: (sent) => {
					throw smtpError(sent.to);
				},
			},
		);
		const now = new Date();
		site.docs("subscriptions").set("sub-1", {
			email: "carol@example.com",
			scope: "all",
			status: "active",
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
			confirmedAt: now.toISOString(),
			confirmationSentAt: null,
		});
		site.docs("notices").set("episodes:e1", {
			...(newNotice({
				collection: "episodes",
				entryId: "e1",
				title: "Part One",
				url: "https://example.com/episodes/part-one",
				series: null,
				scopes: ["all"],
				now,
			}) as unknown as Doc),
			// Saved by an earlier version.
			lastError: "site_email_error: 550 <dave@example.com>: unknown",
			failures: 1,
		});
		const stats = (await route("stats")(routeCtx({}), site.ctx)) as {
			notices: Array<{ lastError: string }>;
		};
		expect(stats.notices[0]?.lastError).not.toMatch(/dave/);
		await runTask(site.ctx, "drain");
		const notice = site.docs("notices").get("episodes:e1") as { lastError: string };
		expect(notice.lastError).toContain("[address]");
		expect(everything(site.docs).replace(/"email":"carol@example\.com"/g, "")).not.toMatch(
			/carol|dave/,
		);
	});

	it("takes out addresses and named local parts", () => {
		expect(redactError("550 5.1.1 <Bob.Smith+x@Example.com>: rejected")).toBe(
			"550 5.1.1 <[address]>: rejected",
		);
		expect(redactError("550 bob.smith... User unknown", ["bob.smith@example.com"])).toBe(
			"550 [address]... User unknown",
		);
		// Short local parts would match ordinary words, so only full addresses go.
		expect(redactError("421 al try later", ["al@example.com"])).toBe("421 al try later");
		expect(redactError(null)).toBeNull();
		expect(redactError("x".repeat(400))).toHaveLength(300);
	});
});
