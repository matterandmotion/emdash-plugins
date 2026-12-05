/**
 * Regression tests for the P2-12b review findings, on a real EmDash
 * database with the real settings plugin:
 * - S-2: the sign-in routes refuse when the settings can't be read, rather
 *   than fall back to the config (which would open sign-up and skip Turnstile);
 * - S-5: a link signs nobody in to an account that is staff by then;
 * - S-6: the confirm page names the account, and says when it replaces
 *   another reader's session;
 * - S-7: deleting an account deletes its pending links, and expired links
 *   are pruned on sign-in and by a cron task;
 * - S-8: a site-wide hourly cap on sign-in emails, and `+tags` share the
 *   per-address limit.
 */
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmDeletion, requestDeletion } from "../src/account.js";
import { getSignInState } from "../src/astro.js";
import { handleSend, handleVerify } from "../src/handlers.js";
import {
	checkSendLimits,
	countSiteEmail,
	rateLimitAddress,
	siteCapReached,
} from "../src/limits.js";
import { configFromEmDash, DEFAULT_RATE_LIMITS, type ReadersOptions } from "../src/options.js";
import { PRUNE_SCHEDULE, PRUNE_TASK } from "../src/plugin.js";
import { pruneReaderStorage, readerStores, siteSalt } from "../src/server.js";
import { addressHash, issueToken, peekToken } from "../src/tokens.js";
import { deletionToken, type FakeSite, fakeSite } from "./fake-site.js";
import { MemoryStore } from "./memory-store.js";

vi.mock("emdash/middleware", () => ({
	// The cron task reaches the provider's storage through EmDash's runtime.
	withEmDashRuntime: (fn: (runtime: unknown) => unknown) => fn(site.runtime),
}));

const ORIGIN = "https://site.example";
let site: FakeSite;

async function setup(options: ReadersOptions = {}) {
	site = await fakeSite(options);
	return configFromEmDash(site.runtime.config);
}

afterEach(async () => {
	await site?.dispose();
});

const adapter = () => createKyselyAdapter(site.db);
const stores = () => readerStores(site.db);
const tokenCount = async () =>
	(
		await site.db
			.selectFrom("_plugin_storage")
			.select("id")
			.where("plugin_id", "=", "auth:readers")
			.where("collection", "=", "tokens")
			.execute()
	).length;

