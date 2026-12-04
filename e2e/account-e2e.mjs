#!/usr/bin/env node
// End-to-end checks for account export and deletion (emdash-readers with the
// demo site's purge targets: emdash-bookmarks, emdash-payments, emdash-notify)
// against the demo site's dev server.
//
//   node e2e/account-e2e.mjs --start            # starts `astro dev` on port 5040, fresh database
//   node e2e/account-e2e.mjs --base http://127.0.0.1:5040   # a dev server you started
//
// A reader signs up, bookmarks an episode, comments on a post, subscribes to
// email updates and mints a bearer token; exports their data; asks to delete
// the account, confirms from the emailed link, and the script checks that the
// user, their bookmarks and subscription are gone, every session and token is
// signed out, their comment stays unlinked, and other readers' data is intact.
//
// Exit code: 0 when every check passes, 1 otherwise.
import {
	checker,
	clearDevEmails,
	DEMO_SITE,
	devAdminToken,
	devEmails,
	Jar,
	parseCli,
	request,
	saveSettings,
	sleep,
	startDevServer,
} from "./lib.mjs";

const cli = parseCli({ port: "5040" });
const server = cli.start
	? await startDevServer({ port: cli.port, dataDir: `${DEMO_SITE}.e2e/account` })
	: null;
const base = server?.base ?? cli.base;
const { check, summary } = checker();
const SEND = "/_emdash/api/auth/readers/send";
const VERIFY = "/_emdash/api/auth/readers/verify";
const PLUGINS = "/_emdash/api/plugins";
const stamp = Date.now().toString(36);
const addr = (name) => `${name}-${stamp}@example.test`;
let ipCounter = 1;
const freshIp = () => `198.51.100.${ipCounter++ % 250}`;
const noStore = (r) =>
	/private/.test(r.headers.get("cache-control") ?? "") &&
	/no-store/.test(r.headers.get("cache-control") ?? "");

let admin;

/** The newest email to `to` whose text matches `pattern`, and the captured group. */
async function mailMatching(to, pattern) {
	for (let i = 0; i < 40; i++) {
		const mails = (await devEmails(base, admin)).filter(
			(m) => m.message.to === to && pattern.test(m.message.text),
		);
		if (mails.length) {
			const message = mails[mails.length - 1].message;
			return { ...message, match: message.text.match(pattern)?.[1] ?? null };
		}
		await sleep(100);
	}
	return null;
}

async function userRow(email) {
	const r = await request(
		base,
		"GET",
		`/_emdash/api/admin/users?search=${encodeURIComponent(email)}`,
		{ bearer: admin },
	);
	return r.json?.data?.items?.find((u) => u.email === email) ?? null;
}

async function signIn(email, jar = new Jar()) {
	await request(base, "POST", SEND, {
		json: { email },
		headers: { "x-forwarded-for": freshIp() },
	});
	const mail = await mailMatching(email, /\/sign-in\?token=([A-Za-z0-9_-]+)/);
	const r = await request(base, "POST", VERIFY, { form: { token: mail?.match ?? "" }, jar });
	return { jar, response: r };
}

async function me(jar) {
	const r = await request(base, "GET", "/_emdash/api/auth/me", { jar: jar.clone() });
	return { status: r.status, user: r.json?.data ?? null };
}

/** A hub-only plugin route, called as the admin (as site code would, in-process). */
async function hub(pluginId, route, body) {
	const r = await request(base, "POST", `${PLUGINS}/${pluginId}/${route}`, {
		bearer: admin,
		json: body,
	});
	return r.json?.data ?? r.json;
}

async function bookmark(jar, id) {
	const r = await request(base, "POST", `${PLUGINS}/mm-bookmarks/bookmarks/add`, {
		jar: jar.clone(),
		csrf: true,
		json: { collection: "episodes", id },
	});
	return r.json?.data ?? r.json;
}

async function subscribe(email) {
	await request(base, "POST", `${PLUGINS}/mm-notify/subscribe`, {
		json: { email, scope: "all" },
		headers: { "x-forwarded-for": freshIp() },
	});
	const mail = await mailMatching(email, /\/subscribe\/confirm\?token=([A-Za-z0-9.]+)/);
	const r = await request(base, "POST", `${PLUGINS}/mm-notify/confirm`, {
		json: { token: mail?.match ?? "" },
	});
	return r.json?.data ?? r.json;
}

async function deviceToken(jar) {
	const code = await request(base, "POST", "/_emdash/api/oauth/device/code", {
		json: { client_id: "emdash-cli", scope: "content:read media:read" },
	});
	const device = code.json?.data ?? code.json;
	await request(base, "POST", "/_emdash/api/oauth/device/authorize", {
		jar: jar.clone(),
		csrf: true,
		json: { user_code: device?.user_code, action: "approve" },
	});
	const token = await request(base, "POST", "/_emdash/api/oauth/device/token", {
		json: {
			device_code: device?.device_code,
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		},
	});
	return (token.json?.data ?? token.json)?.access_token ?? null;
}

