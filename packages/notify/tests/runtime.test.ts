import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { hmacSha256, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * End-to-end through EmDash's runtime: real publishes fire the hook, routes go
 * through the host, and Resend is a queued fake (`host.http.respond`).
 */

const RESEND = "https://api.resend.com";
const WEBHOOK_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
let host: PluginRuntimeTestHost;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Demo", url: "https://example.com" } });
	await host.fixtures.collection({
		slug: "episodes",
		label: "Episodes",
		urlPattern: "/episodes/{slug}",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "series", label: "Series", type: "string", indexed: true },
		],
	});
	await host.fixtures.collection({
		slug: "pages",
		label: "Pages",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});
	const settings: Record<string, string | number> = {
		collections: "episodes",
		fromAddress: "Demo <news@example.com>",
		resendApiKey: "re_test_key",
		resendWebhookSecret: WEBHOOK_SECRET,
	};
	// Raw fixtures: saving secrets through the admin needs EMDASH_ENCRYPTION_KEY,
	// which the test host can't set. `ctx.settings.list()` decrypts either way.
	for (const [key, value] of Object.entries(settings))
		await host.fixtures.plugin.setting(key, value);
});

afterEach(async () => {
	adminUser = undefined;
	await host.dispose();
});

function ok(body: unknown) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

async function call(route: string, body: unknown = {}) {
	const response = await host.actions.routes.request(route, { method: "POST", body });
	const json = (await response.json()) as { data?: Record<string, unknown> };
	return json.data ?? (json as Record<string, unknown>);
}

const ADMIN = {
	id: "admin",
	email: "admin@example.com",
	name: null,
	role: 50,
	createdAt: new Date(0).toISOString(),
};

let adminUser: { id: string; email: string } | undefined;

async function admin(route: string, body: unknown = {}) {
	adminUser ??= await host.fixtures.user({ email: "admin@example.com", role: "admin" });
	const user = adminUser;
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		user: { ...ADMIN, id: user.id, email: user.email },
	});
	return {
		status: response.status,
		body: ((await response.json()) as { data: Record<string, unknown> }).data,
	};
}

function sentBodies(path: string) {
	return host.http
		.requests()
		.filter((request) => request.url === `${RESEND}${path}`)
		.map((request) => ({
			headers: request.headers,
			body: JSON.parse(new TextDecoder().decode(request.body)),
		}));
}

/** Subscribes and confirms, returning the token from the confirmation email. */
async function subscribeAndConfirm(email: string, scope = "all") {
	await host.http.respond(`${RESEND}/emails`, ok({ id: "email-1" }));
	expect(await call("subscribe", { email, scope })).toEqual({ ok: true });
	const confirmation = sentBodies("/emails").at(-1);
	const token = /token=([a-z0-9.]+)/.exec(confirmation?.body.text ?? "")?.[1];
	if (!token) throw new Error("no token in the confirmation email");
	expect(await call("confirm", { token })).toMatchObject({ ok: true, scope });
	return token;
}

async function publishEpisode(title: string, series = "alpha") {
	const created = (await host.actions.content.create("episodes", {
		data: { title, series },
		slug: title.toLowerCase().replaceAll(" ", "-"),
	})) as { data: { item: { id: string } } };
	const id = created.data.item.id;
	await host.actions.content.publish("episodes", id);
	await host.waitForDeferredTasks();
	return id;
}

async function drain() {
	await host.transport.invokeHook("cron", { name: "drain", scheduledAt: new Date().toISOString() });
}

describe("setup", () => {
	it("schedules the send task when activated", async () => {
		const tasks = await host.inspect.scheduledTasks();
		expect(JSON.stringify(tasks)).toContain("drain");
	});
});