/** Waits for work `after()` runs once the response is out. */
async function settle(check: () => boolean | Promise<boolean> = () => false, ms = 1000) {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** An `Astro`/`APIContext`-like context with a recording session. */
function context(input: {
	path: string;
	user?: { id: string; email: string; role: number; name?: string | null } | null;
	form?: Record<string, string>;
	json?: Record<string, unknown>;
}) {
	const url = new URL(input.path, ORIGIN);
	const headers: Record<string, string> = { origin: ORIGIN };
	if (input.form) headers["content-type"] = "application/x-www-form-urlencoded";
	if (input.json) headers["content-type"] = "application/json";
	const request = new Request(url, {
		method: input.form || input.json ? "POST" : "GET",
		headers,
		body: input.form
			? new URLSearchParams(input.form)
			: input.json
				? JSON.stringify(input.json)
				: null,
	});
	const session = {
		user: null as { id: string } | null,
		regenerated: false,
		async regenerate() {
			this.regenerated = true;
		},
		set(_key: "user", value: { id: string }) {
			this.user = value;
		},
		destroy() {},
	};
	return {
		url,
		request,
		locals: { emdash: site.runtime, user: input.user ?? null },
		session,
		response: { headers: new Headers(), status: 200 },
	};
}

const send = (email: string, form = false) =>
	handleSend(
		context({
			path: "/_emdash/api/auth/readers/send",
			...(form ? { form: { email } } : { json: { email } }),
		}) as never,
	);
const verify = (token: string, form = false) => {
	const ctx = context({
		path: "/_emdash/api/auth/readers/verify",
		...(form ? { form: { token } } : { json: { token } }),
	});
	return { ctx, response: handleVerify(ctx as never) };
};
const code = async (response: Response) =>
	((await response.json()) as { error?: { code?: string } }).error?.code;

/** Makes the settings plugin answer as EmDash does for a disabled plugin. */
function disableSettingsPlugin() {
	const routes = site.plugins["mm-readers"];
	delete site.plugins["mm-readers"];
	return () => {
		if (routes) site.plugins["mm-readers"] = routes;
	};
}

describe("S-2: settings that can't be read refuse, never widen the policy", () => {
	it("a disabled settings plugin turns sign-in off, for every address, without using links up", async () => {
		await setup({ signUp: "open" });
		Object.assign(site.readerSettings, {
			signUp: "invite",
			invitedEmails: "invited@example.test",
		});
		const invitedLink = await site.signInLink("invited@example.test");
		const existing = await site.createUser("reader@example.test");
		const existingLink = await site.signInLink(existing.email, existing.id);
		const enable = disableSettingsPlugin();

		// The config says "open", but nobody gets a link while the plugin is off.
		for (const email of ["outsider@example.test", "reader@example.test"]) {
			const refused = await send(email);
			expect(refused.status).toBe(403);
			expect(await code(refused)).toBe("SIGN_IN_OFF");
		}
		const form = await send("outsider@example.test", true);
		expect(form.status).toBe(303);
		expect(form.headers.get("location")).toBe("/sign-in?error=SIGN_IN_OFF");
		await settle();
		expect(site.emails).toEqual([]);

		for (const token of [invitedLink, existingLink]) {
			const { ctx, response } = verify(token);
			const r = await response;
			expect(r.status).toBe(403);
			expect(await code(r)).toBe("SIGN_IN_OFF");
			expect(ctx.session.user).toBeNull();
			// The link still works once sign-in is back.
			expect(await peekToken(stores().tokens, token)).not.toBeNull();
		}
		expect(await adapter().getUserByEmail("invited@example.test")).toBeNull();

		// The sign-in page says so, with no form and no confirm button.
		const page = await getSignInState(
			context({ path: `/sign-in?token=${invitedLink}&error=SIGN_IN_OFF` }),
		);
		expect(page).toMatchObject({ off: true, available: true, token: null, error: null });
		expect(page.turnstileSiteKey).toBeNull();

		enable();
		const { response } = verify(invitedLink);
		expect((await response).status).toBe(200);
		expect(await adapter().getUserByEmail("invited@example.test")).not.toBeNull();
		const outsider = await send("outsider@example.test");
		expect(outsider.status).toBe(200);
		await settle(() => site.emails.length > 0, 200);
		// Still invite-only: the outsider gets nothing.
		expect(site.emails).toEqual([]);
	});

	it("keeps Turnstile: with the plugin off, sends are refused, not let through unchecked", async () => {
		await setup();
		Object.assign(site.readerSettings, {
			turnstileSiteKey: "1x00000000000000000000AA",
			turnstileSecretKey: "1x0000000000000000000000000000000AA",
		});
		disableSettingsPlugin();
		const refused = await send("anyone@example.test");
		expect(refused.status).toBe(403);
		await settle();
		expect(site.emails).toEqual([]);
	});

	it("a failing settings read refuses that request (try again), keeping the link", async () => {
		await setup();
		const link = await site.signInLink("new@example.test");
		const failures: Array<() => unknown> = [
			() => {
				throw new Error("D1 hiccup");
			},
			() => "not settings",
		];
		for (const failure of failures) {
			site.plugins["mm-readers"] = { ...site.plugins["mm-readers"], settings: failure };
			const refused = await send("new@example.test");
			expect(refused.status).toBe(503);
			expect(await code(refused)).toBe("SIGN_IN_UNAVAILABLE");
			expect(refused.headers.get("retry-after")).toBe("60");

			const json = verify(link);
			expect((await json.response).status).toBe(503);
			// A form post goes back to the confirm page with the same link.
			const form = verify(link, true);
			expect((await form.response).headers.get("location")).toBe(
				`/sign-in?error=SIGN_IN_UNAVAILABLE&token=${link}`,
			);
			expect(await peekToken(stores().tokens, link)).not.toBeNull();

			const page = await getSignInState(context({ path: `/sign-in?token=${link}` }));
			expect(page).toMatchObject({ available: false, off: false, token: null });
		}
		// EmDash itself throwing counts the same.
		const runtime = site.runtime;
		const original = runtime.handlePluginApiRoute;
		runtime.handlePluginApiRoute = async () => {
			throw new Error("runtime down");
		};
		expect(await code(await send("new@example.test"))).toBe("SIGN_IN_UNAVAILABLE");
		runtime.handlePluginApiRoute = original;
		await settle();
		expect(site.emails).toEqual([]);
		expect(await adapter().getUserByEmail("new@example.test")).toBeNull();
	});
});

describe("S-5: links sign nobody in to a staff account", () => {
	it("refuses a reader promoted after the link was sent", async () => {
		await setup();
		const reader = await site.createUser("promoted@example.test");
		const json = await site.signInLink(reader.email, reader.id);
		const form = await site.signInLink(reader.email, reader.id);
		await adapter().updateUser(reader.id, { role: 40 });

		const page = await getSignInState(context({ path: `/sign-in?token=${json}` }));
		expect(page).toMatchObject({ token: null, errorCode: "STAFF_SIGN_IN" });

		const a = verify(json);
		const refused = await a.response;
		expect(refused.status).toBe(403);
		expect(await code(refused)).toBe("STAFF_SIGN_IN");
		expect(a.ctx.session).toMatchObject({ user: null, regenerated: false });
		const b = verify(form, true);
		expect((await b.response).headers.get("location")).toBe("/sign-in?error=STAFF_SIGN_IN");
		expect(b.ctx.session.user).toBeNull();
	});

	it("refuses a new-account link once a staff account holds the address", async () => {
		await setup();
		const link = await site.signInLink("editor@example.test");
		await site.createUser("editor@example.test", { role: 40 });
		const { ctx, response } = verify(link);
		const r = await response;
		expect(r.status).toBe(403);
		expect(await code(r)).toBe("STAFF_SIGN_IN");
		expect(ctx.session.user).toBeNull();
		// A Contributor is staff too; a Subscriber isn't.
		const contributor = await site.createUser("contrib@example.test", { role: 20 });
		const c = verify(await site.signInLink(contributor.email, contributor.id));
		expect((await c.response).status).toBe(403);
		const subscriber = await site.createUser("sub@example.test", { role: 10 });
		const s = verify(await site.signInLink(subscriber.email, subscriber.id));
		expect((await s.response).status).toBe(200);
	});
});

describe("S-6: the confirm page names the account", () => {
	it("shows the address the link was sent to, and a reader it would replace", async () => {
		await setup();
		const fresh = await site.signInLink("new@example.test");
		const ctx = context({ path: `/sign-in?token=${fresh}` });
		expect(await getSignInState(ctx)).toMatchObject({
			token: fresh,
			linkEmail: "new@example.test",
			newAccount: true,
			switchFrom: null,
		});
		// The token never leaves in a Referer header, and the confirm button's
		// post still carries the site's Origin (no-referrer would make it "null").
		expect(ctx.response.headers.get("referrer-policy")).toBe("strict-origin");

		const attacker = await site.createUser("Attacker@Example.test");
		const link = await site.signInLink("attacker@example.test", attacker.id);
		const victim = { id: "u-victim", email: "victim@example.test", role: 10 };
		expect(
			await getSignInState(context({ path: `/sign-in?token=${link}`, user: victim })),
		).toMatchObject({
			token: link,
			linkEmail: "attacker@example.test",
			newAccount: false,
			switchFrom: "victim@example.test",
		});
		// The same reader again: nothing is replaced.
		const self = { id: attacker.id, email: attacker.email, role: 10 };
		expect(
			(await getSignInState(context({ path: `/sign-in?token=${link}`, user: self }))).switchFrom,
		).toBeNull();
	});

	it("shows why a link won't work instead of a confirm button", async () => {
		await setup();
		const now = Date.now();
		const expired = await site.signInLink("late@example.test", null, now - 16 * 60_000);
		expect(await getSignInState(context({ path: `/sign-in?token=${expired}` }))).toMatchObject({
			token: null,
			linkEmail: null,
			errorCode: "TOKEN_EXPIRED",
		});
		const moved = await site.createUser("moved@example.test");
		const movedLink = await site.signInLink(moved.email, moved.id);
		await adapter().updateUser(moved.id, { email: "elsewhere@example.test" });
		for (const token of [movedLink, "A".repeat(43), "junk"])
			expect(await getSignInState(context({ path: `/sign-in?token=${token}` }))).toMatchObject({
				token: null,
				errorCode: "INVALID_TOKEN",
			});
		const disabled = await site.createUser("off@example.test");
		await adapter().updateUser(disabled.id, { disabled: true });
		const disabledLink = await site.signInLink(disabled.email, disabled.id);
		expect(
			(await getSignInState(context({ path: `/sign-in?token=${disabledLink}` }))).errorCode,
		).toBe("ACCOUNT_DISABLED");
	});
});

describe("S-7: links after deletion, and pruning", () => {
	it("deleting an account deletes its pending links, so none can recreate it", async () => {
		const config = await setup();
		// Sent before the account existed (it would create it), then the link that did.
		const unused = await site.signInLink("leaver@example.test");
		const used = await site.signInLink("leaver@example.test");
		expect((await verify(used).response).status).toBe(200);
		const user = await adapter().getUserByEmail("leaver@example.test");
		if (!user) throw new Error("no account");
		await site.signInLink(user.email, user.id);
		await requestDeletion(site.runtime, config, user, new URL(ORIGIN));
		await requestDeletion(site.runtime, config, user, new URL(ORIGIN));
		// Someone else's links stay.
		const other = await site.signInLink("other@example.test");

		const outcome = await confirmDeletion(site.runtime, config, deletionToken(site, user.email));
		expect(outcome.kind).toBe("deleted");
		const rows = await site.db
			.selectFrom("_plugin_storage")
			.select(["id", "data"])
			.where("plugin_id", "=", "auth:readers")
			.where("collection", "=", "tokens")
			.execute();
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain("leaver@example.test");
		expect(JSON.stringify(rows)).not.toContain(user.id);
		expect(await peekToken(stores().tokens, other)).not.toBeNull();

		const { response } = verify(unused);
		const r = await response;
		expect(r.status).toBe(400);
		expect(await code(r)).toBe("INVALID_TOKEN");
		expect(await adapter().getUserByEmail("leaver@example.test")).toBeNull();
	});

	it("keeps an address only on links that create an account", async () => {
		await setup();
		const salt = await siteSalt(stores().state);
		const user = await site.createUser("reader@example.test");
		await site.signInLink(user.email, user.id);
		await site.signInLink("new@example.test");
		const docs = (
			await site.db
				.selectFrom("_plugin_storage")
				.select("data")
				.where("plugin_id", "=", "auth:readers")
				.where("collection", "=", "tokens")
				.execute()
		).map((row) => JSON.parse(String(row.data)));
		const existing = docs.find((doc) => doc.userId === user.id);
		const fresh = docs.find((doc) => doc.userId === null);
		expect(existing.email).toBeUndefined();
		expect(existing.emailHash).toBe(await addressHash(salt, "reader@example.test"));
		expect(fresh).toMatchObject({
			email: "new@example.test",
			emailHash: await addressHash(salt, "new@example.test"),
		});
	});

	it("prunes expired links and windows after a sign-in, and keeps live ones", async () => {
		await setup();
		const now = Date.now();
		for (let i = 0; i < 3; i++)
			await site.signInLink(`old${i}@example.test`, null, now - 60 * 60_000);
		await stores().limits.put("email:stale:1", { count: 1, expiresAt: now - 1 });
		const live = await site.signInLink("live@example.test");
		const used = await site.signInLink("user@example.test");
		expect(await tokenCount()).toBe(5);
		expect((await verify(used).response).status).toBe(200);
		await settle(async () => (await tokenCount()) === 1);
		expect(await tokenCount()).toBe(1);
		expect(await peekToken(stores().tokens, live)).not.toBeNull();
		expect(await stores().limits.get("email:stale:1")).toBeNull();
	});

	it("prunes past the first hundred", async () => {
		await setup();
		const tokens = new MemoryStore();
		const limits = new MemoryStore();
		for (let i = 0; i < 250; i++) await tokens.put(`t${i}`, { expiresAt: i < 230 ? 1 : 10_000 });
		await limits.put("w", { count: 1, expiresAt: 1 });
		const deleted = await pruneReaderStorage({ tokens, limits } as never, 5_000);
		expect(deleted).toEqual({ tokens: 230, limits: 1 });
		expect(await tokens.count()).toBe(20);
	});

	it("an hourly cron task prunes, scheduled at activation or by the settings route", async () => {
		const options = {};
		await setup(options);
		const { createPlugin } = await import("../src/plugin.js");
		const plugin = createPlugin(options);
		const hooks = plugin.hooks as unknown as Record<
			string,
			{ handler: (event: unknown, ctx: unknown) => Promise<void> }
		>;
		const scheduled: Array<[string, unknown]> = [];
		const cron = {
			list: async () => scheduled.map(([name]) => ({ name })),
			schedule: async (name: string, opts: unknown) => {
				scheduled.push([name, opts]);
			},
		};
		await hooks["plugin:activate"]?.handler({}, { cron });
		expect(scheduled).toEqual([[PRUNE_TASK, { schedule: PRUNE_SCHEDULE }]]);
		expect(PRUNE_SCHEDULE).toMatch(/^\d+ \* \* \* \*$/);

		// Sites that had the plugin before the task: the settings route adds it, once.
		scheduled.length = 0;
		const route = (plugin.routes as unknown as Record<string, { handler: (c: unknown) => unknown }>)
			.settings;
		const routeCtx = { cron, settings: { list: async () => [] }, log: { warn() {} }, input: {} };
		await route?.handler(routeCtx);
		await route?.handler(routeCtx);
		expect(scheduled).toEqual([[PRUNE_TASK, { schedule: PRUNE_SCHEDULE }]]);

		await site.signInLink("old@example.test", null, Date.now() - 60 * 60_000);
		const live = await site.signInLink("live@example.test");
		const logged: unknown[] = [];
		await hooks.cron?.handler(
			{ name: PRUNE_TASK, scheduledAt: new Date().toISOString() },
			{ log: { info: (...args: unknown[]) => logged.push(args) } },
		);
		expect(await tokenCount()).toBe(1);
		expect(await peekToken(stores().tokens, live)).not.toBeNull();
		expect(logged).toHaveLength(1);
		// Other task names are someone else's.
		await site.signInLink("old2@example.test", null, Date.now() - 60 * 60_000);
		await hooks.cron?.handler({ name: "other", scheduledAt: "" }, { log: { info() {} } });
		expect(await tokenCount()).toBe(2);
	});
});

describe("S-8: a site-wide cap, and +tags share the per-address limit", () => {
	it("drops a +tag for the per-address count only", async () => {
		expect(rateLimitAddress("victim+1@example.test")).toBe("victim@example.test");
		expect(rateLimitAddress("victim+a+b@example.test")).toBe("victim@example.test");
		expect(rateLimitAddress("victim@example.test")).toBe("victim@example.test");
		expect(rateLimitAddress("+only@example.test")).toBe("+only@example.test");

		// The review's proof, without a client IP: 200 tagged addresses no longer all pass.
		const store = new MemoryStore();
		let allowed = 0;
		for (let n = 0; n < 200; n++) {
			const result = await checkSendLimits(store as never, {
				salt: "salt",
				email: `victim+${n}@example.test`,
				network: null,
				rules: DEFAULT_RATE_LIMITS,
			});
			if (result.ok) allowed++;
		}
		expect(allowed).toBe(3);
	});

	it("emails the exact +tag address", async () => {
		await setup();
		expect((await send("reader+news@example.test")).status).toBe(200);
		await settle(() => site.emails.length > 0);
		expect(site.emails.map((m) => m.to)).toEqual(["reader+news@example.test"]);
	});

	it("caps the emails the whole site sends in an hour, with no client IP", async () => {
		await setup();
		site.readerSettings.signInEmailsPerHour = 3;
		const statuses: number[] = [];
		for (let n = 0; n < 5; n++) {
			const r = await send(`person${n}@example.test`);
			statuses.push(r.status);
			if (r.status === 200) await settle(() => site.emails.length > n);
		}
		expect(statuses).toEqual([200, 200, 200, 429, 429]);
		expect(site.emails).toHaveLength(3);
		const limited = await send("person9@example.test");
		expect(await code(limited)).toBe("SITE_RATE_LIMITED");
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
		const form = await send("person9@example.test", true);
		expect(form.headers.get("location")).toBe("/sign-in?error=SITE_RATE_LIMITED");
	});

	it("counts only emails sent: refused sign-ups don't use the cap up", async () => {
		await setup();
		Object.assign(site.readerSettings, { signUp: "invite", signInEmailsPerHour: 2 });
		for (let n = 0; n < 5; n++) expect((await send(`stranger${n}@example.test`)).status).toBe(200);
		await settle();
		expect(site.emails).toEqual([]);
		const reader = await site.createUser("reader@example.test");
		expect((await send(reader.email)).status).toBe(200);
		await settle(() => site.emails.length > 0);
		expect(site.emails).toHaveLength(1);
	});

	it("doesn't send past the cap when requests race past the check", async () => {
		const store = new MemoryStore();
		const now = Date.UTC(2026, 0, 1, 12, 30);
		expect((await siteCapReached(store as never, 2, now)).reached).toBe(false);
		const counted = [];
		for (let i = 0; i < 3; i++) counted.push(await countSiteEmail(store as never, 2, now));
		expect(counted).toEqual([true, true, false]);
		expect(await siteCapReached(store as never, 2, now)).toEqual({
			reached: true,
			retryAfter: 30 * 60,
		});
		// The next hour starts fresh.
		expect((await siteCapReached(store as never, 2, now + 30 * 60_000)).reached).toBe(false);
	});
});

describe("tokens with salt", () => {
	it("match an account's current address by hash, case aside", async () => {
		await setup();
		const salt = await siteSalt(stores().state);
		const token = await issueToken(
			stores().tokens,
			{ email: "mixed@example.test", userId: "u1", next: null, salt },
			Date.now(),
		);
		const doc = await peekToken(stores().tokens, token);
		const { linkMatchesAddress } = await import("../src/tokens.js");
		expect(doc && (await linkMatchesAddress(doc, "Mixed@Example.test", salt))).toBe(true);
		expect(doc && (await linkMatchesAddress(doc, "other@example.test", salt))).toBe(false);
		// Older documents carry the address itself.
		expect(await linkMatchesAddress({ email: "old@example.test" }, "OLD@example.test", salt)).toBe(
			true,
		);
	});
});
