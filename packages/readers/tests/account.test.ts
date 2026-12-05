import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildAccountExport,
	confirmDeletion,
	exportFilename,
	handleExport,
	inspectDeletionLink,
	requestDeletion,
} from "../src/account.js";
import { type DeletePageState, getDeletePageState } from "../src/astro.js";
import { configFromEmDash, type ReadersOptions } from "../src/options.js";
import { readerStores, siteSalt } from "../src/server.js";
import { addressHash, consumeToken, hashToken, issueToken } from "../src/tokens.js";
import { addComment, deletionToken, type FakeSite, fakeSite } from "./fake-site.js";

const ORIGIN = "https://site.example";
let site: FakeSite;

async function setup(options: ReadersOptions = {}) {
	site = await fakeSite({ purgeTargets: ["mm-bookmarks", "mm-payments", "mm-notify"], ...options });
	const purged: string[] = [];
	site.plugins["mm-bookmarks"] = {
		"account/export": ({ userId }) => ({ ok: true, data: { bookmarks: [{ userId }] } }),
		"account/purge": () => {
			purged.push("mm-bookmarks");
			return { ok: true, deleted: { bookmarks: 1, progress: 0, follows: 0 } };
		},
	};
	site.plugins["mm-payments"] = {
		"account/export": () => ({ ok: true, data: { memberships: [] } }),
		"account/purge": () => {
			purged.push("mm-payments");
			return { ok: true, cancelled: 0, deleted: { customers: 0, grants: 0, linked_emails: 0 } };
		},
	};
	// emdash-notify up to 0.2: purge answers { deleted: n } and there's no export.
	site.plugins["mm-notify"] = {
		"account/purge": ({ email }) => {
			purged.push("mm-notify");
			return { deleted: email ? 1 : 0 };
		},
	};
	return { config: configFromEmDash(site.runtime.config), purged };
}

afterEach(async () => {
	await site?.dispose();
});

const userExists = async (id: string) =>
	Boolean(await createKyselyAdapter(site.db).getUserById(id));