describe("subscribing", () => {
	it("sends a confirmation email and activates on confirm", async () => {
		await subscribeAndConfirm("Reader@Example.com");
		const [confirmation] = sentBodies("/emails");
		expect(confirmation?.headers.authorization).toBe("Bearer re_test_key");
		expect(confirmation?.headers["user-agent"]).toContain("emdash-notify");
		expect(confirmation?.headers["idempotency-key"]).toMatch(/^confirm\//);
		expect(confirmation?.body).toMatchObject({
			from: "Demo <news@example.com>",
			to: ["reader@example.com"],
			subject: "Confirm your subscription to Demo",
		});
		expect(confirmation?.body.text).toContain("https://example.com/subscribe/confirm?token=");
	});

	it("doesn't email again for an active or recently asked subscription", async () => {
		await subscribeAndConfirm("reader@example.com");
		expect(await call("subscribe", { email: "reader@example.com" })).toEqual({ ok: true });
		await host.http.respond(`${RESEND}/emails`, ok({ id: "email-2" }));
		expect(await call("subscribe", { email: "other@example.com" })).toEqual({ ok: true });
		expect(await call("subscribe", { email: "other@example.com" })).toEqual({ ok: true });
		expect(sentBodies("/emails")).toHaveLength(2);
	});

	it("rejects bad input and ignores the honeypot", async () => {
		expect(await call("subscribe", { email: "nope" })).toEqual({
			ok: false,
			error: "invalid-email",
		});
		expect(await call("subscribe", { email: "a@example.com", scope: "collection:pages" })).toEqual({
			ok: false,
			error: "invalid-scope",
		});
		expect(await call("subscribe", { email: "a@example.com", website: "spam" })).toEqual({
			ok: true,
		});
		expect(await call("confirm", { token: "forged.token" })).toEqual({
			ok: false,
			error: "invalid-token",
		});
		expect(sentBodies("/emails")).toHaveLength(0);
	});

	it("says so when sending isn't set up", async () => {
		// A Resend key needs a from address on the verified domain.
		await host.fixtures.plugin.setting("fromAddress", "");
		expect(await call("subscribe", { email: "a@example.com" })).toEqual({
			ok: false,
			error: "not-configured",
		});
		expect(sentBodies("/emails")).toHaveLength(0);
	});
});

describe("without a Resend key", () => {
	// The test host gives every site an email transport, standing in for
	// EmDash's email settings (SMTP, for example); `inspect.email()` lists
	// what it was asked to deliver.
	beforeEach(async () => {
		await host.fixtures.plugin.setting("resendApiKey", "");
	});

	async function delivered() {
		return (await host.inspect.email()) as Array<{ to: string; subject: string; text: string }>;
	}

	it("sends confirmations and new entries through the site's own email", async () => {
		expect(await call("subscribe", { email: "Reader@Example.com", scope: "all" })).toEqual({
			ok: true,
		});
		const [confirmation] = await delivered();
		expect(confirmation).toMatchObject({
			to: "reader@example.com",
			subject: "Confirm your subscription to Demo",
		});
		const token = /token=([a-z0-9.]+)/.exec(confirmation?.text ?? "")?.[1];
		expect(await call("confirm", { token })).toMatchObject({ ok: true, scope: "all" });

		await publishEpisode("Part One", "alpha");
		await drain();
		const notice = (await delivered()).at(-1);
		expect(notice).toMatchObject({ to: "reader@example.com", subject: "Part One — Demo" });
		expect(notice?.text).toContain("https://example.com/episodes/part-one");
		expect(notice?.text).toContain("https://example.com/subscribe/manage?token=");
		expect(host.http.requests()).toHaveLength(0);

		const stats = await admin("stats");
		expect(stats.body).toMatchObject({ problems: [], delivery: "site" });
	});
});

describe("announcing new entries", () => {
	it("emails each active subscriber once, with unsubscribe headers", async () => {
		await subscribeAndConfirm("a@example.com", "all");
		await subscribeAndConfirm("a@example.com", "series:episodes:alpha");
		await subscribeAndConfirm("b@example.com", "series:episodes:beta");
		await subscribeAndConfirm("c@example.com", "collection:episodes");
		await host.http.respond(`${RESEND}/emails`, ok({ id: "pending" }));
		await call("subscribe", { email: "pending@example.com" });

		const id = await publishEpisode("Part One", "alpha");
		expect(await host.inspect.storage.get("notices", `episodes:${id}`)).toMatchObject({
			status: "queued",
			title: "Part One",
			url: "https://example.com/episodes/part-one",
		});

		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [{ id: "1" }, { id: "2" }] }));
		await drain();
		const [batch] = sentBodies("/emails/batch");
		expect(batch?.headers["idempotency-key"]).toBe(`notice/episodes:${id}/0`);
		const emails = batch?.body as Array<Record<string, unknown>>;
		expect(emails.map((email) => email.to)).toEqual([["a@example.com"], ["c@example.com"]]);
		expect(emails[0]).toMatchObject({ subject: "Part One — Demo" });
		const headers = emails[0]?.headers as Record<string, string>;
		expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
		expect(headers["List-Unsubscribe"]).toMatch(
			/^<https:\/\/example\.com\/_emdash\/api\/plugins\/mm-notify\/unsubscribe\?token=[a-z0-9.]+>$/,
		);
		expect(emails[0]?.html).toContain("https://example.com/subscribe/manage?token=");
		expect(await host.inspect.storage.get("notices", `episodes:${id}`)).toMatchObject({
			status: "sent",
			sent: 2,
		});
	});

	it("never announces an entry twice, or entries in other collections", async () => {
		await subscribeAndConfirm("a@example.com");
		const id = await publishEpisode("Once");
		await host.actions.content.unpublish("episodes", id);
		await host.actions.content.publish("episodes", id);
		await host.waitForDeferredTasks();
		const notices = await host.inspect.storage.list("notices");
		expect(notices).toHaveLength(1);

		const page = (await host.actions.content.create("pages", { data: { title: "About" } })) as {
			data: { item: { id: string } };
		};
		await host.actions.content.publish("pages", page.data.item.id);
		await host.waitForDeferredTasks();
		expect(await host.inspect.storage.list("notices")).toHaveLength(1);
	});

	it("cancels the notice when the entry is unpublished before sending", async () => {
		await subscribeAndConfirm("a@example.com");
		const id = await publishEpisode("Oops");
		await host.actions.content.unpublish("episodes", id);
		await drain();
		expect(await host.inspect.storage.get("notices", `episodes:${id}`)).toMatchObject({
			status: "cancelled",
		});
		expect(sentBodies("/emails/batch")).toHaveLength(0);
	});

	it("retries server errors and gives up on rejected requests", async () => {
		await subscribeAndConfirm("a@example.com");
		const id = await publishEpisode("Flaky");
		await host.http.respond(
			`${RESEND}/emails/batch`,
			new Response(JSON.stringify({ name: "application_error", message: "boom" }), { status: 500 }),
		);
		await drain();
		expect(await host.inspect.storage.get("notices", `episodes:${id}`)).toMatchObject({
			status: "queued",
			failures: 1,
		});
		await host.http.respond(
			`${RESEND}/emails/batch`,
			new Response(JSON.stringify({ name: "validation_error", message: "domain not verified" }), {
				status: 403,
			}),
		);
		await drain();
		expect(await host.inspect.storage.get("notices", `episodes:${id}`)).toMatchObject({
			status: "failed",
			lastError: "validation_error: domain not verified",
		});
	});
});

