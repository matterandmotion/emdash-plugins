#!/usr/bin/env node
// Starts the built Node server on a fresh database and checks the public pages.
// Run `pnpm build` first. Exits non-zero on the first failure.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const port = process.env.PORT ?? "4931";
const base = `http://127.0.0.1:${port}`;
// The site must be built with EMDASH_DATA_DIR=.smoke (the root `smoke` script
// does that). Start from an empty database and uploads folder every run.
const dataDir = ".smoke";
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const server = spawn(process.execPath, ["./dist/server/entry.mjs"], {
	env: {
		...process.env,
		HOST: "127.0.0.1",
		PORT: port,
		EMDASH_SITE_URL: base,
	},
	stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
server.stdout.on("data", (chunk) => (output += chunk));
server.stderr.on("data", (chunk) => (output += chunk));

const navRoute = "/_emdash/api/plugins/mm-series/nav";
const checks = [
	["/", 200, /<html/i],
	["/episodes", 200, /Episode 1/],
	// Series navigation (emdash-series /astro helpers).
	["/episodes/episode-2", 200, /Previous: Episode 1[\s\S]*Next: Episode 3/],
	["/episodes/episode-4", 200, /Previous: Episode 3/],
	// Numbers 9-11: catches numbers compared as text ("10" < "9").
	["/episodes/side-10", 200, /Previous: Side 9[\s\S]*Next: Side 11/],
	// Structured data (emdash-series page:metadata), including the series name.
	[
		"/episodes/episode-2",
		200,
		/application\/ld\+json[^>]*>[^<]*"@type":"CreativeWork"[^<]*"position":2[^<]*"name":"The Long Road"/,
	],
	// Public navigation route (emdash-series plugin route).
	[
		`${navRoute}?collection=episodes&series=side-stories&number=9`,
		200,
		/"next":\{[^}]*"number":10/,
	],
	[`${navRoute}?series=side-stories`, 400, null],
	// Feeds (emdash-feeds).
	["/episodes/feed.xml", 200, /<rss[\s\S]*<title>Side 11<\/title>/],
	["/episodes/feed.json", 200, /"version":"https:\/\/jsonfeed\.org\/version\/1\.1"/],
	// Subscriptions (emdash-notify). Sending isn't set up in the smoke test, so
	// a posted form must reach the plugin in-process and come back "not set up".
	["/subscribe", 200, /<form method="post"/],
	[
		"/subscribe",
		200,
		/set up on this site yet/,
		{ method: "POST", form: { email: "reader@example.com", scope: "all" } },
	],
	["/subscribe/confirm?token=x", 200, /Confirm my subscription/],
	["/subscribe/manage?token=bad", 200, /Use the link from your most recent email/],
	["/_emdash/api/plugins/mm-notify/unsubscribe?token=bad", 400, null, { method: "POST" }],
	// The like button and view count (emdash-engagement) render; counting is checked below.
	["/episodes/episode-3", 200, /data-mm-engagement/],
	// Early access (emdash-releases): the pages reach the plugin's hub routes
	// in-process for anonymous visitors, and readers can't call those routes.
	// One "for supporters" page for any slug a reader can't open, existing or not (R-22).
	["/early/no-such-episode", 200, /data-state="locked"/],
	["/early", 200, /data-testid="early-sign-in"/],
	["/_emdash/api/plugins/mm-releases/gated/list", 401, null, { method: "POST" }],
	// Release schedules and hiatus from the seed, through the public status route
	// and the /astro helper.
	[
		"/_emdash/api/plugins/mm-releases/status?series=the-long-road",
		200,
		/"schedule":"Mon, Thu 09:00 UTC"[\s\S]*"onHiatus":false/,
	],
	["/episodes", 200, /new episodes Mon, Thu 09:00 UTC[\s\S]*on hiatus\. Back after the main story/],
	// Supporter tiers (emdash-payments): the page reaches the hub route in-process
	// for anonymous visitors; Stripe isn't set up, so webhooks are refused, and
	// readers can't call the hub-only access check.
	["/support", 200, /data-testid="support-no-tiers"[\s\S]*data-testid="support-sign-in"/],
	["/_emdash/api/plugins/mm-payments/webhooks/stripe", 503, /isn't set up/, { method: "POST" }],
	["/_emdash/api/plugins/mm-payments/webhooks/patreon", 503, /isn't set up/, { method: "POST" }],
	// Ko-fi isn't set up either, and guest checkout says Stripe isn't.
	["/_emdash/api/plugins/mm-payments/webhooks/kofi", 503, /isn't set up/, { method: "POST" }],
	[
		"/_emdash/api/plugins/mm-payments/checkout/guest",
		200,
		/"ok":false,"error":"not-configured"/,
		{ method: "POST" },
	],
	["/_emdash/api/plugins/mm-payments/access/check", 401, null, { method: "POST" }],
	// The Block Kit admin pages' route is for signed-in admins only.
	["/_emdash/api/plugins/mm-payments/admin", 401, null, { method: "POST" }],
	["/rss.xml", 200, /<rss/],
	["/_emdash/api/content/episodes", 401, null],
	// Bookmarks, progress and follows (emdash-bookmarks): the episode page carries
	// the buttons (their state loads in the browser), the library page renders
	// for anonymous visitors, and every reader route answers 401 without a session.
	["/episodes/episode-2", 200, /data-mm-bookmark[\s\S]*data-mm-follow[\s\S]*data-mm-progress/],
	["/library", 200, /data-testid="library-signed-out"/],
	["/_emdash/api/plugins/mm-bookmarks/bookmarks/add", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-bookmarks/state", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-bookmarks/progress/set", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-bookmarks/merge", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-bookmarks/account/purge", 401, null, { method: "POST" }],
	// Supporter early-access emails: the routes site code joins are hub-only, and
	// the task plugin (Node builds) only answers administrators.
	["/_emdash/api/plugins/mm-releases/gated/opened", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-notify/supporters/queue", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-notify/supporters/task", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-payments/supporters/list", 401, null, { method: "POST" }],
	["/_emdash/api/plugins/mm-supporter-emails/run", 401, null, { method: "POST" }],
];

/**
 * Counts a view the way the browser component does: read the entry ID from the
 * rendered page, post a view, then read the count back.
 */
async function checkEngagement() {
	const page = await (await fetch(`${base}/episodes/episode-3`)).text();
	const id =
		/data-mm-engagement[^>]*data-id="([^"]+)"|data-id="([^"]+)"[^>]*data-mm-engagement/.exec(page);
	const entryId = id?.[1] ?? id?.[2];
	const route = `${base}/_emdash/api/plugins/mm-engagement`;
	const view = await fetch(`${route}/view`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"User-Agent": "Mozilla/5.0 (smoke test) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
		},
		body: JSON.stringify({ collection: "episodes", id: entryId }),
	});
	const viewed = await view.text();
	const counts = await (await fetch(`${route}/counts?collection=episodes&ids=${entryId}`)).text();
	const ok = Boolean(entryId) && /"counted":true/.test(viewed) && /"views":1/.test(counts);
	console.log(`${ok ? "ok  " : "FAIL"} ${view.status} POST engagement view, then counts`);
	if (!ok) console.error({ entryId, viewed, counts });
	return ok;
}

/**
 * Reader accounts (emdash-readers) on a built site: the injected pages answer
 * and are never cached, and with no email provider (built sites have none)
 * the sign-in page says so and sending a link is refused.
 */
async function checkReaders() {
	let ok = true;
	const report = (pass, label) => {
		console.log(`${pass ? "ok  " : "FAIL"} ${label}`);
		if (!pass) ok = false;
	};
	const noStore = (response) =>
		/private.*no-store|no-store.*private/.test(response.headers.get("cache-control") ?? "");
	for (const path of ["/sign-in", "/sign-in/check-email", "/account", "/sign-out"]) {
		const response = await fetch(`${base}${path}`, { redirect: "manual" });
		await response.arrayBuffer();
		report(noStore(response), `${response.status} GET ${path} is private, no-store`);
	}
	const signIn = await (await fetch(`${base}/sign-in`)).text();
	report(
		/data-readers="email-not-configured"/.test(signIn) && !/data-readers="send"/.test(signIn),
		"/sign-in explains that no email provider is set up",
	);
	const account = await fetch(`${base}/account`, { redirect: "manual" });
	report(
		account.status === 303 && account.headers.get("location") === "/sign-in?next=%2Faccount",
		`${account.status} GET /account sends anonymous visitors to /sign-in`,
	);
	const send = "/_emdash/api/auth/readers/send";
	const json = await fetch(`${base}${send}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: base },
		body: JSON.stringify({ email: "reader@example.com" }),
	});
	const body = await json.text();
	report(
		json.status === 503 && /EMAIL_NOT_CONFIGURED/.test(body),
		`${json.status} POST ${send} (JSON) is refused with EMAIL_NOT_CONFIGURED`,
	);
	const form = await fetch(`${base}${send}`, {
		method: "POST",
		redirect: "manual",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base },
		body: new URLSearchParams({ email: "reader@example.com" }),
	});
	report(
		form.status === 303 && form.headers.get("location") === "/sign-in?error=EMAIL_NOT_CONFIGURED",
		`${form.status} POST ${send} (form) returns to /sign-in with the message`,
	);
	const mode = await (await fetch(`${base}/_emdash/api/auth/mode`)).text();
	report(/"id":"readers"/.test(mode), "auth/mode lists the readers sign-in provider");
	return ok;
}

/**
 * Account export and deletion (emdash-readers) on a built site: the injected
 * pages answer signed-out visitors, refuse made-up deletion links and
 * cross-site posts, and the purge targets' account routes stay hub-only.
 */
async function checkAccountData() {
	let ok = true;
	const report = (pass, label) => {
		console.log(`${pass ? "ok  " : "FAIL"} ${label}`);
		if (!pass) ok = false;
	};
	const noStore = (response) =>
		/private.*no-store|no-store.*private/.test(response.headers.get("cache-control") ?? "");
	const form = (body, origin = base) => ({
		method: "POST",
		redirect: "manual",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
		body: new URLSearchParams(body),
	});
	const del = await fetch(`${base}/account/delete`, { redirect: "manual" });
	report(
		del.status === 303 &&
			del.headers.get("location") === "/sign-in?next=%2Faccount%2Fdelete" &&
			noStore(del),
		`${del.status} GET /account/delete sends signed-out visitors to /sign-in`,
	);
	const deleted = await fetch(`${base}/account/deleted`);
	report(
		deleted.status === 200 &&
			/data-readers="deleted"/.test(await deleted.text()) &&
			noStore(deleted),
		`${deleted.status} GET /account/deleted is private, no-store`,
	);
	const exportGet = await fetch(`${base}/account/export`, { redirect: "manual" });
	report(
		exportGet.status === 303 && exportGet.headers.get("location") === "/account",
		`${exportGet.status} GET /account/export leads to /account`,
	);
	const exportPost = await fetch(`${base}/account/export`, form({}));
	report(
		exportPost.status === 303 && exportPost.headers.get("location") === "/sign-in?next=%2Faccount",
		`${exportPost.status} POST /account/export without a session asks to sign in`,
	);
	const token = "A".repeat(43);
	const link = await fetch(`${base}/account/delete?token=${token}`);
	report(
		link.status === 400 && /DELETE_LINK_INVALID/.test(await link.text()),
		`${link.status} GET /account/delete?token= refuses a made-up link`,
	);
	const confirm = await fetch(`${base}/account/delete`, form({ intent: "confirm", token }));
	report(
		confirm.status === 400 && /DELETE_LINK_INVALID/.test(await confirm.text()),
		`${confirm.status} POST /account/delete refuses a made-up link`,
	);
	const foreign = await fetch(
		`${base}/account/delete`,
		form({ intent: "confirm", token }, "https://elsewhere.example"),
	);
	await foreign.arrayBuffer();
	report(
		foreign.status === 403,
		`${foreign.status} POST /account/delete from another site is refused`,
	);
	for (const route of ["mm-notify/account/export", "mm-notify/account/purge"]) {
		const response = await fetch(`${base}/_emdash/api/plugins/${route}`, { method: "POST" });
		await response.arrayBuffer();
		report(response.status === 401, `${response.status} POST ${route} is hub-only`);
	}
	return ok;
}

/**
 * Writes emdash-payments data the smoke test can't make without an admin:
 * plugin settings (the `options` table, as the admin's settings form saves
 * them) and plugin storage documents. Test-only, like the leak suite's
 * fixtures.
 */
async function paymentsFixture(write) {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(`${dataDir}/data.db`);
	db.exec("PRAGMA busy_timeout = 5000");
	try {
		write({
			setting: (key, value) =>
				db
					.prepare("INSERT OR REPLACE INTO options (name, value) VALUES (?, ?)")
					.run(`plugin:mm-payments:settings:${key}`, JSON.stringify(value)),
			storage: (collection, id, data) =>
				db
					.prepare(
						"INSERT OR REPLACE INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('mm-payments', ?, ?, ?)",
					)
					.run(collection, id, JSON.stringify(data)),
		});
	} finally {
		db.close();
	}
}

/**
 * Payments' components, supporter-only comments and the private feed on a
 * built site: the support page renders a tier's button (with the monthly or
 * yearly choice) and the tip jar, the account pages are private, comments on
 * episodes (the collection the demo restricts) are refused for anonymous
 * visitors while posts take them, and the private feed answers 404 without a
 * valid token.
 */
async function checkPayments() {
	let ok = true;
	const report = (pass, label) => {
		console.log(`${pass ? "ok  " : "FAIL"} ${label}`);
		if (!pass) ok = false;
	};
	const noStore = (response) =>
		/private.*no-store|no-store.*private/.test(response.headers.get("cache-control") ?? "");
	const stamp = new Date().toISOString();
	await paymentsFixture(({ storage }) =>
		storage("tiers", "supporter", {
			slug: "supporter",
			name: "Supporter",
			rank: 1,
			description: "Read new episodes early.",
			refs: ["stripe:price_demoMonth", "stripe:price_demoYear"],
			prices: {
				price_demoMonth: { amount: 500, currency: "usd", interval: "month", intervalCount: 1 },
				price_demoYear: { amount: 5000, currency: "usd", interval: "year", intervalCount: 1 },
			},
			updatedAt: stamp,
		}),
	);
	const support = await fetch(`${base}/support`);
	const supportPage = await support.text();
	report(
		/data-mm-payments="support-button"[^>]*data-tier="supporter"/.test(supportPage) &&
			/value="price_demoMonth"[^>]*checked[\s\S]*Monthly[\s\S]*value="price_demoYear"[\s\S]*Yearly/.test(
				supportPage,
			) &&
			/data-mm-payments="tip-jar-unavailable"/.test(supportPage) &&
			noStore(support),
		`${support.status} GET /support shows the tier's SupportButton (monthly or yearly) and the TipJar`,
	);
	// A product, the creator's pages elsewhere, and the comment rule
	// (getCommentRule in-process: episodes are for supporters, any tier).
	await paymentsFixture(({ setting, storage }) => {
		storage("products", "artbook", {
			slug: "artbook",
			name: "Artbook",
			description: null,
			refs: ["stripe:price_demoBook"],
			updatedAt: stamp,
		});
		setting("patreonPageUrl", "https://www.patreon.com/demo-creator");
		setting("kofiPageUrl", "javascript:alert(1)");
	});
	const extras = await (await fetch(`${base}/support`)).text();
	report(
		/data-mm-payments="buy-button"[^>]*data-product="artbook"[\s\S]*?>\s*Buy Artbook\s*</.test(
			extras,
		) &&
			/data-mm-payments="support-links"[\s\S]*href="https:\/\/www\.patreon\.com\/demo-creator"[^>]*data-mm-payments-link="patreon"/.test(
				extras,
			) &&
			!/data-mm-payments-link="kofi"|javascript:alert/.test(extras) &&
			/data-testid="support-comments"[^>]*>\s*Supporters can comment on episodes\./.test(extras),
		"GET /support shows a product's BuyButton, the Patreon link (not a javascript: Ko-fi one) and the comment rule",
	);

	for (const path of ["/account/membership", "/account/emails/confirm?token=abc"]) {
		const response = await fetch(`${base}${path}`, { redirect: "manual" });
		const body = await response.text();
		const expected =
			path === "/account/membership"
				? response.status === 303 &&
					response.headers.get("location") === "/sign-in?next=%2Faccount%2Fmembership"
				: response.status === 200 && /data-mm-payments="email-confirm-signed-out"/.test(body);
		report(expected && noStore(response), `${response.status} GET ${path} is private, no-store`);
	}

	for (const path of [
		"/feed/supporters.xml",
		`/feed/supporters.xml?token=${"a".repeat(52)}`,
		"/feed/supporters.xml?token=not-a-token",
	]) {
		const response = await fetch(`${base}${path}`);
		await response.arrayBuffer();
		report(
			response.status === 404 && noStore(response),
			`${response.status} GET ${path} is a private 404`,
		);
	}
	for (const route of ["feeds/token", "feeds/revoke", "feeds/verify"]) {
		const response = await fetch(`${base}/_emdash/api/plugins/mm-payments/${route}`, {
			method: "POST",
		});
		await response.arrayBuffer();
		report(response.status === 401, `${response.status} POST mm-payments/${route} needs a session`);
	}

	const entryId = async (path) => {
		const page = await (await fetch(`${base}${path}`)).text();
		return /data-id="([^"]+)"/.exec(page)?.[1] ?? null;
	};
	const comment = async (collection, id) => {
		const response = await fetch(`${base}/_emdash/api/comments/${collection}/${id}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-EmDash-Request": "1", Origin: base },
			body: JSON.stringify({
				authorName: "Smoke",
				authorEmail: "smoke@example.com",
				body: "Hello",
			}),
		});
		return { status: response.status, body: await response.text() };
	};
	const episodePage = await (await fetch(`${base}/episodes/episode-3`)).text();
	report(
		/data-testid="supporter-comments-note"[\s\S]*data-ec-comment-form/.test(episodePage),
		"/episodes/episode-3 has the comment form and the supporters-only note",
	);
	const episode = await entryId("/episodes/episode-3");
	const refused = await comment("episodes", episode);
	report(
		Boolean(episode) && refused.status === 403 && /COMMENT_REJECTED/.test(refused.body),
		`${refused.status} anonymous comment on an episode (supporters only) is refused`,
	);
	const post = await (await fetch(`${base}/posts`)).text();
	const postSlug = /href="\/posts\/([^"/?#]+)"/.exec(post)?.[1];
	const postPage = postSlug ? await (await fetch(`${base}/posts/${postSlug}`)).text() : "";
	const postId =
		/data-ec-comment-form[\s\S]*?data-endpoint="\/_emdash\/api\/comments\/posts\/([^"]+)"/.exec(
			postPage,
		)?.[1];
	const accepted = postId ? await comment("posts", postId) : { status: 0, body: "" };
	report(
		accepted.status === 201,
		`${accepted.status} anonymous comment on a post (not restricted) is taken`,
	);
	return ok;
}

/**
 * Display names (emdash-readers): a reader signs in from a link (stored in the
 * database as the plugin stores its own, since a built site sends no email),
 * names the new account on the confirm page, changes the name on the account
 * page and comments on a post through EmDash's form under that name. A reader
 * without a name gets the prompt instead of the form, which would fail.
 */
async function checkDisplayNames() {
	let ok = true;
	const report = (pass, label) => {
		console.log(`${pass ? "ok  " : "FAIL"} ${label}`);
		if (!pass) ok = false;
	};
	const { createHash, randomBytes } = await import("node:crypto");
	const { DatabaseSync } = await import("node:sqlite");
	const query = (sql, ...params) => {
		const db = new DatabaseSync(`${dataDir}/data.db`);
		db.exec("PRAGMA busy_timeout = 5000");
		try {
			return db.prepare(sql).all(...params);
		} finally {
			db.close();
		}
	};
	const link = (email) => {
		const token = randomBytes(32).toString("base64url");
		const now = Date.now();
		query(
			"INSERT INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('auth:readers', 'tokens', ?, ?) RETURNING id",
			createHash("sha256").update(token).digest("hex"),
			JSON.stringify({ email, userId: null, next: null, createdAt: now, expiresAt: now + 600_000 }),
		);
		return token;
	};
	const browser = () => {
		const cookies = new Map();
		return {
			async fetch(path, init = {}) {
				const headers = { ...(init.headers ?? {}) };
				if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
				const response = await fetch(`${base}${path}`, { redirect: "manual", ...init, headers });
				for (const line of response.headers.getSetCookie()) {
					const [pair] = line.split(";");
					const at = pair.indexOf("=");
					cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
				}
				return response;
			},
			post(path, fields, origin = base) {
				return this.fetch(path, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
					body: new URLSearchParams(fields),
				});
			},
		};
	};

	const reader = browser();
	const token = link("named-reader@example.test");
	const confirm = await (await reader.fetch(`/sign-in?token=${token}`)).text();
	report(
		/data-readers="confirm"[\s\S]*data-readers="display-name-field"[\s\S]*name="name"/.test(
			confirm,
		),
		"/sign-in?token= asks a new account for a display name",
	);
	const verify = await reader.post("/_emdash/api/auth/readers/verify", {
		token,
		name: "  Smoke   Reader ",
	});
	report(
		verify.status === 303 && verify.headers.get("location") === "/account",
		`${verify.status} POST readers/verify with a display name signs the new reader in`,
	);
	const account = await (await reader.fetch("/account")).text();
	report(
		/data-readers="display-name"[\s\S]*value="Smoke Reader"/.test(account),
		"/account shows the display name section with the tidied name",
	);
	const email = await reader.post("/account/name", { name: "named-reader@example.test" });
	report(
		email.status === 303 &&
			email.headers.get("location") === "/account?error=NAME_LOOKS_LIKE_EMAIL#display-name",
		`${email.status} POST /account/name refuses an email address as a name`,
	);
	const foreign = await reader.post("/account/name", { name: "Evil" }, "https://elsewhere.example");
	await foreign.arrayBuffer();
	report(
		foreign.status === 403,
		`${foreign.status} POST /account/name from another site is refused`,
	);

	const listing = await (await fetch(`${base}/posts`)).text();
	const slug = /href="\/posts\/([^"/?#]+)"/.exec(listing)?.[1];
	const postPath = `/posts/${slug}`;
	const renamed = await reader.post("/account/name", { name: "Smoke Reader Two", next: postPath });
	report(
		renamed.status === 303 && renamed.headers.get("location") === postPath,
		`${renamed.status} POST /account/name changes the name and goes back to the post`,
	);
	const me = await (await reader.fetch("/_emdash/api/auth/me")).json().catch(() => null);
	report(
		me?.data?.name === "Smoke Reader Two",
		"auth/me (the browser helper's check) has the new name",
	);
	const page = await (await reader.fetch(postPath)).text();
	const form = /<form[^>]*data-ec-comment-form[^>]*>/.exec(page)?.[0] ?? "";
	const attr = (name) => new RegExp(`\\s${name}="([^"]*)"`).exec(form)?.[1] ?? "";
	const endpoint = attr("data-endpoint");
	report(
		attr("data-user-name") === "Smoke Reader Two" && Boolean(endpoint),
		"the post's comment form carries the reader's display name",
	);
	// What EmDash's form script sends for a signed-in user.
	const comment = await reader.fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-EmDash-Request": "1", Origin: base },
		body: JSON.stringify({
			authorName: attr("data-user-name"),
			authorEmail: attr("data-user-email"),
			body: "Signed-in smoke comment",
		}),
	});
	const posted = await comment.json().catch(() => null);
	const row = posted?.data?.id
		? query(
				"SELECT author_name, author_user_id FROM _emdash_comments WHERE id = ?",
				posted.data.id,
			)[0]
		: null;
	report(
		comment.status === 201 &&
			row?.author_name === "Smoke Reader Two" &&
			Boolean(row?.author_user_id),
		`${comment.status} the signed-in reader's comment is posted under the display name`,
	);

	const nameless = browser();
	const second = link("nameless-reader@example.test");
	const signedIn = await nameless.post("/_emdash/api/auth/readers/verify", { token: second });
	const noName = await (await nameless.fetch(postPath)).text();
	report(
		signedIn.status === 303 &&
			/data-readers="display-name-prompt"[\s\S]*href="\/account\?next=[^"]*#display-name"/.test(
				noName,
			) &&
			!/data-ec-comment-form/.test(noName),
		"a reader without a display name gets the prompt instead of the comment form",
	);
	return ok;
}

