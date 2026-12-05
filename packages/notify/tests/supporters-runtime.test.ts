import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, describe, expect, it } from "vitest";
import { subscriptionId } from "../src/tokens.js";

/**
 * Supporter emails (`supporters/queue`, `supporters/task` and the
 * `supporters` cron task) through EmDash's runtime, with the plugin
 * sandboxed and Resend as a queued fake (`host.http.respond`).
 */

const RESEND = "https://api.resend.com";
const DAY = 86_400_000;
let host: PluginRuntimeTestHost;

async function setup(settings: Record<string, string | number>) {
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
	// Raw fixtures: secrets can't be saved through the admin in the test host.
	for (const [key, value] of Object.entries(settings)) {
		await host.fixtures.plugin.setting(key, value);
	}
}

const RESEND_SETTINGS = {
	collections: "episodes",
	fromAddress: "Demo <news@example.com>",
	resendApiKey: "re_test_key",
};

afterEach(async () => {
	adminUser = undefined;
	await host.dispose();
});

let adminUser: { id: string; email: string } | undefined;

async function admin(route: string, body: unknown = {}) {
	adminUser ??= await host.fixtures.user({ email: "admin@example.com", role: "admin" });
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: { "X-EmDash-Request": "1" },
		user: {
			id: adminUser.id,
			email: adminUser.email,
			name: null,
			role: 50,
			createdAt: new Date(0).toISOString(),
		},
	});
	const json = (await response.json()) as { data?: Record<string, unknown> };
	return { status: response.status, body: json.data ?? (json as Record<string, unknown>) };
}

async function call(route: string, body: unknown = {}) {
	const response = await host.actions.routes.request(route, { method: "POST", body });
	const json = (await response.json()) as { data?: Record<string, unknown> };
	return json.data ?? (json as Record<string, unknown>);
}

function ok(body: unknown) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

type SentEmail = {
	to: string[];
	subject: string;
	html: string;
	text: string;
	headers?: Record<string, string>;
};

function batches(): SentEmail[][] {
	return host.http
		.requests()
		.filter((request) => request.url === `${RESEND}/emails/batch`)
		.map((request) => JSON.parse(new TextDecoder().decode(request.body)) as SentEmail[]);
}

async function drain() {
	await host.transport.invokeHook("cron", {
		name: "supporters",
		scheduledAt: new Date().toISOString(),
	});
}

const MESSAGE = {
	key: "early:episodes:e1",
	title: "Part One",
	url: "/early/part-one",
	subject: "Early access: {title} — {site}",
	intro: "Supporters can read this before everyone else:",
	expiresAt: new Date(Date.now() + 3 * DAY).toISOString(),
};

async function queue(recipients: unknown[], message: Record<string, unknown> = MESSAGE) {
	return (await admin("supporters/queue", { message, recipients })).body;
}

/** The token in an email's one-click unsubscribe header. */
function unsubscribeToken(email: SentEmail): string {
	const header = email.headers?.["List-Unsubscribe"] ?? "";
	const token = /token=([a-z0-9.]+)/.exec(header)?.[1];
	if (!token) throw new Error(`no token in ${header}`);
	return token;
}

async function subscribeAndConfirm(email: string, scope = "all") {
	await host.http.respond(`${RESEND}/emails`, ok({ id: "confirm" }));
	expect(await call("subscribe", { email, scope })).toEqual({ ok: true });
	const confirmation = host.http
		.requests()
		.filter((request) => request.url === `${RESEND}/emails`)
		.at(-1);
	const text = JSON.parse(new TextDecoder().decode(confirmation?.body)).text as string;
	const token = /token=([a-z0-9.]+)/.exec(text)?.[1];
	if (!token) throw new Error("no token");
	expect(await call("confirm", { token })).toMatchObject({ ok: true });
	return token;
}