describe("asking to delete an account", () => {
	it("emails a single-use link to the account's address", async () => {
		const { config } = await setup();
		const user = await site.createUser("Reader@Example.test");
		const result = await requestDeletion(
			site.runtime,
			config,
			user,
			new URL(`${ORIGIN}/account/delete`),
		);
		expect(result).toEqual({ ok: true, email: "reader@example.test" });
		const mail = site.emails.at(-1);
		expect(mail?.subject).toMatch(/^Confirm deleting your account/);
		expect(mail?.text).toContain(`${ORIGIN}/account/delete?token=`);
		const token = deletionToken(site, user.email);

		// Stored as a hash under its own prefix: never the token itself.
		const stored = await site.db
			.selectFrom("_plugin_storage")
			.select(["id", "data"])
			.where("plugin_id", "=", "auth:readers")
			.where("collection", "=", "tokens")
			.execute();
		expect(stored.map((row) => row.id)).toEqual([`delete:${await hashToken(token)}`]);
		expect(JSON.stringify(stored)).not.toContain(token);
		// The account is named by its ID and a keyed hash of its address, never the address.
		const doc = JSON.parse(String(stored[0]?.data));
		expect(doc).toMatchObject({
			purpose: "delete",
			userId: user.id,
			emailHash: await addressHash(
				await siteSalt(readerStores(site.db).state),
				"reader@example.test",
			),
		});
		expect(doc.email).toBeUndefined();
		expect(JSON.stringify(stored).toLowerCase()).not.toContain("reader@example.test");
	});

	it("keeps the two kinds of link apart: neither signs in nor deletes as the other", async () => {
		const { config } = await setup();
		const user = await site.createUser("reader@example.test");
		await requestDeletion(site.runtime, config, user, new URL(ORIGIN));
		const deleteToken = deletionToken(site, user.email);
		const tokens = readerStores(site.db).tokens;
		expect(await consumeToken(tokens, deleteToken)).toEqual({ ok: false, reason: "invalid" });

		const signInToken = await issueToken(tokens, {
			email: "reader@example.test",
			userId: user.id,
			next: null,
			salt: await siteSalt(readerStores(site.db).state),
		});
		expect(await confirmDeletion(site.runtime, config, signInToken)).toEqual({
			kind: "refused",
			code: "DELETE_LINK_INVALID",
		});
		expect(await userExists(user.id)).toBe(true);
		// The deletion link still works after both attempts.
		expect((await confirmDeletion(site.runtime, config, deleteToken)).kind).toBe("deleted");
	});

	it("refuses staff, sites without email, and too many requests", async () => {
		const { config } = await setup();
		const staff = await site.createUser("editor@example.test", { role: 40 });
		const contributor = await site.createUser("contributor@example.test", { role: 20 });
		const url = new URL(ORIGIN);
		expect(await requestDeletion(site.runtime, config, staff, url)).toEqual({
			ok: false,
			code: "STAFF_ACCOUNT",
		});
		expect(await requestDeletion(site.runtime, config, contributor, url)).toEqual({
			ok: false,
			code: "STAFF_ACCOUNT",
		});
		expect(site.emails).toEqual([]);

		const reader = await site.createUser("reader@example.test");
		site.setEmailAvailable(false);
		expect(await requestDeletion(site.runtime, config, reader, url)).toEqual({
			ok: false,
			code: "DELETE_EMAIL_UNAVAILABLE",
		});
		site.setEmailAvailable(true);
		site.setEmailFails(true);
		expect(await requestDeletion(site.runtime, config, reader, url)).toEqual({
			ok: false,
			code: "DELETE_EMAIL_FAILED",
		});
		// The unsent link's token was removed again.
		expect(await readerStores(site.db).tokens.count()).toBe(0);
		site.setEmailFails(false);
		// That failed send counted: 3 per 15 minutes per account by default.
		expect((await requestDeletion(site.runtime, config, reader, url)).ok).toBe(true);
		expect((await requestDeletion(site.runtime, config, reader, url)).ok).toBe(true);
		const limited = await requestDeletion(site.runtime, config, reader, url);
		expect(limited).toMatchObject({ ok: false, code: "DELETE_RATE_LIMITED" });
		expect((limited as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
	});
});

describe("confirming a deletion", () => {
	it("purges every target in order with the proven address, then deletes the user", async () => {
		const { config, purged } = await setup();
		const user = await site.createUser("reader@example.test", { emailVerified: false });
		await addComment(site.db, { id: "c1", userId: user.id, email: user.email, body: "Hello" });
		await requestDeletion(site.runtime, config, user, new URL(ORIGIN));
		const token = deletionToken(site, user.email);

		// The confirm page's check doesn't use the link up.
		expect(await inspectDeletionLink(site.runtime, token)).toEqual({
			ok: true,
			email: "reader@example.test",
			userId: user.id,
			commentCount: 1,
		});
		expect(await inspectDeletionLink(site.runtime, token)).toMatchObject({ ok: true });

		const outcome = await confirmDeletion(site.runtime, config, token);
		expect(outcome.kind).toBe("deleted");
		expect(purged).toEqual(["mm-bookmarks", "mm-payments", "mm-notify"]);
		// Following the emailed link proved the address, so every target gets it.
		expect(site.calls.map((c) => c.input)).toEqual([
			{ userId: user.id, email: "reader@example.test" },
			{ userId: user.id, email: "reader@example.test" },
			{ userId: user.id, email: "reader@example.test" },
		]);
		expect(await userExists(user.id)).toBe(false);
		// Comments stay, unlinked from the deleted account (EmDash's ON DELETE SET NULL).
		const comment = await site.db
			.selectFrom("_emdash_comments")
			.select(["author_user_id", "body"])
			.where("id", "=", "c1")
			.executeTakeFirst();
		expect(comment).toEqual({ author_user_id: null, body: "Hello" });

		// The link is used up.
		expect(await confirmDeletion(site.runtime, config, token)).toEqual({
			kind: "refused",
			code: "DELETE_LINK_INVALID",
		});
	});

	it("keeps the account when a target fails, and a fresh link finishes the job", async () => {
		const { config, purged } = await setup();
		let stripeDown = true;
		site.plugins["mm-payments"] = {
			"account/purge": () => {
				purged.push("mm-payments");
				return stripeDown
					? { ok: false, error: "stripe-error", cancelled: 0 }
					: { ok: true, cancelled: 1, deleted: { grants: 1 } };
			},
		};
		const user = await site.createUser("reader@example.test");
		await requestDeletion(site.runtime, config, user, new URL(ORIGIN));
		const failed = await confirmDeletion(site.runtime, config, deletionToken(site, user.email));
		expect(failed.kind).toBe("failed");
		if (failed.kind !== "failed") return;
		expect(failed.purge.failed).toMatchObject({ pluginId: "mm-payments", error: "stripe-error" });
		expect(failed.purge.skipped).toEqual(["mm-notify"]);
		expect(purged).toEqual(["mm-bookmarks", "mm-payments"]);
		expect(await userExists(user.id)).toBe(true);

		// Retrying (idempotent) with the fresh token runs every target again.
		stripeDown = false;
		const retried = await confirmDeletion(site.runtime, config, failed.retryToken);
		expect(retried.kind).toBe("deleted");
		expect(purged).toEqual([
			"mm-bookmarks",
			"mm-payments",
			"mm-bookmarks",
			"mm-payments",
			"mm-notify",
		]);
		expect(await userExists(user.id)).toBe(false);
	});

	it("refuses staff, changed addresses and expired links, and reports an account already gone", async () => {
		const { config } = await setup();
		const tokens = readerStores(site.db).tokens;
		const salt = await siteSalt(readerStores(site.db).state);
		const adapter = createKyselyAdapter(site.db);

		const promoted = await site.createUser("promoted@example.test");
		await requestDeletion(site.runtime, config, promoted, new URL(ORIGIN));
		const promotedToken = deletionToken(site, promoted.email);
		await adapter.updateUser(promoted.id, { role: 20 });
		expect(await inspectDeletionLink(site.runtime, promotedToken)).toEqual({
			ok: false,
			code: "STAFF_ACCOUNT",
		});
		expect(await confirmDeletion(site.runtime, config, promotedToken)).toEqual({
			kind: "refused",
			code: "STAFF_ACCOUNT",
		});
		expect(await userExists(promoted.id)).toBe(true);

		const moved = await site.createUser("moved@example.test");
		await requestDeletion(site.runtime, config, moved, new URL(ORIGIN));
		const movedToken = deletionToken(site, moved.email);
		await adapter.updateUser(moved.id, { email: "elsewhere@example.test" });
		expect(await confirmDeletion(site.runtime, config, movedToken)).toEqual({
			kind: "refused",
			code: "DELETE_LINK_INVALID",
		});

		const late = await site.createUser("late@example.test");
		const now = Date.now();
		const old = await issueToken(
			tokens,
			{ email: late.email, userId: late.id, next: null, salt },
			now - 16 * 60 * 1000,
			"delete",
		);
		expect(await inspectDeletionLink(site.runtime, old)).toEqual({
			ok: false,
			code: "DELETE_LINK_INVALID",
		});
		expect(await confirmDeletion(site.runtime, config, old, now)).toEqual({
			kind: "refused",
			code: "DELETE_LINK_EXPIRED",
		});

		const twice = await site.createUser("twice@example.test");
		const first = await issueToken(
			tokens,
			{ email: twice.email, userId: twice.id, next: null, salt },
			now,
			"delete",
		);
		const second = await issueToken(
			tokens,
			{ email: twice.email, userId: twice.id, next: null, salt },
			now,
			"delete",
		);
		expect((await confirmDeletion(site.runtime, config, first)).kind).toBe("deleted");
		// The account's other links went with it.
		expect(await confirmDeletion(site.runtime, config, second)).toEqual({
			kind: "refused",
			code: "DELETE_LINK_INVALID",
		});
		// A link that outlived the account (another confirmation got there first).
		const raced = await issueToken(
			tokens,
			{ email: twice.email, userId: twice.id, next: null, salt },
			now,
			"delete",
		);
		expect(await confirmDeletion(site.runtime, config, raced)).toEqual({
			kind: "already-deleted",
			userId: twice.id,
		});
		expect(site.calls.filter((c) => c.input.userId === promoted.id)).toEqual([]);
	});
});

describe("exporting an account", () => {
	it("holds the account, its comments and each target's data, but no secrets", async () => {
		const { config } = await setup();
		const user = await site.createUser("reader@example.test", { name: "A Reader" });
		await addComment(site.db, { id: "c1", userId: user.id, email: user.email, body: "Hello" });
		const data = await buildAccountExport(site.runtime, config, user.id, {
			name: "Demo",
			url: ORIGIN,
		});
		expect(data).toMatchObject({
			format: "emdash-readers/account-export",
			version: 1,
			site: { name: "Demo", url: ORIGIN },
			account: {
				id: user.id,
				email: "reader@example.test",
				name: "A Reader",
				role: 10,
				emailVerified: true,
			},
			comments: {
				status: "ok",
				truncated: false,
				items: [{ id: "c1", body: "Hello", collection: "posts" }],
			},
			plugins: {
				"mm-bookmarks": { status: "ok", data: { bookmarks: [{ userId: user.id }] } },
				"mm-payments": { status: "ok", data: { memberships: [] } },
				"mm-notify": { status: "unavailable", reason: "no-export-route" },
			},
		});
		// Comment IP hashes and user agents stay out.
		expect(JSON.stringify(data)).not.toMatch(/secret-ip-hash|Test Agent/);
		expect(site.calls.map((c) => [c.pluginId, c.route, c.input])).toEqual([
			["mm-bookmarks", "account/export", { userId: user.id, email: "reader@example.test" }],
			["mm-payments", "account/export", { userId: user.id, email: "reader@example.test" }],
			["mm-notify", "account/export", { userId: user.id, email: "reader@example.test" }],
		]);
	});

	it("gives targets the address only when the reader has proven it", async () => {
		const { config } = await setup();
		const user = await site.createUser("unproven@example.test", { emailVerified: false });
		await buildAccountExport(site.runtime, config, user.id, { name: "Demo", url: ORIGIN });
		expect(site.calls.map((c) => c.input.email)).toEqual([null, null, null]);
	});

	it("names the file after the site and the date", () => {
		expect(exportFilename("https://www.example.org", new Date("2026-12-05T10:00:00Z"))).toBe(
			"account-data-www.example.org-2026-12-05.json",
		);
		expect(exportFilename("not a url", new Date("2026-12-05T10:00:00Z"))).toBe(
			"account-data-site-2026-12-05.json",
		);
	});
});

/** An `Astro`-like context for the export route and the deletion page. */
function context(input: {
	method?: string;
	path: string;
	user?: { id: string; email: string; role: number } | null;
	form?: Record<string, string>;
	origin?: string | null;
}) {
	const url = new URL(input.path, ORIGIN);
	const headers: Record<string, string> = {};
	if (input.form) headers["content-type"] = "application/x-www-form-urlencoded";
	if (input.origin !== null) headers.origin = input.origin ?? ORIGIN;
	const request = new Request(url, {
		method: input.method ?? "GET",
		headers,
		body: input.form ? new URLSearchParams(input.form) : null,
	});
	let destroyed = false;
	return {
		url,
		request,
		locals: { emdash: site.runtime, user: input.user ?? null },
		session: {
			destroy() {
				destroyed = true;
			},
		},
		response: { headers: new Headers(), status: 200 },
		get destroyed() {
			return destroyed;
		},
	};
}

describe("the export route", () => {
	it("downloads the reader's data, privately", async () => {
		await setup();
		const user = await site.createUser("reader@example.test");
		const response = await handleExport(
			context({ method: "POST", path: "/account/export", user, form: {} }) as never,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(response.headers.get("content-disposition")).toMatch(
			/^attachment; filename="account-data-site\.example-\d{4}-\d{2}-\d{2}\.json"$/,
		);
		const body = (await response.json()) as { account: { email: string } };
		expect(body.account.email).toBe("reader@example.test");
	});

	it("needs a signed-in reader, this site's origin, and limits exports per account", async () => {
		await setup({ rateLimits: { exportsPerAccount: { max: 2, windowSeconds: 3600 } } });
		const user = await site.createUser("reader@example.test");
		const anonymous = await handleExport(
			context({ method: "POST", path: "/account/export", form: {} }) as never,
		);
		expect(anonymous.status).toBe(303);
		expect(anonymous.headers.get("location")).toBe("/sign-in?next=%2Faccount");
		const foreign = await handleExport(
			context({
				method: "POST",
				path: "/account/export",
				user,
				form: {},
				origin: "https://evil.example",
			}) as never,
		);
		expect(foreign.status).toBe(403);
		const statuses: number[] = [];
		for (let i = 0; i < 3; i++)
			statuses.push(
				(
					await handleExport(
						context({ method: "POST", path: "/account/export", user, form: {} }) as never,
					)
				).status,
			);
		expect(statuses).toEqual([200, 200, 303]);
		const limited = await handleExport(
			context({ method: "POST", path: "/account/export", user, form: {} }) as never,
		);
		expect(limited.headers.get("location")).toBe("/account?error=EXPORT_RATE_LIMITED");
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
	});
});

describe("the deletion page", () => {
	const view = (state: DeletePageState) => state.view;

	it("sends anonymous visitors to sign in, and tells staff to ask an administrator", async () => {
		await setup();
		const anonymous = await getDeletePageState(context({ path: "/account/delete" }));
		expect(anonymous).toMatchObject({
			view: "redirect",
			location: "/sign-in?next=%2Faccount%2Fdelete",
		});
		const editor = await site.createUser("editor@example.test", { role: 40 });
		const staff = await getDeletePageState(context({ path: "/account/delete", user: editor }));
		expect(staff).toMatchObject({ view: "staff", status: 403 });
		const staffPost = await getDeletePageState(
			context({
				method: "POST",
				path: "/account/delete",
				user: editor,
				form: { intent: "request" },
			}),
		);
		expect(view(staffPost)).toBe("staff");
		expect(site.emails).toEqual([]);
	});

	it("explains, emails the link, confirms from it and signs the reader out", async () => {
		await setup();
		const user = await site.createUser("reader@example.test");
		await addComment(site.db, { id: "c1", userId: user.id, email: user.email, body: "Hi" });
		await addComment(site.db, { id: "c2", userId: user.id, email: user.email, body: "Again" });
		const page = await getDeletePageState(context({ path: "/account/delete", user }));
		expect(page).toMatchObject({
			view: "request",
			email: "reader@example.test",
			notes: { commentCount: 2, payments: true },
		});

		const sent = await getDeletePageState(
			context({ method: "POST", path: "/account/delete", user, form: { intent: "request" } }),
		);
		expect(sent).toMatchObject({ view: "sent", email: "reader@example.test" });
		const token = deletionToken(site, user.email);

		// The emailed link works in any browser: here, one that isn't signed in.
		const confirm = await getDeletePageState(context({ path: `/account/delete?token=${token}` }));
		expect(confirm).toMatchObject({
			view: "confirm",
			token,
			notes: { commentCount: 2, payments: true },
		});

		const foreign = await getDeletePageState(
			context({
				method: "POST",
				path: "/account/delete",
				form: { intent: "confirm", token },
				origin: "https://evil.example",
			}),
		);
		expect(foreign).toMatchObject({ view: "invalid", errorCode: "FOREIGN_ORIGIN", status: 403 });
		expect(await userExists(user.id)).toBe(true);

		const ctx = context({
			method: "POST",
			path: "/account/delete",
			user,
			form: { intent: "confirm", token },
		});
		const done = await getDeletePageState(ctx);
		expect(done).toMatchObject({ view: "redirect", location: "/account/deleted" });
		expect(ctx.destroyed).toBe(true);
		expect(await userExists(user.id)).toBe(false);

		const again = await getDeletePageState(
			context({ method: "POST", path: "/account/delete", form: { intent: "confirm", token } }),
		);
		expect(again).toMatchObject({ view: "invalid", errorCode: "DELETE_LINK_INVALID", status: 400 });
		const bad = await getDeletePageState(context({ path: "/account/delete?token=nope" }));
		expect(bad).toMatchObject({ view: "invalid", errorCode: "DELETE_LINK_INVALID" });
	});

	it("leaves another account's session alone, and shows a failure with a retry button", async () => {
		await setup();
		site.plugins["mm-payments"] = { "account/purge": () => ({ ok: false, error: "stripe-error" }) };
		const user = await site.createUser("reader@example.test");
		const other = await site.createUser("other@example.test");
		await requestDeletion(
			site.runtime,
			configFromEmDash(site.runtime.config),
			user,
			new URL(ORIGIN),
		);
		const token = deletionToken(site, user.email);
		const ctx = context({
			method: "POST",
			path: "/account/delete",
			user: other,
			form: { intent: "confirm", token },
		});
		const failed = await getDeletePageState(ctx);
		expect(failed).toMatchObject({
			view: "failed",
			failed: { pluginId: "mm-payments", code: "stripe-error" },
			done: ["mm-bookmarks"],
			skipped: ["mm-notify"],
		});
		expect(ctx.destroyed).toBe(false);
		expect(await userExists(user.id)).toBe(true);
		// The retry button carries a fresh, working link.
		const retryToken = (failed as { token: string }).token;
		expect(retryToken).not.toBe(token);
		expect(await inspectDeletionLink(site.runtime, retryToken)).toMatchObject({ ok: true });
	});
});