describe("unsubscribing and managing", () => {
	it("unsubscribes with one click, and redirects people to the manage page", async () => {
		const token = await subscribeAndConfirm("a@example.com");
		const url = `https://example.com/_emdash/api/plugins/mm-notify/unsubscribe?token=${token}`;
		const opened = await host.actions.routes.request("unsubscribe", { method: "GET", url });
		expect(opened.status).toBe(303);
		expect(opened.headers.get("location")).toBe(
			`https://example.com/subscribe/manage?token=${token}`,
		);
		expect((await call("manage", { token })).subscriptions).toEqual([
			{ scope: "all", label: "everything new", status: "active" },
		]);

		const clicked = await host.actions.routes.request("unsubscribe", {
			method: "POST",
			url,
			rawBody: "List-Unsubscribe=One-Click",
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(clicked.status).toBe(200);
		expect((await call("manage", { token })).subscriptions).toEqual([
			{ scope: "all", label: "everything new", status: "unsubscribed" },
		]);
	});

	it("manages every subscription of the address from one link", async () => {
		const token = await subscribeAndConfirm("a@example.com");
		const added = await call("manage", {
			token,
			action: "subscribe",
			scope: "series:episodes:alpha",
		});
		expect(added).toMatchObject({ ok: true, email: "a•••@example.com" });
		expect((added.subscriptions as unknown[]).length).toBe(2);
		const off = await call("manage", { token, action: "unsubscribe-all" });
		expect((off.subscriptions as Array<{ status: string }>).map((s) => s.status)).toEqual([
			"unsubscribed",
			"unsubscribed",
		]);
		expect(await call("manage", { token: "bad" })).toEqual({ ok: false, error: "invalid-token" });
	});
});

describe("Resend webhooks", () => {
	async function webhook(payload: unknown, secret = WEBHOOK_SECRET) {
		const body = JSON.stringify(payload);
		const id = "msg_test";
		const timestamp = String(Math.floor(Date.now() / 1000));
		const key = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
		const mac = await hmacSha256(key, utf8(`${id}.${timestamp}.${body}`));
		const signature = btoa(String.fromCharCode(...mac));
		return host.actions.routes.request("webhooks/resend", {
			method: "POST",
			rawBody: body,
			headers: {
				"content-type": "application/json",
				"svix-id": id,
				"svix-timestamp": timestamp,
				"svix-signature": `v1,${signature}`,
			},
		});
	}

	it("stops email to addresses that bounce or complain", async () => {
		const token = await subscribeAndConfirm("a@example.com");
		const response = await webhook({
			type: "email.bounced",
			data: { to: ["a@example.com"], bounce: { type: "Permanent" } },
		});
		expect(response.status).toBe(200);
		// Supporter emails stop too: the address gets a bounced `supporters` record.
		expect((await call("manage", { token })).subscriptions).toEqual(
			expect.arrayContaining([
				{ scope: "all", label: "everything new", status: "bounced" },
				{ scope: "supporters", label: "emails for supporters", status: "bounced" },
			]),
		);
	});

	it("rejects unsigned requests", async () => {
		const response = await webhook(
			{ type: "email.complained", data: { to: ["a@example.com"] } },
			"whsec_d3JvbmcgZm9yZ2VkIHNlY3JldA==",
		);
		expect(response.status).toBe(401);
	});
});

describe("admin routes", () => {
	it("requires an administrator", async () => {
		const response = await host.actions.routes.request("stats", { method: "POST" });
		expect(response.status).toBeGreaterThanOrEqual(401);
	});

	it("reports, exports and purges", async () => {
		await subscribeAndConfirm("a@example.com");
		await subscribeAndConfirm("b@example.com");
		const stats = await admin("stats");
		expect(stats.body).toMatchObject({
			problems: [],
			subscriptions: { active: 2, pending: 0, unsubscribed: 0 },
		});
		const exported = await admin("export");
		expect((exported.body.items as Array<{ email: string }>).map((s) => s.email)).toEqual([
			"a@example.com",
			"b@example.com",
		]);
		expect((await admin("account/purge", { email: "A@example.com" })).body).toEqual({
			ok: true,
			deleted: { subscriptions: 1, deliveries: 0 },
			suppressed: 0,
		});
		expect((await admin("stats")).body).toMatchObject({ subscriptions: { active: 1 } });
	});

	it("exports and purges one address for account export and deletion (the purge-target shape)", async () => {
		await subscribeAndConfirm("reader@example.com");
		await subscribeAndConfirm("reader@example.com", "collection:episodes");
		await subscribeAndConfirm("other@example.com");

		const exported = await admin("account/export", {
			userId: "user-1",
			email: "Reader@Example.com",
		});
		expect(exported.status).toBe(200);
		expect(exported.body).toMatchObject({ ok: true, data: { email: "reader@example.com" } });
		const subscriptions = (exported.body.data as { subscriptions: Array<Record<string, unknown>> })
			.subscriptions;
		expect(subscriptions.map((s) => [s.scope, s.status]).sort()).toEqual([
			["all", "active"],
			["collection:episodes", "active"],
		]);
		expect(subscriptions[0]).toHaveProperty("label");
		// No link tokens or signing keys: only the address, scopes and dates.
		expect(JSON.stringify(exported.body)).not.toMatch(/token|key/i);

		// Without an address there is nothing to find.
		expect((await admin("account/export", { userId: "user-1" })).body).toEqual({
			ok: true,
			data: { email: null, subscriptions: [], supporterEmails: [], suppression: null },
		});
		expect((await admin("account/purge", { userId: "user-1" })).body).toEqual({
			ok: true,
			deleted: { subscriptions: 0, deliveries: 0 },
			suppressed: 0,
		});

		// { userId, email } and { email } both work; a second purge deletes nothing.
		expect(
			(await admin("account/purge", { userId: "user-1", email: "reader@example.com" })).body,
		).toEqual({ ok: true, deleted: { subscriptions: 2, deliveries: 0 }, suppressed: 0 });
		expect((await admin("account/purge", { email: "reader@example.com" })).body).toEqual({
			ok: true,
			deleted: { subscriptions: 0, deliveries: 0 },
			suppressed: 0,
		});
		expect(
			(
				(await admin("account/export", { email: "reader@example.com" })).body.data as {
					subscriptions: unknown[];
				}
			).subscriptions,
		).toEqual([]);
		// Other addresses are untouched.
		expect((await admin("stats")).body).toMatchObject({ subscriptions: { active: 1 } });
	});

	it("keeps account routes away from readers", async () => {
		const reader = await host.fixtures.user({ email: "reader@example.com", role: "subscriber" });
		for (const route of ["account/export", "account/purge"]) {
			const response = await host.actions.routes.request(route, {
				method: "POST",
				body: { email: "reader@example.com" },
				headers: { "X-EmDash-Request": "1" },
				user: { ...ADMIN, id: reader.id, email: reader.email, role: 10 },
			});
			expect(response.status).toBe(403);
		}
	});
});