async function setSupporterStatus(email: string, status: string) {
	const id = await subscriptionId(email, "supporters");
	await host.fixtures.plugin.storage("subscriptions", id, {
		email,
		scope: "supporters",
		status,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		confirmedAt: null,
		confirmationSentAt: null,
	});
}

describe("supporter emails through Resend", () => {
	it("queues one email per supporter, sends it with its own unsubscribe, and forgets the address", async () => {
		await setup(RESEND_SETTINGS);
		expect(
			await queue(["A@Example.com", { email: "b@example.com", userId: "user-b" }, "not-an-email"]),
		).toEqual({ ok: true, queued: 2, skipped: { duplicate: 0, optedOut: 0, invalid: 1 } });

		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [{ id: "1" }, { id: "2" }] }));
		await drain();
		const sent = batches();
		expect(sent).toHaveLength(1);
		const emails = sent[0] ?? [];
		expect(emails.map((email) => email.to[0])).toEqual(
			expect.arrayContaining(["a@example.com", "b@example.com"]),
		);
		const first = emails[0] as SentEmail;
		expect(first.subject).toBe("Early access: Part One — Demo");
		expect(first.html).toContain('href="https://example.com/early/part-one"');
		expect(first.text).toContain("Supporters can read this before everyone else:");
		expect(first.text).toContain("You're receiving this because you're a supporter of Demo.");
		expect(first.text).toMatch(
			/Stop these emails: https:\/\/example\.com\/subscribe\/manage\?token=/,
		);
		expect(first.headers?.["List-Unsubscribe"]).toMatch(
			/^<https:\/\/example\.com\/_emdash\/api\/plugins\/[^/]+\/unsubscribe\?token=[a-z0-9.]+>$/,
		);
		expect(first.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

		// Finished deliveries keep no address; the alias for user-b is never sent.
		const deliveries = await host.inspect.storage.list<{ status: string; email: unknown }>(
			"deliveries",
		);
		expect(deliveries.map((item) => item.data.status).sort()).toEqual(["alias", "sent", "sent"]);
		expect(JSON.stringify(deliveries)).not.toContain("@example.com");

		// Nothing left: the next run sends nothing.
		await drain();
		expect(batches()).toHaveLength(1);
	});

	it("never sends one message twice to an address or a site user", async () => {
		await setup(RESEND_SETTINGS);
		expect(
			await queue(["a@example.com", { email: "b@example.com", userId: "user-b" }]),
		).toMatchObject({ queued: 2 });
		// Queued again, before and after sending: the same address, and another
		// address of the same user, are skipped.
		expect(await queue(["a@example.com", { email: "b2@example.com", userId: "user-b" }])).toEqual({
			ok: true,
			queued: 0,
			skipped: { duplicate: 2, optedOut: 0, invalid: 0 },
		});
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await drain();
		expect(await queue(["a@example.com", "b@example.com"])).toMatchObject({
			queued: 0,
			skipped: { duplicate: 2 },
		});
		await drain();
		expect(batches()).toHaveLength(1);
		expect(batches()[0]).toHaveLength(2);

		// An address queued without its user, then with it: the user's other
		// addresses are skipped from then on.
		const other = { ...MESSAGE, key: "early:episodes:e9" };
		expect(await queue(["c@example.com"], other)).toMatchObject({ queued: 1 });
		expect(await queue([{ email: "c@example.com", userId: "user-c" }], other)).toMatchObject({
			queued: 0,
			skipped: { duplicate: 1 },
		});
		expect(await queue([{ email: "c2@example.com", userId: "user-c" }], other)).toMatchObject({
			queued: 0,
			skipped: { duplicate: 1 },
		});

		// Another message goes to them again.
		expect(await queue(["a@example.com"], { ...MESSAGE, key: "early:episodes:e2" })).toMatchObject({
			queued: 1,
		});
	});

	it("lets supporters stop these emails without leaving the public announcements, and the reverse", async () => {
		await setup(RESEND_SETTINGS);
		const publicToken = await subscribeAndConfirm("a@example.com");
		await queue(["a@example.com", "z@example.com"]);
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await drain();
		const toA = (batches()[0] ?? []).find((email) => email.to[0] === "a@example.com");
		if (!toA) throw new Error("no email to a");

		// One click in the mail app stops only supporter emails.
		const url = `https://example.com/_emdash/api/plugins/mm-notify/unsubscribe?token=${unsubscribeToken(toA)}`;
		const response = await host.actions.routes.request("unsubscribe", {
			method: "POST",
			url,
			rawBody: "List-Unsubscribe=One-Click",
		});
		expect(response.status).toBe(200);
		const manage = await call("manage", { token: publicToken });
		expect(manage.subscriptions).toEqual(
			expect.arrayContaining([
				{ scope: "all", label: "everything new", status: "active" },
				{ scope: "supporters", label: "emails for supporters", status: "unsubscribed" },
			]),
		);
		expect(await queue(["a@example.com"], { ...MESSAGE, key: "early:episodes:e2" })).toMatchObject({
			queued: 0,
			skipped: { optedOut: 1 },
		});

		// Public announcements still reach a, and never the supporter-only z.
		const created = (await host.actions.content.create("episodes", {
			data: { title: "Public one", series: "alpha" },
			slug: "public-one",
		})) as { data: { item: { id: string } } };
		await host.actions.content.publish("episodes", created.data.item.id);
		await host.waitForDeferredTasks();
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await host.transport.invokeHook("cron", {
			name: "drain",
			scheduledAt: new Date().toISOString(),
		});
		expect((batches()[1] ?? []).map((email) => email.to[0])).toEqual(["a@example.com"]);

		// Supporter emails come back from the manage page only for an address that had them.
		expect(
			await call("manage", { token: publicToken, action: "subscribe", scope: "supporters" }),
		).toMatchObject({ ok: true });
		const other = await subscribeAndConfirm("public-only@example.com");
		expect(
			await call("manage", { token: other, action: "subscribe", scope: "supporters" }),
		).toEqual({ ok: false, error: "invalid-scope" });
		// Leaving the public announcements leaves supporter emails alone.
		await call("manage", { token: publicToken, action: "unsubscribe", scope: "all" });
		expect(await queue(["a@example.com"], { ...MESSAGE, key: "early:episodes:e3" })).toMatchObject({
			queued: 1,
		});
	});

	it("skips readers who opted out after queueing, and messages past their expiry", async () => {
		await setup(RESEND_SETTINGS);
		await queue(["a@example.com", "b@example.com"]);
		await queue(["c@example.com"], {
			...MESSAGE,
			key: "early:episodes:old",
			expiresAt: new Date(Date.now() - 1000).toISOString(),
		});
		await setSupporterStatus("a@example.com", "unsubscribed");
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await drain();
		expect((batches()[0] ?? []).map((email) => email.to[0])).toEqual(["b@example.com"]);
		const statuses = (await host.inspect.storage.list<{ status: string }>("deliveries"))
			.map((item) => item.data.status)
			.sort();
		expect(statuses).toEqual(["sent", "skipped", "skipped"]);
	});

	it("keeps an address that bounced from supporter emails", async () => {
		await setup(RESEND_SETTINGS);
		await setSupporterStatus("bounced@example.com", "bounced");
		expect(await queue(["bounced@example.com"])).toMatchObject({
			queued: 0,
			skipped: { optedOut: 1 },
		});
	});

	it("retries a batch Resend refuses for now, and gives up on one it rejects", async () => {
		await setup(RESEND_SETTINGS);
		await queue(["a@example.com"]);
		await host.http.respond(
			`${RESEND}/emails/batch`,
			new Response(JSON.stringify({ name: "rate_limit_exceeded", message: "slow down" }), {
				status: 429,
			}),
		);
		await drain();
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await drain();
		expect(batches()).toHaveLength(2);
		expect(
			(await host.inspect.storage.list<{ status: string }>("deliveries")).map(
				(item) => item.data.status,
			),
		).toEqual(["sent"]);

		await queue(["b@example.com"], { ...MESSAGE, key: "early:episodes:e2" });
		await host.http.respond(
			`${RESEND}/emails/batch`,
			new Response(JSON.stringify({ name: "validation_error", message: "bad from" }), {
				status: 422,
			}),
		);
		await drain();
		const failed = (
			await host.inspect.storage.list<{ status: string; lastError: string }>("deliveries")
		).find((item) => item.data.status === "failed");
		expect(failed?.data.lastError).toContain("validation_error");
	});
});