async function waitForServer() {
	for (let i = 0; i < 120; i++) {
		try {
			await fetch(`${base}/`);
			return;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	throw new Error(`server did not start:\n${output}`);
}

async function runSetupSeed() {
	for (let i = 0; i < 10; i++) {
		const response = await fetch(`${base}/_emdash/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-EmDash-Request": "1", Origin: base },
			body: JSON.stringify({ title: "Demo site", tagline: "Testing", includeContent: true }),
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(`setup failed (${response.status}): ${JSON.stringify(body)}`);
		if (body?.data?.seedComplete !== false) return;
	}
	throw new Error("setup seed did not complete in 10 requests");
}

let failed = false;
try {
	await waitForServer();
	// The first request runs migrations and applies the schema. Sample content comes
	// from the setup wizard's seed step, which may take several requests.
	await fetch(`${base}/`);
	await runSetupSeed();
	// Supporter-only comments on episodes, as an admin would set it, before any
	// payments route reads (and caches) the settings.
	await paymentsFixture(({ setting }) => setting("supporterCommentCollections", "episodes"));
	for (const [path, status, pattern, init = {}] of checks) {
		const method = init.method ?? "GET";
		const response = await fetch(`${base}${path}`, {
			method,
			redirect: "manual",
			// Same-origin form posts, as a browser sends them.
			headers: init.form
				? { "Content-Type": "application/x-www-form-urlencoded", Origin: base }
				: {},
			body: init.form ? new URLSearchParams(init.form) : undefined,
		});
		const body = await response.text();
		const ok = response.status === status && (!pattern || pattern.test(body));
		console.log(`${ok ? "ok  " : "FAIL"} ${response.status} ${method} ${path}`);
		if (!ok) failed = true;
	}
	if (!(await checkEngagement())) failed = true;
	if (!(await checkReaders())) failed = true;
	if (!(await checkAccountData())) failed = true;
	if (!(await checkPayments())) failed = true;
	if (!(await checkDisplayNames())) failed = true;
} catch (error) {
	console.error(error);
	failed = true;
} finally {
	server.kill();
}
if (failed) {
	console.error(`\nServer output:\n${output.slice(-4000)}`);
	process.exit(1);
}
