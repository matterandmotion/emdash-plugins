#!/usr/bin/env node
// End-to-end checks for emdash-readers against the demo site's dev server.
//
//   node e2e/readers-e2e.mjs --start            # starts `astro dev` on port 5020, fresh database
//   node e2e/readers-e2e.mjs --base http://127.0.0.1:5020   # a dev server you started
//
// A server you start yourself needs EMDASH_TRUSTED_PROXY_HEADERS=x-forwarded-for
// (the tests act as several clients) and EMDASH_ENCRYPTION_KEY (the Turnstile
// secret is a secret setting). The Turnstile checks call Cloudflare's siteverify
// with Cloudflare's published test keys; set E2E_SKIP_TURNSTILE=1 to skip them
// when offline.
//
// Exit code: 0 when every check passes, 1 otherwise.
//
// Also checked here, from the P2-12b review: a link doesn't sign in to an
// account that became staff (S-5), the confirm page names the account (S-6),
// +tags share the per-address limit and the site-wide cap (S-8), and a
// disabled Readers plugin turns sign-in off instead of opening it (S-2).
import {
	browserOrigin,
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

const cli = parseCli();
const server = cli.start
	? await startDevServer({ port: cli.port, dataDir: `${DEMO_SITE}.e2e/readers` })
	: null;
const base = server?.base ?? cli.base;
const { check, summary } = checker();
const SEND = "/_emdash/api/auth/readers/send";
const VERIFY = "/_emdash/api/auth/readers/verify";
const PLUGIN = "mm-readers";
const stamp = Date.now().toString(36);
const addr = (name, domain = "example.test") => `${name}-${stamp}@${domain}`;
let ipCounter = 1;
/** A fresh client IPv4 address per call, so only the limit under test is hit. */
const freshIp = () => `198.51.100.${ipCounter++ % 250}`;
const noStore = (r) =>
	/private/.test(r.headers.get("cache-control") ?? "") &&
	/no-store/.test(r.headers.get("cache-control") ?? "");

let admin;

const send = (email, opts = {}) =>
	request(base, "POST", SEND, {
		json: opts.form ? undefined : { email, ...(opts.extra ?? {}) },
		form: opts.form ? { email, ...(opts.extra ?? {}) } : undefined,
		headers: { "x-forwarded-for": opts.ip ?? freshIp(), ...(opts.headers ?? {}) },
		jar: opts.jar,
	});

/** The newest sign-in email for `email` (waits for the deferred send). */
async function mailFor(email, { expect = true } = {}) {
	for (let i = 0; i < (expect ? 30 : 8); i++) {
		const mails = (await devEmails(base, admin)).filter((m) => m.message.to === email);
		if (mails.length) {
			const message = mails[mails.length - 1].message;
			const token = message.text.match(/\/sign-in\?token=([A-Za-z0-9_-]+)/)?.[1] ?? null;
			return { ...message, token, count: mails.length };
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
		{
			bearer: admin,
		},
	);
	return r.json?.data?.items?.find((u) => u.email === email) ?? null;
}

/** Signs `email` in (sending a link first) and returns the browser's jar. */
async function signIn(email, jar = new Jar()) {
	await clearDevEmails(base, admin);
	await send(email);
	const mail = await mailFor(email);
	const r = await request(base, "POST", VERIFY, { form: { token: mail?.token ?? "" }, jar });
	return { jar, response: r, mail };
}

async function me(jarOrBearer) {
	const opts = jarOrBearer instanceof Jar ? { jar: jarOrBearer.clone() } : { bearer: jarOrBearer };
	const r = await request(base, "GET", "/_emdash/api/auth/me", opts);
	return { status: r.status, user: r.json?.data ?? null };
}

try {
	admin = await devAdminToken(base);
	await saveSettings(base, admin, PLUGIN, {
		signUp: "open",
		invitedEmails: "",
		allowedDomains: "",
		turnstileSiteKey: "",
		turnstileSecretKey: "",
		// The site-wide cap (default 100 an hour) has its own check below; a
		// dev server reused within the hour shouldn't trip it elsewhere.
		signInEmailsPerHour: 10000,
	});

	console.log("\n# Pages");
	{
		const r = await request(base, "GET", "/sign-in");
		check(
			"GET /sign-in shows the email form",
			r.status === 200 && r.text.includes('data-readers="send"'),
			r.status,
		);
		check("/sign-in is private, no-store", noStore(r));
		const c = await request(base, "GET", "/sign-in/check-email");
		check(
			"GET /sign-in/check-email",
			c.status === 200 && c.text.includes('data-readers="check-email"') && noStore(c),
		);
		const a = await request(base, "GET", "/account");
		check(
			"anonymous /account redirects to /sign-in?next=/account (303, no-store)",
			a.status === 303 && a.location === "/sign-in?next=%2Faccount" && noStore(a),
			{ status: a.status, location: a.location },
		);
		const o = await request(base, "GET", "/sign-out");
		check("GET /sign-out leads to /account", o.status === 303 && o.location === "/account");
		const mode = await request(base, "GET", "/_emdash/api/auth/mode");
		check(
			"auth/mode lists the readers provider",
			mode.json?.data?.providers?.some((p) => p.id === "readers"),
		);
	}

	console.log("\n# Open sign-up: link, confirm, account");
	const readerA = addr("reader-a");
	let jarA;
	{
		await clearDevEmails(base, admin);
		const r = await send(readerA, { form: true });
		check(
			"form post to send redirects to /sign-in/check-email",
			r.status === 303 && r.location === "/sign-in/check-email",
			{ status: r.status, location: r.location },
		);
		const mail = await mailFor(readerA);
		check(
			"a sign-in email arrives (new account wording)",
			Boolean(mail?.token) && /^Confirm your email/.test(mail?.subject ?? ""),
			mail?.subject,
		);
		check("the link points at this site's /sign-in", mail?.text.includes(`${base}/sign-in?token=`));
		check("no account exists before the link is used", (await userRow(readerA)) === null);
		const confirm = await request(base, "GET", `/sign-in?token=${mail.token}`);
		const confirmAgain = await request(base, "GET", `/sign-in?token=${mail.token}`);
		check(
			"GET /sign-in?token= shows a confirm button and doesn't use the token",
			confirm.text.includes('data-readers="confirm"') &&
				confirmAgain.text.includes('data-readers="confirm"') &&
				noStore(confirm),
		);
		const coreMagic = await request(
			base,
			"GET",
			`/_emdash/api/auth/magic-link/verify?token=${mail.token}`,
		);
		const coreSignup = await request(
			base,
			"GET",
			`/_emdash/api/auth/signup/verify?token=${mail.token}`,
		);
		check(
			"core's magic-link and sign-up routes don't accept a readers token",
			!(coreMagic.status >= 200 && coreMagic.status < 300) &&
				!(coreSignup.status >= 200 && coreSignup.status < 300) &&
				!/astro-session=/.test(coreMagic.headers.get("set-cookie") ?? ""),
			{ magic: coreMagic.status, signup: coreSignup.status, location: coreMagic.location },
		);
		jarA = new Jar();
		const v = await request(base, "POST", VERIFY, { form: { token: mail.token }, jar: jarA });
		check(
			"POST verify signs in and redirects to /account",
			v.status === 303 && v.location === "/account" && Boolean(jarA.get("astro-session")),
			{ status: v.status, location: v.location },
		);
		const row = await userRow(readerA);
		check(
			"the account is a Subscriber (role 10) with a verified email",
			row?.role === 10 && row?.emailVerified === true,
			row,
		);
		const acct = await request(base, "GET", "/account", { jar: jarA });
		check(
			"/account shows the reader, no-store",
			acct.status === 200 && acct.text.includes(`data-reader-email="${readerA}"`) && noStore(acct),
		);
		const who = await me(jarA);
		check(
			"auth/me knows the reader",
			who.status === 200 && who.user?.email === readerA && who.user?.role === 10,
			who,
		);
		const signedInPage = await request(base, "GET", "/sign-in", { jar: jarA });
		check(
			"/sign-in for a signed-in reader says so",
			signedInPage.text.includes('data-readers="signed-in"'),
		);
		const replay = await request(base, "POST", VERIFY, { json: { token: mail.token } });
		check(
			"a used link is refused (400 INVALID_TOKEN)",
			replay.status === 400 && replay.json?.error?.code === "INVALID_TOKEN",
			replay.json,
		);
		const replayForm = await request(base, "POST", VERIFY, { form: { token: mail.token } });
		check(
			"…and a form post lands on /sign-in?error=INVALID_TOKEN",
			replayForm.status === 303 && replayForm.location === "/sign-in?error=INVALID_TOKEN",
		);
		const errorPage = await request(base, "GET", "/sign-in?error=INVALID_TOKEN");
		check(
			"/sign-in explains the error",
			errorPage.text.includes('data-readers-error="INVALID_TOKEN"'),
		);
		const junk = await request(base, "POST", VERIFY, { json: { token: "not-a-token" } });
		check("a malformed token is refused", junk.status === 400);
	}

	console.log("\n# Same answer for every address");
	{
		const existing = await send(readerA);
		const fresh = await send(addr("someone-new"));
		await saveSettings(base, admin, PLUGIN, { signUp: "invite" });
		const refused = await send(addr("not-invited"));
		const staff = await send("dev@emdash.local");
		await saveSettings(base, admin, PLUGIN, { signUp: "open" });
		const bodies = [existing, fresh, refused, staff].map((r) => `${r.status} ${r.text}`);
		check(
			"existing, new, refused and staff addresses get the same response",
			new Set(bodies).size === 1,
			bodies,
		);
		const foreign = await request(base, "POST", SEND, {
			json: { email: addr("csrf") },
			headers: { origin: "https://elsewhere.example", "x-forwarded-for": freshIp() },
		});
		check(
			"a POST from another origin is refused (core CSRF check)",
			foreign.status === 403,
			foreign.status,
		);
		const bad = await send("not an address");
		check(
			"an invalid address gets 400 INVALID_EMAIL",
			bad.status === 400 && bad.json?.error?.code === "INVALID_EMAIL",
		);
		const badForm = await send("nope", { form: true });
		check(
			"…and a form post lands on /sign-in?error=INVALID_EMAIL",
			badForm.status === 303 && badForm.location === "/sign-in?error=INVALID_EMAIL",
		);
	}

	console.log("\n# Existing accounts and staff");
	{
		await clearDevEmails(base, admin);
		await send(readerA);
		const mail = await mailFor(readerA);
		check(
			"an existing reader gets a sign-in email (sign-in wording)",
			/^Sign in to/.test(mail?.subject ?? ""),
			mail?.subject,
		);
		const jar = new Jar();
		await request(base, "POST", VERIFY, { form: { token: mail.token }, jar });
		const users = await request(
			base,
			"GET",
			`/_emdash/api/admin/users?search=${encodeURIComponent(readerA)}`,
			{ bearer: admin },
		);
		check("signing in again creates no second account", users.json?.data?.items?.length === 1);
		check("the second session is the same reader", (await me(jar)).user?.email === readerA);
		await clearDevEmails(base, admin);
		await send("dev@emdash.local");
		check(
			"staff accounts get no reader link (they use the admin)",
			(await mailFor("dev@emdash.local", { expect: false })) === null,
		);
		const disabled = addr("disabled");
		await signIn(disabled);
		const row = await userRow(disabled);
		await request(base, "POST", `/_emdash/api/admin/users/${row.id}/disable`, { bearer: admin });
		await clearDevEmails(base, admin);
		await send(disabled);
		check("disabled accounts get no link", (await mailFor(disabled, { expect: false })) === null);
	}

	console.log("\n# Staff at verify: a link doesn't sign in to an account that became staff");
	{
		// Two links that create the account; the second creates it.
		const promoted = addr("promoted");
		await clearDevEmails(base, admin);
		await send(promoted);
		const first = await mailFor(promoted);
		await clearDevEmails(base, admin);
		await send(promoted);
		const second = await mailFor(promoted);
		await request(base, "POST", VERIFY, { form: { token: second?.token ?? "" } });
		// A sign-in link for the account, then an administrator promotes it to Editor.
		await clearDevEmails(base, admin);
		await send(promoted);
		const third = await mailFor(promoted);
		const row = await userRow(promoted);
		const put = await request(base, "PUT", `/_emdash/api/admin/users/${row?.id}`, {
			bearer: admin,
			json: { role: 40 },
		});
		check("an administrator promotes the reader to Editor", put.status === 200, put.status);
		const page = await request(base, "GET", `/sign-in?token=${third?.token}`);
		check(
			"the confirm page shows why instead of a button",
			page.text.includes('data-readers-error="STAFF_SIGN_IN"') &&
				!page.text.includes('data-readers="confirm"'),
		);
		const jar = new Jar();
		const v = await request(base, "POST", VERIFY, { json: { token: third?.token }, jar });
		check(
			"the reader's link is refused (403 STAFF_SIGN_IN)",
			v.status === 403 && v.json?.error?.code === "STAFF_SIGN_IN",
			{ status: v.status, body: v.json },
		);
		check("…and signs nobody in", (await me(jar)).status === 401);
		const jar2 = new Jar();
		const late = await request(base, "POST", VERIFY, {
			form: { token: first?.token ?? "" },
			jar: jar2,
		});
		check(
			"a new-account link sent before the account existed is refused too",
			late.status === 303 && late.location === "/sign-in?error=STAFF_SIGN_IN",
			{ status: late.status, location: late.location },
		);
		const admin2 = await request(base, "GET", "/_emdash/admin", { jar: jar2 });
		check(
			"…so it can't open the admin",
			(await me(jar2)).status === 401 && admin2.status !== 200,
			admin2.status,
		);
	}

	console.log("\n# The confirm page names the account");
	{
		const owner = addr("link-owner");
		await clearDevEmails(base, admin);
		await send(owner);
		const fresh = await mailFor(owner);
		const page = await request(base, "GET", `/sign-in?token=${fresh?.token}`);
		check(
			"a new-account link names the address it creates the account for",
			page.text.includes(`data-readers-email="${owner}"`) &&
				page.text.includes("create an account for <strong>") &&
				noStore(page) &&
				page.headers.get("referrer-policy") === "strict-origin",
			{ policy: page.headers.get("referrer-policy") },
		);
		// Post the confirm button as a browser would from that page: its
		// Referrer-Policy decides the Origin header (no-referrer would send "null").
		const confirmed = await request(base, "POST", VERIFY, {
			form: { token: fresh?.token ?? "" },
			headers: { origin: browserOrigin(page, base) },
		});
		check(
			"the confirm button works with the Origin a browser sends from the confirm page (303)",
			confirmed.status === 303,
			{
				status: confirmed.status,
				origin: browserOrigin(page, base),
				body: confirmed.text.slice(0, 200),
			},
		);
		// The owner sends their own sign-in link to someone already signed in as another reader.
		await clearDevEmails(base, admin);
		await send(owner);
		const forwarded = await mailFor(owner);
		const victim = await signIn(addr("link-victim"));
		const victimEmail = (await me(victim.jar)).user?.email;
		const shown = await request(base, "GET", `/sign-in?token=${forwarded?.token}`, {
			jar: victim.jar.clone(),
		});
		check(
			"an existing account's link names it, and says it replaces the reader signed in here",
			shown.text.includes(`data-readers-email="${owner}"`) &&
				shown.text.includes('data-readers="switch-account"') &&
				shown.text.includes(`<strong>${victimEmail}</strong>`) &&
				shown.text.includes(`sign in as <strong>${owner}</strong>`),
		);
		const own = await request(base, "GET", `/sign-in?token=${forwarded?.token}`);
		check(
			"…and doesn't mention a switch in a browser with nobody signed in",
			own.text.includes('data-readers="confirm"') &&
				!own.text.includes('data-readers="switch-account"'),
		);
		const junk = await request(base, "GET", `/sign-in?token=${"A".repeat(43)}`);
		check(
			"a link that doesn't work shows why, and the form to ask again",
			junk.text.includes('data-readers-error="INVALID_TOKEN"') &&
				junk.text.includes('data-readers="send"') &&
				!junk.text.includes('data-readers="confirm"'),
		);
	}

	// Each address may ask for 3 links per 15 minutes, so later sections use their own readers.
	const readerB = addr("reader-b");
	console.log("\n# Session fixation (the session ID changes at sign-in)");
	{
		const victim = await signIn(addr("reader-c"));
		const planted = victim.jar.get("astro-session");
		// Someone who knows the browser's live session ID (planted) signs in as B in it.
		const attacker = victim.jar.clone();
		const { response, jar } = await signIn(readerB, attacker);
		const fresh = jar.get("astro-session");
		check(
			"signing in issues a new session ID",
			Boolean(fresh) && fresh !== planted && response.status === 303,
			{ planted, fresh },
		);
		const old = new Jar();
		old.set("astro-session", planted);
		const oldMe = await me(old);
		check("the planted ID is no longer signed in as anyone", oldMe.status === 401, oldMe);
		check("the new ID is reader B", (await me(jar)).user?.email === readerB);
	}

	console.log("\n# Sign out");
	{
		const { jar } = await signIn(addr("reader-d"));
		const cross = await request(base, "POST", "/sign-out", {
			jar: jar.clone(),
			headers: { origin: "https://elsewhere.example" },
		});
		check("sign-out from another origin is refused", cross.status === 403, cross.status);
		check("…and the reader is still signed in", (await me(jar)).status === 200);
		const before = jar.get("astro-session");
		const out = await request(base, "POST", "/sign-out", { jar });
		check(
			"POST /sign-out redirects home (303, no-store)",
			out.status === 303 && out.location === "/" && noStore(out),
			{ status: out.status, location: out.location },
		);
		const stale = new Jar();
		stale.set("astro-session", before);
		check("the old session no longer signs anyone in", (await me(stale)).status === 401);
		check(
			"/account asks to sign in again",
			(await request(base, "GET", "/account", { jar: stale })).status === 303,
		);
	}

	console.log("\n# Reader guard (session and bearer token)");
	const readerE = addr("reader-e");
	{
		const { jar } = await signIn(readerE);
		const media = await request(base, "GET", "/_emdash/api/media", { jar: jar.clone() });
		check(
			"reader session: media API 403 READER_FORBIDDEN",
			media.status === 403 && media.json?.error?.code === "READER_FORBIDDEN",
			media.status,
		);
		const item = await request(base, "GET", "/_emdash/api/media/does-not-exist", {
			jar: jar.clone(),
		});
		check("reader session: a media item 403", item.status === 403);
		const adminPage = await request(base, "GET", "/_emdash/admin", { jar: jar.clone() });
		const adminDeep = await request(base, "GET", "/_emdash/admin/content/episodes", {
			jar: jar.clone(),
		});
		check("reader session: admin 403", adminPage.status === 403 && adminDeep.status === 403, [
			adminPage.status,
			adminDeep.status,
		]);
		const sneaky = await request(base, "GET", "/_emdash//API/media", { jar: jar.clone() });
		check(
			"reader session: odd spellings of the path are blocked too",
			sneaky.status === 403 || sneaky.status === 404,
			sneaky.status,
		);
		const content = await request(base, "GET", "/_emdash/api/content/episodes", {
			jar: jar.clone(),
		});
		check(
			"reader session: the content API (published entries) stays open",
			content.status === 200,
			content.status,
		);
		const adminMedia = await request(base, "GET", "/_emdash/api/media", { bearer: admin });
		check("admin token: media API still works", adminMedia.status === 200);
		const key = adminMedia.json?.data?.items?.[0]?.storageKey;
		if (key) {
			const file = await request(base, "GET", `/_emdash/api/media/file/${key}`, {
				jar: jar.clone(),
			});
			check(
				"reader session: media files by key stay open (pages embed them)",
				file.status === 200,
				file.status,
			);
		}

		// A Subscriber can mint a bearer token through the OAuth device flow.
		const code = await request(base, "POST", "/_emdash/api/oauth/device/code", {
			json: { client_id: "emdash-cli", scope: "content:read media:read" },
		});
		const device = code.json?.data ?? code.json;
		const approve = await request(base, "POST", "/_emdash/api/oauth/device/authorize", {
			jar: jar.clone(),
			csrf: true,
			json: { user_code: device?.user_code, action: "approve" },
		});
		const tokenResponse = await request(base, "POST", "/_emdash/api/oauth/device/token", {
			json: {
				device_code: device?.device_code,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			},
		});
		const bearer = (tokenResponse.json?.data ?? tokenResponse.json)?.access_token;
		check("a Subscriber can mint a bearer token (device flow)", Boolean(bearer), {
			code: code.status,
			approve: approve.status,
			token: tokenResponse.status,
		});
		if (bearer) {
			const scope = String((tokenResponse.json?.data ?? tokenResponse.json)?.scope ?? "");
			check(
				"the token holds reader scopes only (no admin)",
				/content:read/.test(scope) && !/\badmin\b/.test(scope),
				scope,
			);
			const bMedia = await request(base, "GET", "/_emdash/api/media", { bearer });
			check(
				"reader bearer: media API 403",
				bMedia.status === 403 && bMedia.json?.error?.code === "READER_FORBIDDEN",
				bMedia.status,
			);
			const bMcp = await request(base, "POST", "/_emdash/api/mcp", {
				bearer,
				json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
				headers: { accept: "application/json, text/event-stream" },
			});
			check("reader bearer: MCP 403", bMcp.status === 403, bMcp.status);
			const bAdmin = await request(base, "GET", "/_emdash/admin", { bearer });
			check("reader bearer: admin 403", bAdmin.status === 403, bAdmin.status);
			const bContent = await request(base, "GET", "/_emdash/api/content/episodes", { bearer });
			check("reader bearer: content API stays open", bContent.status === 200, bContent.status);
		}
	}

	console.log("\n# Sign-up policies");
	{
		// Invite only
		const invited = addr("invited");
		const uninvited = addr("uninvited");
		await saveSettings(base, admin, PLUGIN, {
			signUp: "invite",
			invitedEmails: `${invited}\nsomeone@example.test`,
		});
		await clearDevEmails(base, admin);
		await send(invited);
		await send(uninvited);
		await send(readerB);
		check("invite: an invited address gets a link", Boolean((await mailFor(invited))?.token));
		check(
			"invite: other new addresses don't",
			(await mailFor(uninvited, { expect: false })) === null,
		);
		check("invite: existing readers still do", Boolean((await mailFor(readerB))?.token));
		const signInPage = await request(base, "GET", "/sign-in");
		check(
			"invite: the form says accounts are by invitation",
			signInPage.text.includes("by invitation"),
		);
		// The policy is checked again when the link is used.
		const link = await mailFor(invited);
		await saveSettings(base, admin, PLUGIN, { invitedEmails: "someone@example.test" });
		const late = await request(base, "POST", VERIFY, { json: { token: link.token } });
		check(
			"invite: a link whose address was uninvited meanwhile is refused (403 SIGNUP_CLOSED)",
			late.status === 403 && late.json?.error?.code === "SIGNUP_CLOSED",
			late.json,
		);
		check("invite: …and no account was created", (await userRow(invited)) === null);

		// Allowed domains
		const allowed = addr("member", "allowed.test");
		const other = addr("member", "other.test");
		await saveSettings(base, admin, PLUGIN, {
			signUp: "domains",
			allowedDomains: "allowed.test, @also-allowed.test",
		});
		await clearDevEmails(base, admin);
		await send(allowed);
		await send(other);
		const allowedMail = await mailFor(allowed);
		check("domains: an address at an allowed domain gets a link", Boolean(allowedMail?.token));
		check("domains: other domains don't", (await mailFor(other, { expect: false })) === null);
		const jar = new Jar();
		const v = await request(base, "POST", VERIFY, { form: { token: allowedMail.token }, jar });
		check(
			"domains: the link creates the account",
			v.status === 303 && (await userRow(allowed))?.role === 10,
		);

		// Open
		await saveSettings(base, admin, PLUGIN, { signUp: "open" });
		const anyone = addr("anyone", "other.test");
		await clearDevEmails(base, admin);
		await send(anyone);
		check("open: any address gets a link", Boolean((await mailFor(anyone))?.token));
	}

	console.log("\n# Rate limits");
	{
		await saveSettings(base, admin, PLUGIN, { signUp: "invite", invitedEmails: "" });
		// Fixed windows: if a window boundary falls inside the burst, try once more.
		let target = addr("limited");
		let statuses = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			target = addr(`limited-${attempt}`);
			statuses = [];
			for (let i = 0; i < 4; i++) statuses.push((await send(target)).status);
			if (statuses[3] === 429) break;
		}
		check(
			"per address: 3 sends in 15 minutes, the 4th is refused",
			statuses.join(",") === "200,200,200,429",
			statuses,
		);
		const limited = await send(target);
		check(
			"…429 RATE_LIMITED with Retry-After",
			limited.json?.error?.code === "RATE_LIMITED" &&
				Number(limited.headers.get("retry-after")) > 0,
		);
		const limitedForm = await send(target, { form: true });
		check(
			"…and a form post lands on /sign-in?error=RATE_LIMITED",
			limitedForm.location === "/sign-in?error=RATE_LIMITED",
		);

		const ip = "203.0.113.7";
		const perIp = [];
		for (let i = 0; i < 21; i++) perIp.push((await send(addr(`ip-${i}`), { ip })).status);
		check(
			"per network: 20 sends an hour from one IPv4 address, then 429",
			perIp.slice(0, 20).every((s) => s === 200) && perIp[20] === 429,
			perIp.join(","),
		);
		const v6 = [];
		for (let i = 0; i < 20; i++)
			v6.push(
				(await send(addr(`v6-${i}`), { ip: `2001:db8:1:2::${(i + 1).toString(16)}` })).status,
			);
		const sameNet = await send(addr("v6-same"), { ip: "2001:db8:1:2:ffff:ffff:ffff:fffe" });
		const otherNet = await send(addr("v6-other"), { ip: "2001:db8:1:3::1" });
		check(
			"per network: IPv6 addresses in one /64 share a limit; another /64 doesn't",
			v6.every((s) => s === 200) && sameNet.status === 429 && otherNet.status === 200,
			{ v6: v6.join(","), sameNet: sameNet.status, otherNet: otherNet.status },
		);
		await saveSettings(base, admin, PLUGIN, { signUp: "open" });
	}

	console.log("\n# +tags share the per-address limit; the site-wide cap");
	{
		const tagged = [1, 2, 3, 4].map((n) => `tagged-${stamp}+${n}@example.test`);
		await clearDevEmails(base, admin);
		const statuses = [];
		for (const email of tagged) statuses.push((await send(email)).status);
		check(
			"per address: me+1@ … me+4@ count as one address (200,200,200,429)",
			statuses.join(",") === "200,200,200,429",
			statuses,
		);
		const mail = await mailFor(tagged[0]);
		check("the email goes to the exact +tag address", mail?.to === tagged[0], mail?.to);

		await saveSettings(base, admin, PLUGIN, { signInEmailsPerHour: 1 });
		const capped = await send(addr("capped"));
		check(
			"with the site's hourly cap reached: 429 SITE_RATE_LIMITED with Retry-After",
			capped.status === 429 &&
				capped.json?.error?.code === "SITE_RATE_LIMITED" &&
				Number(capped.headers.get("retry-after")) > 0,
			{ status: capped.status, body: capped.json },
		);
		const cappedForm = await send(addr("capped"), { form: true });
		check(
			"…and the form lands on /sign-in?error=SITE_RATE_LIMITED",
			cappedForm.location === "/sign-in?error=SITE_RATE_LIMITED",
			cappedForm.location,
		);
		await saveSettings(base, admin, PLUGIN, { signInEmailsPerHour: 10000 });
		check(
			"raising the cap lets sends through again",
			(await send(addr("uncapped"))).status === 200,
		);
	}

	console.log("\n# Sign-in off: the Readers plugin disabled");
	{
		const offReader = addr("off-reader");
		const outsider = addr("off-outsider");
		const { jar } = await signIn(offReader);
		await saveSettings(base, admin, PLUGIN, { signUp: "invite", invitedEmails: "" });
		// A link sent while sign-in is on, used once it's off.
		await clearDevEmails(base, admin);
		await send(offReader);
		const pending = await mailFor(offReader);
		const disabled = await request(base, "POST", `/_emdash/api/admin/plugins/${PLUGIN}/disable`, {
			bearer: admin,
			json: {},
			csrf: true,
		});
		check("an administrator disables the Readers plugin", disabled.status === 200, disabled.status);
		const page = await request(base, "GET", "/sign-in");
		check(
			"/sign-in says reader sign-in is off, with no form",
			page.text.includes('data-readers="sign-in-off"') &&
				!page.text.includes('data-readers="send"') &&
				noStore(page),
		);
		await clearDevEmails(base, admin);
		const refused = await send(outsider);
		const refusedExisting = await send(offReader);
		check(
			"sending is refused for new and existing addresses (403 SIGN_IN_OFF), not let through on the config's open policy",
			refused.status === 403 &&
				refused.json?.error?.code === "SIGN_IN_OFF" &&
				refusedExisting.status === 403,
			{ status: refused.status, body: refused.json },
		);
		const refusedForm = await send(outsider, { form: true });
		check(
			"…and the form lands on /sign-in?error=SIGN_IN_OFF",
			refusedForm.location === "/sign-in?error=SIGN_IN_OFF",
			refusedForm.location,
		);
		check("no email goes out", (await mailFor(outsider, { expect: false })) === null);
		const confirm = await request(base, "GET", `/sign-in?token=${pending?.token}`);
		check(
			"a link sent before shows that sign-in is off, not a confirm button",
			confirm.text.includes('data-readers="sign-in-off"') &&
				!confirm.text.includes('data-readers="confirm"'),
		);
		const v = await request(base, "POST", VERIFY, { json: { token: pending?.token } });
		check(
			"…and verify refuses it (403 SIGN_IN_OFF)",
			v.status === 403 && v.json?.error?.code === "SIGN_IN_OFF",
			{ status: v.status, body: v.json },
		);
		const account = await request(base, "GET", "/account", { jar: jar.clone() });
		const blocked = await request(base, "GET", "/_emdash/admin", { jar: jar.clone() });
		check(
			"a signed-in reader keeps their account page, and the guard still blocks the admin",
			account.status === 200 && blocked.status === 403,
			{ account: account.status, admin: blocked.status },
		);
		const enabled = await request(base, "POST", `/_emdash/api/admin/plugins/${PLUGIN}/enable`, {
			bearer: admin,
			json: {},
			csrf: true,
		});
		const back = new Jar();
		const later = await request(base, "POST", VERIFY, {
			form: { token: pending?.token ?? "" },
			jar: back,
		});
		check(
			"enabled again: the same link still works (it wasn't used up)",
			enabled.status === 200 && later.status === 303 && (await me(back)).user?.email === offReader,
			{ enabled: enabled.status, verify: later.status, location: later.location },
		);
		await clearDevEmails(base, admin);
		await send(outsider);
		check(
			"…and the saved policy applies again (invite-only: the outsider gets no link)",
			(await mailFor(outsider, { expect: false })) === null,
		);
		await saveSettings(base, admin, PLUGIN, { signUp: "open" });
	}

	console.log("\n# Display names");
	{
		const named = addr("named");
		await clearDevEmails(base, admin);
		await send(named);
		const mail = await mailFor(named);
		const confirm = await request(base, "GET", `/sign-in?token=${mail?.token}`);
		check(
			"a new account's confirm page asks for a display name (optional)",
			confirm.text.includes('data-readers="display-name-field"') &&
				confirm.text.includes('name="name"'),
		);
		const refused = await request(base, "POST", VERIFY, {
			form: { token: mail?.token ?? "", name: named },
		});
		check(
			"an address as the name goes back to the confirm page, the link unused",
			refused.status === 303 &&
				refused.location === `/sign-in?error=NAME_LOOKS_LIKE_EMAIL&token=${mail?.token}`,
			{ status: refused.status, location: refused.location },
		);
		const again = await request(base, "GET", refused.location ?? "/sign-in");
		check(
			"…which says why and asks again",
			again.text.includes('data-readers-error="NAME_LOOKS_LIKE_EMAIL"') &&
				again.text.includes('data-readers="display-name-field"'),
		);
		const jar = new Jar();
		const verified = await request(base, "POST", VERIFY, {
			form: { token: mail?.token ?? "", name: " Named   Reader " },
			jar,
		});
		const who = await me(jar);
		check(
			"signing in with a name creates the account under it, tidied (auth/me)",
			verified.status === 303 && who.user?.name === "Named Reader",
			who.user,
		);
		await clearDevEmails(base, admin);
		await send(named);
		const back = await mailFor(named);
		const existing = await request(base, "GET", `/sign-in?token=${back?.token}`);
		check(
			"an existing account's confirm page doesn't ask",
			existing.text.includes('data-readers="confirm"') &&
				!existing.text.includes('data-readers="display-name-field"'),
		);
		const account = await request(base, "GET", "/account", { jar: jar.clone() });
		check(
			"/account has the display name section with the name",
			account.text.includes('data-readers="display-name"') &&
				account.text.includes('value="Named Reader"'),
		);
		const changed = await request(base, "POST", "/account/name", {
			form: { name: "Renamed Reader" },
			jar: jar.clone(),
		});
		check(
			"the account page changes the name",
			changed.status === 303 &&
				changed.location === "/account?name=saved#display-name" &&
				(await me(jar)).user?.name === "Renamed Reader",
			{ status: changed.status, location: changed.location },
		);
		const foreign = await request(base, "POST", "/account/name", {
			form: { name: "Evil" },
			jar: jar.clone(),
			headers: { origin: "https://elsewhere.example" },
		});
		check(
			"…but not from another site",
			foreign.status === 403 && (await me(jar)).user?.name === "Renamed Reader",
			foreign.status,
		);
		// Posts take comments from anyone; EmDash's form posts under the account's name.
		const posts = await request(base, "GET", "/posts");
		const slug = /href="\/posts\/([^"/?#]+)"/.exec(posts.text)?.[1];
		const page = await request(base, "GET", `/posts/${slug}`, { jar: jar.clone() });
		const form = /<form[^>]*data-ec-comment-form[^>]*>/.exec(page.text)?.[0] ?? "";
		const attr = (name) => new RegExp(`\\s${name}="([^"]*)"`).exec(form)?.[1] ?? "";
		const endpoint = attr("data-endpoint");
		const comment = await request(base, "POST", endpoint || "/_emdash/api/comments/posts/x", {
			jar: jar.clone(),
			csrf: true,
			json: {
				authorName: attr("data-user-name"),
				authorEmail: attr("data-user-email"),
				body: `Named comment ${stamp}`,
			},
		});
		check(
			"the reader comments through EmDash's form under the display name",
			attr("data-user-name") === "Renamed Reader" && comment.status === 201,
			{ status: comment.status, body: comment.text.slice(0, 200) },
		);
		const nameless = addr("nameless");
		const { jar: bare } = await signIn(nameless);
		const prompt = await request(base, "GET", `/posts/${slug}`, { jar: bare.clone() });
		check(
			"a reader without a name gets the prompt instead of the form",
			prompt.text.includes('data-readers="display-name-prompt"') &&
				!prompt.text.includes("data-ec-comment-form"),
		);
		// What EmDash's form would send for them: no authorName (P76).
		const stock = await request(base, "POST", endpoint || "/_emdash/api/comments/posts/x", {
			jar: bare.clone(),
			csrf: true,
			json: { authorEmail: nameless, body: `Nameless comment ${stamp}` },
		});
		check(
			"EmDash still refuses a nameless reader's comment from its form (400)",
			stock.status === 400,
			{ status: stock.status, body: stock.text.slice(0, 200) },
		);
		// What the anonymous form (a cached copy) sends: the typed name, the account's address.
		const typed = await request(base, "POST", endpoint || "/_emdash/api/comments/posts/x", {
			jar: bare.clone(),
			csrf: true,
			json: { authorName: "Typed Name", authorEmail: "typed@example.test", body: `Typed ${stamp}` },
		});
		const stored = [];
		for (const status of ["pending", "approved"]) {
			const r = await request(
				base,
				"GET",
				`/_emdash/api/admin/comments?status=${status}&search=${encodeURIComponent(`Typed ${stamp}`)}`,
				{ bearer: admin },
			);
			stored.push(...(r.json?.data?.items ?? []));
		}
		check(
			"a nameless reader posting through the anonymous form gets the typed name and the account's address",
			typed.status === 201 &&
				stored[0]?.authorName === "Typed Name" &&
				stored[0]?.authorEmail === nameless &&
				Boolean(stored[0]?.authorUserId),
			{ status: typed.status, stored: stored.map((c) => [c.authorName, c.authorEmail]) },
		);
	}

	if (process.env.E2E_SKIP_TURNSTILE) {
		console.log("\n# Turnstile: skipped (E2E_SKIP_TURNSTILE)");
	} else {
		console.log("\n# Turnstile (Cloudflare's published test keys)");
		await saveSettings(base, admin, PLUGIN, {
			turnstileSiteKey: "1x00000000000000000000AA",
			turnstileSecretKey: "1x0000000000000000000000000000000AA",
		});
		const page = await request(base, "GET", "/sign-in");
		check(
			"the form shows the Turnstile widget",
			page.text.includes('data-sitekey="1x00000000000000000000AA"') &&
				page.text.includes("challenges.cloudflare.com/turnstile/v0/api.js"),
		);
		const missing = await send(addr("ts-missing"));
		check(
			"without a Turnstile token: 400 TURNSTILE_FAILED",
			missing.status === 400 && missing.json?.error?.code === "TURNSTILE_FAILED",
			missing.json,
		);
		const passing = await send(addr("ts-pass"), {
			extra: { "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" },
		});
		check(
			"with the test token and the always-pass secret: accepted",
			passing.status === 200,
			passing.json,
		);
		await saveSettings(base, admin, PLUGIN, {
			turnstileSecretKey: "2x0000000000000000000000000000000AA",
		});
		const failing = await send(addr("ts-fail"), {
			extra: { "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" },
		});
		check(
			"with the always-fail secret: 400 TURNSTILE_FAILED",
			failing.status === 400,
			failing.json,
		);
		await saveSettings(base, admin, PLUGIN, { turnstileSiteKey: "", turnstileSecretKey: "" });
		const off = await request(base, "GET", "/sign-in");
		check("clearing the keys removes the widget", !off.text.includes("cf-turnstile"));
	}
} catch (error) {
	check("e2e run", false, error?.stack ?? String(error));
} finally {
	if (server && !cli.keep) server.stop();
}

const { passed, failed } = summary();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