describe("supporter emails through the site's email", () => {
	it("sends one at a time, without headers", async () => {
		await setup({ collections: "episodes" });
		await queue(["a@example.com", "b@example.com"]);
		await drain();
		const sent = (await host.inspect.email()) as Array<{
			to: string;
			subject: string;
			text: string;
		}>;
		expect(sent.map((email) => email.to).sort()).toEqual(["a@example.com", "b@example.com"]);
		expect(sent[0]?.subject).toBe("Early access: Part One — Demo");
		expect(sent[0]?.text).toContain("https://example.com/early/part-one");
		await drain();
		expect(await host.inspect.email()).toHaveLength(2);
	});
});

describe("supporters routes", () => {
	it("refuses malformed messages and lists, and queues nothing while email isn't set up", async () => {
		await setup({ ...RESEND_SETTINGS, fromAddress: "" });
		expect(await queue(["a@example.com"])).toEqual({ ok: false, error: "not-configured" });
		await host.fixtures.plugin.setting("fromAddress", "Demo <news@example.com>");
		expect(await queue(["a@example.com"], { ...MESSAGE, key: "has spaces" })).toEqual({
			ok: false,
			error: "invalid-message",
		});
		expect(await queue(["a@example.com"], { ...MESSAGE, url: "//elsewhere.example/x" })).toEqual({
			ok: false,
			error: "invalid-message",
		});
		const tooMany = Array.from({ length: 51 }, (_, i) => `r${i}@example.com`);
		expect(await queue(tooMany)).toEqual({ ok: false, error: "invalid-recipients" });
	});

	it("queues nothing while the site has no address for the links", async () => {
		host = await createPluginRuntimeTestHost({ site: { name: "Demo", url: "" } });
		for (const [key, value] of Object.entries(RESEND_SETTINGS)) {
			await host.fixtures.plugin.setting(key, value);
		}
		expect(await queue(["a@example.com"])).toEqual({ ok: false, error: "no-site-url" });
	});

	it("exports and purges the supporter emails waiting for an address", async () => {
		await setup(RESEND_SETTINGS);
		await queue(["reader@example.com", "other@example.com"]);
		const exported = (await admin("account/export", { email: "reader@example.com" })).body;
		expect(exported).toMatchObject({
			ok: true,
			data: {
				subscriptions: [{ scope: "supporters", status: "active" }],
				supporterEmails: [{ title: "Part One", status: "queued" }],
			},
		});
		expect((await admin("account/purge", { email: "reader@example.com" })).body).toEqual({
			ok: true,
			deleted: { subscriptions: 1, deliveries: 1 },
			suppressed: 0,
		});
		expect((await admin("account/purge", { email: "reader@example.com" })).body).toEqual({
			ok: true,
			deleted: { subscriptions: 0, deliveries: 0 },
			suppressed: 0,
		});
		await host.http.respond(`${RESEND}/emails/batch`, ok({ data: [] }));
		await drain();
		expect((batches()[0] ?? []).map((email) => email.to[0])).toEqual(["other@example.com"]);
	});

	it("purges a reader's other addresses by user, and keeps their opt-outs as hashes", async () => {
		await setup(RESEND_SETTINGS);
		await queue([
			{ email: "reader@example.com", userId: "u1" },
			{ email: "other@example.com", userId: "u2" },
		]);
		await queue([{ email: "pay@elsewhere.example", userId: "u1" }], {
			...MESSAGE,
			key: "early:episodes:e2",
		});
		await setSupporterStatus("pay@elsewhere.example", "unsubscribed");
		// The opt-out record lost its user above; queueing again with the user restores it.
		await queue([{ email: "pay@elsewhere.example", userId: "u1" }], {
			...MESSAGE,
			key: "early:episodes:e3",
		});
		const account = { userId: "u1", email: "reader@example.com" };
		const exported = (await admin("account/export", account)).body as {
			data: { subscriptions: Array<{ email: string; status: string }> };
		};
		expect(exported.data.subscriptions.map((item) => [item.email, item.status]).sort()).toEqual([
			["pay@elsewhere.example", "unsubscribed"],
			["reader@example.com", "active"],
		]);
		expect((await admin("account/purge", account)).body).toEqual({
			ok: true,
			deleted: { subscriptions: 2, deliveries: 2 },
			suppressed: 1,
		});
		const stored = JSON.stringify([
			...(await host.inspect.storage.list("subscriptions")),
			...(await host.inspect.storage.list("deliveries")),
			...(await host.inspect.storage.list("suppressions")),
		]);
		expect(stored).not.toMatch(/reader@|pay@elsewhere/);
		expect(stored).toMatch(/other@example\.com/);
		// The address comes back (a pledge outlives the account): still opted out.
		expect(
			await queue(["pay@elsewhere.example"], { ...MESSAGE, key: "early:episodes:e4" }),
		).toMatchObject({
			queued: 0,
			skipped: { optedOut: 1 },
		});
	});

	it("counts supporter records apart from public subscriptions", async () => {
		await setup(RESEND_SETTINGS);
		await subscribeAndConfirm("a@example.com");
		await queue(["a@example.com", "b@example.com"]);
		expect((await admin("stats")).body).toMatchObject({
			subscriptions: { active: 1 },
			supporterEmails: {
				subscriptions: { active: 2, unsubscribed: 0 },
				queued: 2,
				messages: [{ key: "early:episodes:e1", title: "Part One" }],
			},
		});
	});

	it("keeps the site task's progress under a lease", async () => {
		await setup(RESEND_SETTINGS);
		const taken = (await admin("supporters/task", { action: "take" })).body;
		expect(taken).toMatchObject({ ok: true, task: null, lease: expect.any(String) });
		expect((await admin("supporters/task", { action: "take" })).body).toMatchObject({
			ok: false,
			error: "busy",
		});
		expect(
			(await admin("supporters/task", { action: "save", lease: "someone-else", task: {} })).body,
		).toEqual({ ok: false, error: "lost-lease" });
		expect(
			(
				await admin("supporters/task", {
					action: "save",
					lease: taken.lease,
					task: { since: "2030-01-01T00:00:00.000Z" },
					release: true,
				})
			).body,
		).toMatchObject({ ok: true });
		expect((await admin("supporters/task", { action: "take" })).body).toMatchObject({
			ok: true,
			task: { since: "2030-01-01T00:00:00.000Z" },
		});
		expect((await admin("supporters/task", { action: "read" })).body).toMatchObject({
			ok: true,
			task: { since: "2030-01-01T00:00:00.000Z" },
		});
	});

	it("keeps the supporter routes away from readers, and schedules the sending task", async () => {
		await setup(RESEND_SETTINGS);
		const reader = await host.fixtures.user({ email: "reader@example.com", role: "subscriber" });
		for (const route of ["supporters/queue", "supporters/task"]) {
			const response = await host.actions.routes.request(route, {
				method: "POST",
				body: { action: "read" },
				headers: { "X-EmDash-Request": "1" },
				user: {
					id: reader.id,
					email: reader.email,
					name: null,
					role: 10,
					createdAt: new Date(0).toISOString(),
				},
			});
			expect(response.status).toBe(403);
		}
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain('"supporters"');
	});
});
