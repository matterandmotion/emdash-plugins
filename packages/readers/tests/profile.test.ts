/**
 * Display names end to end on a real EmDash database: the confirm page asks
 * new accounts for one, the verify route stores it, and the account page's
 * form changes it (same origin only, rate limited, staff left alone).
 */
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import { afterEach, describe, expect, it } from "vitest";
import { buildAccountExport } from "../src/account.js";
import { accountError, getDisplayNameState, getSignInState } from "../src/astro.js";
import { handleVerify } from "../src/handlers.js";
import { configFromEmDash, type ReadersOptions } from "../src/options.js";
import { changeDisplayName, handleDisplayName } from "../src/profile.js";
import { readerStores } from "../src/server.js";
import { issueToken, peekToken } from "../src/tokens.js";
import { type FakeSite, fakeSite } from "./fake-site.js";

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
const nameOf = async (id: string) => (await adapter().getUserById(id))?.name ?? null;

/** A sign-in link's token, as the send route stores it after the lookup. */
async function signInLink(email: string, userId: string | null = null) {
	return issueToken(readerStores(site.db).tokens, { email, userId, next: null });
}

/** An `Astro`/`APIContext`-like context with a recording session. */
function context(input: {
	method?: string;
	path: string;
	user?: { id: string; email: string; role: number; name?: string | null } | null;
	form?: Record<string, string>;
	json?: Record<string, unknown>;
	origin?: string | null;
	secFetchSite?: string;
}) {
	const url = new URL(input.path, ORIGIN);
	const headers: Record<string, string> = {};
	if (input.form) headers["content-type"] = "application/x-www-form-urlencoded";
	if (input.json) headers["content-type"] = "application/json";
	if (input.origin !== null) headers.origin = input.origin ?? ORIGIN;
	if (input.secFetchSite) headers["sec-fetch-site"] = input.secFetchSite;
	const request = new Request(url, {
		method: input.method ?? (input.form || input.json ? "POST" : "GET"),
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

describe("naming a new account on the confirm page", () => {
	it("asks for a name only when the link creates the account", async () => {
		await setup();
		const fresh = await signInLink("new@example.test");
		const state = await getSignInState(context({ path: `/sign-in?token=${fresh}` }));
		expect(state).toMatchObject({ token: fresh, newAccount: true, nameMaxLength: 50 });
		// Looking doesn't use the link up.
		expect(await peekToken(readerStores(site.db).tokens, fresh)).not.toBeNull();

		const existing = await site.createUser("old@example.test");
		const back = await signInLink(existing.email, existing.id);
		expect((await getSignInState(context({ path: `/sign-in?token=${back}` }))).newAccount).toBe(
			false,
		);

		// Sent before the account existed, but another link has created it since.
		const late = await signInLink("late@example.test");
		await site.createUser("late@example.test");
		expect((await getSignInState(context({ path: `/sign-in?token=${late}` }))).newAccount).toBe(
			false,
		);

		// Unknown or malformed links: no name field (the button still reports the error).
		for (const token of ["A".repeat(43), "junk"]) {
			expect((await getSignInState(context({ path: `/sign-in?token=${token}` }))).newAccount).toBe(
				false,
			);
		}
		expect((await getSignInState(context({ path: "/sign-in" }))).newAccount).toBe(false);
	});

	it("creates the account with the tidied name, or none when left empty", async () => {
		await setup();
		const token = await signInLink("ada@example.test");
		const ctx = context({
			path: "/_emdash/api/auth/readers/verify",
			form: { token, name: "  Ada   L. " },
		});
		const response = await handleVerify(ctx as never);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/account");
		const user = await adapter().getUserByEmail("ada@example.test");
		expect(user).toMatchObject({ name: "Ada L.", role: 10, emailVerified: true });
		expect(ctx.session).toMatchObject({ regenerated: true, user: { id: user?.id } });

		const blank = await signInLink("quiet@example.test");
		await handleVerify(context({ path: "/v", form: { token: blank, name: "   " } }) as never);
		expect((await adapter().getUserByEmail("quiet@example.test"))?.name).toBeNull();
		const none = await signInLink("none@example.test");
		await handleVerify(context({ path: "/v", form: { token: none } }) as never);
		expect((await adapter().getUserByEmail("none@example.test"))?.name).toBeNull();
	});

	it("sends an unusable name back to the confirm page with the link still working", async () => {
		await setup();
		const token = await signInLink("ada@example.test");
		const refused = await handleVerify(
			context({ path: "/v", form: { token, name: "ada@example.test" } }) as never,
		);
		expect(refused.status).toBe(303);
		expect(refused.headers.get("location")).toBe(
			`/sign-in?error=NAME_LOOKS_LIKE_EMAIL&token=${token}`,
		);
		expect(refused.headers.get("cache-control")).toBe("private, no-store");
		expect(await adapter().getUserByEmail("ada@example.test")).toBeNull();
		expect(await peekToken(readerStores(site.db).tokens, token)).not.toBeNull();

		// The confirm page shows the message and the field again.
		const page = await getSignInState(
			context({ path: `/sign-in?error=NAME_LOOKS_LIKE_EMAIL&token=${token}` }),
		);
		expect(page).toMatchObject({ newAccount: true, errorCode: "NAME_LOOKS_LIKE_EMAIL" });
		expect(page.error).toMatch(/looks like an email address/);

		// JSON callers get a 400 with the code.
		const json = await handleVerify(
			context({ path: "/v", json: { token, name: "x".repeat(51) } }) as never,
		);
		expect(json.status).toBe(400);
		expect(await json.json()).toMatchObject({ error: { code: "NAME_TOO_LONG" } });

		const ok = await handleVerify(context({ path: "/v", json: { token, name: "Ada" } }) as never);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			data: { created: true, user: { email: "ada@example.test", name: "Ada", role: 10 } },
		});
	});

	it("leaves an existing account's name alone", async () => {
		await setup();
		const user = await site.createUser("old@example.test", { name: "Old Name" });
		const token = await signInLink(user.email, user.id);
		const response = await handleVerify(
			context({ path: "/v", form: { token, name: "New Name" } }) as never,
		);
		expect(response.status).toBe(303);
		expect(await nameOf(user.id)).toBe("Old Name");
	});
});

describe("changing the name on the account page", () => {
	const post = (
		user: { id: string; email: string; role: number } | null,
		form: Record<string, string>,
		extra: { origin?: string | null; secFetchSite?: string } = {},
	) => handleDisplayName(context({ path: "/account/name", user, form, ...extra }) as never);

	it("sets, keeps, changes and removes the name", async () => {
		await setup();
		const user = await site.createUser("reader@example.test");
		const saved = await post(user, { name: " Reader  One " });
		expect(saved.status).toBe(303);
		expect(saved.headers.get("location")).toBe("/account?name=saved#display-name");
		expect(saved.headers.get("cache-control")).toBe("private, no-store");
		expect(await nameOf(user.id)).toBe("Reader One");

		const changed = await post(user, { name: "Reader Two" });
		expect(changed.headers.get("location")).toBe("/account?name=saved#display-name");
		expect(await nameOf(user.id)).toBe("Reader Two");

		const removed = await post(user, { name: "" });
		expect(removed.headers.get("location")).toBe("/account?name=removed#display-name");
		expect(await nameOf(user.id)).toBeNull();

		// The export carries the account's current name.
		await post(user, { name: "Reader Three" });
		const data = await buildAccountExport(
			site.runtime,
			configFromEmDash(site.runtime.config),
			user.id,
			{ name: "Site", url: ORIGIN },
		);
		expect(data?.account.name).toBe("Reader Three");
	});

	it("refuses unusable names and says why, keeping the old one", async () => {
		await setup();
		const user = await site.createUser("reader@example.test", { name: "Kept" });
		for (const [name, code] of [
			["me@example.test", "NAME_LOOKS_LIKE_EMAIL"],
			["x".repeat(51), "NAME_TOO_LONG"],
			["Line\nbreak", "NAME_INVALID_CHARACTERS"],
		] as const) {
			const response = await post(user, { name });
			expect(response.headers.get("location")).toBe(`/account?error=${code}#display-name`);
		}
		// A post without the field is a broken request, not "remove".
		expect((await post(user, {})).headers.get("location")).toBe(
			"/account?error=NAME_INVALID_CHARACTERS#display-name",
		);
		expect(await nameOf(user.id)).toBe("Kept");
	});

	it("goes back to the comment page once a name is saved", async () => {
		await setup();
		const user = await site.createUser("reader@example.test");
		const next = "/posts/hello#comments";
		const refused = await post(user, { name: "a@b.example", next });
		expect(refused.headers.get("location")).toBe(
			`/account?error=NAME_LOOKS_LIKE_EMAIL&next=${encodeURIComponent(next)}#display-name`,
		);
		expect((await post(user, { name: "Ada", next })).headers.get("location")).toBe(next);
		// Never to another site.
		const offsite = await post(user, { name: "Ada B", next: "//evil.example/" });
		expect(offsite.headers.get("location")).toBe("/account?name=saved#display-name");
	});

	it("only takes posts from this site, from a signed-in reader", async () => {
		await setup();
		const user = await site.createUser("reader@example.test");
		const foreign = await post(user, { name: "Evil" }, { origin: "https://evil.example" });
		expect(foreign.status).toBe(403);
		expect(foreign.headers.get("cache-control")).toBe("private, no-store");
		const noOrigin = await post(user, { name: "Evil" }, { origin: null });
		expect(noOrigin.status).toBe(403);
		const crossSite = await post(
			user,
			{ name: "Evil" },
			{ origin: null, secFetchSite: "cross-site" },
		);
		expect(crossSite.status).toBe(403);
		expect(await nameOf(user.id)).toBeNull();
		// A browser that sends only Sec-Fetch-Site: same-origin is fine.
		const sameSite = await post(
			user,
			{ name: "Fine" },
			{ origin: null, secFetchSite: "same-origin" },
		);
		expect(sameSite.status).toBe(303);
		expect(await nameOf(user.id)).toBe("Fine");

		const anonymous = await post(null, { name: "Nobody" });
		expect(anonymous.headers.get("location")).toBe("/sign-in?next=%2Faccount");
	});

	it("leaves staff accounts to the admin", async () => {
		await setup();
		const editor = await site.createUser("editor@example.test", { role: 40, name: "Ed" });
		const response = await post(editor, { name: "Not Ed" });
		expect(response.headers.get("location")).toBe("/account?error=NAME_STAFF#display-name");
		expect(await nameOf(editor.id)).toBe("Ed");
		// Promoted since the page loaded: the stored role counts.
		const promoted = await site.createUser("promoted@example.test", { role: 20 });
		expect(
			await changeDisplayName(
				site.runtime,
				configFromEmDash(site.runtime.config),
				{ id: promoted.id, role: 10 },
				"Sneaky",
			),
		).toEqual({ ok: false, code: "NAME_STAFF" });
		expect(await nameOf(promoted.id)).toBeNull();
	});

	it("limits changes per account, without counting unchanged saves", async () => {
		const config = await setup({
			rateLimits: { nameChangesPerAccount: { max: 2, windowSeconds: 3600 } },
		});
		const user = await site.createUser("reader@example.test");
		const other = await site.createUser("other@example.test");
		const change = (name: string, who = user) => changeDisplayName(site.runtime, config, who, name);
		expect(await change("One")).toEqual({ ok: true, name: "One", changed: true });
		expect(await change("One")).toEqual({ ok: true, name: "One", changed: false });
		expect(await change("Two")).toEqual({ ok: true, name: "Two", changed: true });
		const limited = await change("Three");
		expect(limited).toMatchObject({ ok: false, code: "NAME_RATE_LIMITED" });
		expect((limited as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
		expect(await nameOf(user.id)).toBe("Two");
		// Another account has its own allowance.
		expect((await change("Other", other)).ok).toBe(true);

		// Through the route: the limit's message and a Retry-After header.
		const response = await post(user, { name: "Four" });
		expect(response.headers.get("location")).toBe("/account?error=NAME_RATE_LIMITED#display-name");
		expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
	});
});

describe("the account page's display-name section", () => {
	const at = (path: string) => ({ url: new URL(path, ORIGIN) });

	it("shows the name, the outcome of the last save and where to go next", () => {
		const reader = { name: "Ada", role: 10 };
		expect(getDisplayNameState(at("/account"), reader)).toEqual({
			name: "Ada",
			staff: false,
			notice: null,
			errorCode: null,
			error: null,
			next: null,
			maxLength: 50,
			action: "/account/name",
			anchor: "display-name",
		});
		expect(getDisplayNameState(at("/account?name=saved"), reader).notice).toBe("saved");
		expect(getDisplayNameState(at("/account?name=removed"), reader).notice).toBe("removed");
		expect(getDisplayNameState(at("/account?name=other"), reader).notice).toBeNull();
		const error = getDisplayNameState(at("/account?error=NAME_TOO_LONG&next=%2Fposts%2Fx"), reader);
		expect(error).toMatchObject({ errorCode: "NAME_TOO_LONG", next: "/posts/x" });
		expect(getDisplayNameState(at("/account?next=%2F%2Fevil.example"), reader).next).toBeNull();
		expect(getDisplayNameState(at("/account"), { name: null, role: 30 }).staff).toBe(true);
	});

	it("keeps each section's errors to itself", () => {
		const name = at("/account?error=NAME_TOO_LONG");
		const exported = at("/account?error=EXPORT_RATE_LIMITED");
		expect(accountError(name, "name")?.code).toBe("NAME_TOO_LONG");
		expect(accountError(name, "data")).toBeNull();
		expect(accountError(exported, "data")?.code).toBe("EXPORT_RATE_LIMITED");
		expect(accountError(exported, "name")).toBeNull();
		// Without a section, any known code (as before).
		expect(accountError(name)?.code).toBe("NAME_TOO_LONG");
		expect(getDisplayNameState(exported, { name: null, role: 10 }).error).toBeNull();
	});
});