async function commentsMatching(text) {
	const found = [];
	for (const status of ["pending", "approved"]) {
		const r = await request(
			base,
			"GET",
			`/_emdash/api/admin/comments?status=${status}&search=${encodeURIComponent(text)}`,
			{ bearer: admin },
		);
		found.push(...(r.json?.data?.items ?? []));
	}
	return found;
}

try {
	admin = await devAdminToken(base);
	await saveSettings(base, admin, "mm-readers", { signUp: "open", turnstileSiteKey: "" });
	await saveSettings(base, admin, "mm-notify", { collections: "episodes" });
	const episodes = await request(base, "GET", "/_emdash/api/content/episodes?limit=5", {
		bearer: admin,
	});
	const episodeId = episodes.json?.data?.items?.find((e) => e.status === "published")?.id;
	const posts = await request(base, "GET", "/_emdash/api/content/posts?limit=5", {
		bearer: admin,
	});
	const postId = posts.json?.data?.items?.find((p) => p.status === "published")?.id;
	check("the seed has a published episode and post", Boolean(episodeId && postId), {
		episodeId,
		postId,
	});

	console.log("\n# Pages without a session");
	{
		const del = await request(base, "GET", "/account/delete");
		check(
			"GET /account/delete sends anonymous visitors to sign in (303, no-store)",
			del.status === 303 && del.location === "/sign-in?next=%2Faccount%2Fdelete" && noStore(del),
			{ status: del.status, location: del.location },
		);
		const exportGet = await request(base, "GET", "/account/export");
		check(
			"GET /account/export leads to /account",
			exportGet.status === 303 && exportGet.location === "/account",
		);
		const exportAnon = await request(base, "POST", "/account/export", { form: {} });
		check(
			"POST /account/export without a session asks to sign in",
			exportAnon.status === 303 && exportAnon.location === "/sign-in?next=%2Faccount",
			{ status: exportAnon.status, location: exportAnon.location },
		);
		const deleted = await request(base, "GET", "/account/deleted");
		check(
			"GET /account/deleted (200, no-store)",
			deleted.status === 200 && deleted.text.includes('data-readers="deleted"') && noStore(deleted),
		);
		const bogus = await request(base, "GET", `/account/delete?token=${"A".repeat(43)}`);
		check(
			"an unknown deletion link is refused (400)",
			bogus.status === 400 && bogus.text.includes('data-readers-error="DELETE_LINK_INVALID"'),
			bogus.status,
		);
	}

	console.log("\n# A reader with data");
	const reader = addr("leaving");
	const keeper = addr("staying");
	const subscriberOnly = addr("subscriber-only");
	const { jar } = await signIn(reader);
	const { jar: otherDevice } = await signIn(reader);
	const { jar: keeperJar } = await signIn(keeper);
	const row = await userRow(reader);
	check("the reader has an account", row?.role === 10, row);
	const account = await request(base, "GET", "/account", { jar: jar.clone() });
	check(
		"/account offers export and deletion",
		account.text.includes('data-readers="export"') &&
			account.text.includes('data-readers="delete-request"'),
	);
	const added = await bookmark(jar, episodeId);
	check("the reader bookmarks an episode", added?.ok === true, added);
	const kept = await bookmark(keeperJar, episodeId);
	check("another reader bookmarks it too", kept?.ok === true, kept);
	const comment = await request(base, "POST", `/_emdash/api/comments/posts/${postId}`, {
		jar: jar.clone(),
		json: { authorName: "Leaving Reader", authorEmail: reader, body: `Goodbye note ${stamp}` },
	});
	check("the reader comments on a post", comment.status === 200 || comment.status === 201, {
		status: comment.status,
		body: comment.text.slice(0, 200),
	});
	const sub = await subscribe(reader);
	check("the reader subscribes to email updates (confirmed)", sub?.ok === true, sub);
	const otherSub = await subscribe(subscriberOnly);
	check("another address subscribes too", otherSub?.ok === true, otherSub);
	const bearer = await deviceToken(jar);
	const bearerBefore = bearer
		? await request(base, "GET", "/_emdash/api/content/episodes", { bearer })
		: null;
	check(
		"the reader holds a working bearer token",
		bearerBefore?.status === 200,
		bearerBefore?.status,
	);

	console.log("\n# Export");
	{
		const r = await request(base, "POST", "/account/export", { jar: jar.clone(), form: {} });
		const disposition = r.headers.get("content-disposition") ?? "";
		check(
			"POST /account/export downloads a JSON file (attachment, private, no-store)",
			r.status === 200 &&
				/^attachment; filename="account-data-[^"]+\.json"$/.test(disposition) &&
				/application\/json/.test(r.headers.get("content-type") ?? "") &&
				noStore(r),
			{ status: r.status, disposition, location: r.location },
		);
		const data = r.json ?? {};
		check(
			"the file holds the account",
			data.format === "emdash-readers/account-export" &&
				data.account?.email === reader &&
				data.account?.id === row?.id &&
				data.account?.emailVerified === true,
			data.account,
		);
		const bookmarks = data.plugins?.["mm-bookmarks"];
		check(
			"…the bookmark (emdash-bookmarks)",
			bookmarks?.status === "ok" &&
				bookmarks.data?.bookmarks?.length === 1 &&
				JSON.stringify(bookmarks.data.bookmarks).includes(episodeId),
			bookmarks,
		);
		const notify = data.plugins?.["mm-notify"];
		check(
			"…the email subscription (emdash-notify)",
			notify?.status === "ok" &&
				notify.data?.subscriptions?.length === 1 &&
				notify.data.subscriptions[0].scope === "all" &&
				notify.data.subscriptions[0].status === "active",
			notify,
		);
		check(
			"…the payments section (emdash-payments, nothing held)",
			data.plugins?.["mm-payments"]?.status === "ok",
			data.plugins?.["mm-payments"],
		);
		check(
			"…and the comment",
			data.comments?.status === "ok" &&
				data.comments.items.some((c) => c.body === `Goodbye note ${stamp}`),
			data.comments,
		);
		const session = jar.get("astro-session");
		check(
			"no session ID, bearer token or comment IP hash in the file",
			!r.text.includes(session) && !r.text.includes(bearer) && !/ip_?hash/i.test(r.text),
		);
		const foreign = await request(base, "POST", "/account/export", {
			jar: jar.clone(),
			form: {},
			headers: { origin: "https://elsewhere.example" },
		});
		check(
			"an export posted from another origin is refused",
			foreign.status === 403,
			foreign.status,
		);

		const statuses = [];
		for (let i = 0; i < 6; i++)
			statuses.push(
				(await request(base, "POST", "/account/export", { jar: keeperJar.clone(), form: {} }))
					.status,
			);
		const limited = await request(base, "POST", "/account/export", {
			jar: keeperJar.clone(),
			form: {},
		});
		check(
			"exports are limited per account (5 an hour), then /account?error=EXPORT_RATE_LIMITED",
			statuses.join(",") === "200,200,200,200,200,303" &&
				limited.location === "/account?error=EXPORT_RATE_LIMITED",
			{ statuses: statuses.join(","), location: limited.location },
		);
		const page = await request(base, "GET", "/account?error=EXPORT_RATE_LIMITED", {
			jar: keeperJar.clone(),
		});
		check(
			"…and the account page explains it",
			page.text.includes('data-readers-error="EXPORT_RATE_LIMITED"'),
		);
	}

	console.log("\n# Staff accounts");
	{
		const staffJar = new Jar();
		await request(base, "GET", "/_emdash/api/auth/dev-bypass", { jar: staffJar });
		const staffAccount = await request(base, "GET", "/account", { jar: staffJar.clone() });
		check(
			"a staff account page has no delete button",
			staffAccount.text.includes('data-readers="delete-staff"') &&
				!staffAccount.text.includes('data-readers="delete-request"'),
			staffAccount.status,
		);
		await clearDevEmails(base, admin);
		const refused = await request(base, "POST", "/account/delete", {
			jar: staffJar.clone(),
			form: { intent: "request" },
		});
		check(
			"staff can't ask to delete their account here (403)",
			refused.status === 403 && refused.text.includes('data-readers="delete-staff"'),
			refused.status,
		);
		check("…and no email is sent", (await devEmails(base, admin)).length === 0);
	}

	console.log("\n# Deletion");
	let token;
	{
		const page = await request(base, "GET", "/account/delete", { jar: jar.clone() });
		check(
			"/account/delete explains what goes and what stays (comments, Stripe, Patreon)",
			page.status === 200 &&
				page.text.includes('data-readers="delete-request"') &&
				page.text.includes('data-readers="note-comments"') &&
				page.text.includes("The 1 comment") &&
				page.text.includes('data-readers="note-payments"') &&
				/Stripe/.test(page.text) &&
				/Patreon/.test(page.text) &&
				noStore(page),
			page.status,
		);
		const foreign = await request(base, "POST", "/account/delete", {
			jar: jar.clone(),
			form: { intent: "request" },
			headers: { origin: "https://elsewhere.example" },
		});
		check(
			"a deletion request from another origin is refused",
			foreign.status === 403,
			foreign.status,
		);
		const sent = await request(base, "POST", "/account/delete", {
			jar: jar.clone(),
			form: { intent: "request" },
		});
		check(
			"asking to delete sends a confirmation email",
			sent.status === 200 && sent.text.includes('data-readers="delete-sent"'),
			sent.status,
		);
		const mail = await mailMatching(reader, /\/account\/delete\?token=([A-Za-z0-9_-]+)/);
		token = mail?.match;
		check(
			"the email links to /account/delete?token= on this site",
			Boolean(token) &&
				mail.text.includes(`${base}/account/delete?token=`) &&
				/^Confirm deleting your account/.test(mail.subject),
			mail?.subject,
		);
		check("the account still exists until confirmed", (await userRow(reader)) !== null);
		const confirm = await request(base, "GET", `/account/delete?token=${token}`);
		const confirmAgain = await request(base, "GET", `/account/delete?token=${token}`);
		check(
			"the link shows a confirm button (in a browser that isn't signed in) and isn't used up by opening it",
			confirm.text.includes('data-readers="delete-confirm"') &&
				confirmAgain.text.includes('data-readers="delete-confirm"') &&
				confirm.text.includes(reader) &&
				noStore(confirm),
		);
		const crossConfirm = await request(base, "POST", "/account/delete", {
			form: { intent: "confirm", token },
			headers: { origin: "https://elsewhere.example" },
		});
		check(
			"a confirmation from another origin is refused, and deletes nothing",
			crossConfirm.status === 403 && (await userRow(reader)) !== null,
			crossConfirm.status,
		);
		const before = jar.get("astro-session");
		const done = await request(base, "POST", "/account/delete", {
			jar,
			form: { intent: "confirm", token },
		});
		check(
			"confirming deletes the account and lands on /account/deleted (303, no-store)",
			done.status === 303 && done.location === "/account/deleted" && noStore(done),
			{ status: done.status, location: done.location, body: done.text.slice(0, 300) },
		);
		check("the user is gone", (await userRow(reader)) === null);
		check(
			"the confirming browser's session cookie is cleared",
			jar.get("astro-session") === null,
			jar.get("astro-session"),
		);
		const stale = new Jar();
		stale.set("astro-session", before);
		check("the confirming browser's session is signed out", (await me(stale)).status === 401);
		check("the other device's session is signed out", (await me(otherDevice)).status === 401);
		const otherAccount = await request(base, "GET", "/account", { jar: otherDevice.clone() });
		check("…and /account asks it to sign in", otherAccount.status === 303);
		const bearerAfter = await request(base, "GET", "/_emdash/api/content/episodes", { bearer });
		check("the bearer token no longer works (401)", bearerAfter.status === 401, bearerAfter.status);

		const bookmarksLeft = await hub("mm-bookmarks", "account/export", { userId: row.id });
		check(
			"the reader's bookmarks are gone",
			bookmarksLeft?.ok === true && bookmarksLeft.data?.bookmarks?.length === 0,
			bookmarksLeft,
		);
		const subsLeft = await hub("mm-notify", "account/export", { email: reader });
		check(
			"the reader's subscription is gone",
			subsLeft?.ok === true && subsLeft.data?.subscriptions?.length === 0,
			subsLeft,
		);
		const keeperRow = await userRow(keeper);
		const keeperBookmarks = await hub("mm-bookmarks", "account/export", { userId: keeperRow?.id });
		check(
			"another reader's bookmark is untouched",
			keeperBookmarks?.data?.bookmarks?.length === 1,
			keeperBookmarks,
		);
		const otherSubs = await hub("mm-notify", "account/export", { email: subscriberOnly });
		check(
			"another address's subscription is untouched",
			otherSubs?.data?.subscriptions?.length === 1,
			otherSubs,
		);
		const comments = await commentsMatching(`Goodbye note ${stamp}`);
		check(
			"the comment stays, no longer linked to an account",
			comments.length === 1 && !comments[0].authorUserId,
			comments.map((c) => ({ id: c.id, authorUserId: c.authorUserId, status: c.status })),
		);
		const reuse = await request(base, "POST", "/account/delete", {
			form: { intent: "confirm", token },
		});
		check(
			"the link works once",
			reuse.status === 400 && reuse.text.includes('data-readers-error="DELETE_LINK_INVALID"'),
			reuse.status,
		);
		const { response } = await signIn(reader);
		const again = await userRow(reader);
		check(
			"the address can sign up again, as a new account",
			response.status === 303 && Boolean(again) && again.id !== row.id,
			{ status: response.status, again },
		);
	}
} catch (error) {
	check("e2e run", false, error?.stack ?? String(error));
} finally {
	if (server && !cli.keep) server.stop();
}

const { passed, failed } = summary();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
