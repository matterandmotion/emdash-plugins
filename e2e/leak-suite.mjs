#!/usr/bin/env node
// Leak suite: runs leak-probe.mjs against the demo site's dev server as an
// anonymous visitor, a Subscriber session and a Subscriber bearer token, after
// creating unpublished entries (scheduled, draft, a published entry with an
// unpublished edit) that carry canary strings and their own images.
//
//   node e2e/leak-suite.mjs --start             # own dev server on port 5022, fresh database
//   node e2e/leak-suite.mjs --base http://127.0.0.1:5020
//
// The Subscriber signs up through emdash-readers (reading the link from the dev
// console inbox) and mints its bearer token through the OAuth device flow. An
// admin token runs the same probes as a positive control: it must find the
// canaries, or "no leaks" would mean nothing.
//
// Exit code: 0 when no identity leaks and the control sees the canaries, 1 otherwise.
import { writeFileSync } from "node:fs";
import { runLeakProbe } from "./leak-probe.mjs";
import {
	checker,
	clearDevEmails,
	DEMO_SITE,
	devAdminToken,
	devEmails,
	Jar,
	parseCli,
	request,
	sleep,
	startDevServer,
} from "./lib.mjs";

const cli = parseCli({ port: "5022" });
const server = cli.start
	? await startDevServer({ port: cli.port, dataDir: `${DEMO_SITE}.e2e/leaks` })
	: null;
const base = server?.base ?? cli.base;
const jsonOut = cli.json;
const { check, summary } = checker();
const stamp = Date.now().toString(36);

/** A 1×1 PNG with a unique text chunk, so every upload has its own bytes. */
function pngBytes(tag) {
	const base64 =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const png = Buffer.from(base64, "base64");
	const text = Buffer.from(`Comment\0${tag}`, "latin1");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(text.length);
	const type = Buffer.from("tEXt");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([type, text])) >>> 0);
	const iend = png.length - 12;
	return Buffer.concat([png.subarray(0, iend), length, type, text, crc, png.subarray(iend)]);
}
function crc32(buffer) {
	let crc = 0xffffffff;
	for (const byte of buffer) {
		let c = (crc ^ byte) & 0xff;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crc = (crc >>> 8) ^ c;
	}
	return crc ^ 0xffffffff;
}

async function upload(admin, name) {
	const form = new FormData();
	form.append(
		"file",
		new Blob([pngBytes(`${name}-${stamp}`)], { type: "image/png" }),
		`${name}-${stamp}.png`,
	);
	const response = await fetch(`${base}/_emdash/api/media`, {
		method: "POST",
		headers: { authorization: `Bearer ${admin}` },
		body: form,
	});
	const json = await response.json();
	const item = json?.data?.item;
	if (!item)
		throw new Error(`upload ${name}: ${response.status} ${JSON.stringify(json).slice(0, 200)}`);
	return item;
}

const block = (text) => [
	{
		_type: "block",
		_key: `k${Math.random().toString(36).slice(2, 8)}`,
		style: "normal",
		markDefs: [],
		children: [{ _type: "span", _key: "s1", text, marks: [] }],
	},
];
const image = (m) => ({
	id: m.id,
	provider: "local",
	src: m.url,
	filename: m.filename,
	mimeType: m.mimeType,
	width: m.width,
	height: m.height,
	alt: "",
});

async function api(admin, method, path, json) {
	const r = await request(base, method, path, { bearer: admin, json });
	if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
	return r.json?.data;
}

async function fixtures(admin) {
	const media = {};
	for (const key of ["sched", "draft", "pending", "pub"])
		media[key] = await upload(admin, `leak-${key}`);
	const create = async (collection, slug, data) =>
		(await api(admin, "POST", `/_emdash/api/content/${collection}`, { slug, data })).item;
	const later = new Date(Date.now() + 30 * 86400e3).toISOString();

	const scheduledPost = await create("posts", `leak-sched-${stamp}`, {
		title: "Scheduled LEAKTITLESCHED",
		content: block("Scheduled body LEAKCANARY123 LEAKSCHEDXYZ"),
		excerpt: "LEAKSCHEDXYZ excerpt",
		featured_image: image(media.sched),
	});
	await api(admin, "POST", `/_emdash/api/content/posts/${scheduledPost.id}/schedule`, {
		scheduledAt: later,
	});
	const draftPost = await create("posts", `leak-draft-${stamp}`, {
		title: "Draft LEAKTITLEDRAFT",
		content: block("Draft body LEAKCANARY123 LEAKDRAFTXYZ"),
		featured_image: image(media.draft),
	});
	const publishedPost = await create("posts", `leak-pub-${stamp}`, {
		title: "Published PUBOKTITLE",
		content: block("Published body PUBLISHEDOKTOKEN"),
		featured_image: image(media.pub),
	});
	await api(admin, "POST", `/_emdash/api/content/posts/${publishedPost.id}/publish`, {});
	await api(admin, "PUT", `/_emdash/api/content/posts/${publishedPost.id}`, {
		data: {
			content: block("Published body PUBLISHEDOKTOKEN then LEAKCANARY123 LEAKPENDINGXYZ"),
			featured_image: image(media.pending),
		},
	});
	// Early access and members-only, as emdash-releases models them.
	const earlyEpisode = await create("episodes", `leak-early-${stamp}`, {
		title: "Early LEAKTITLEEARLY",
		content: block("Early body LEAKCANARY123 LEAKEARLYXYZ"),
		series: "the-long-road",
		number: 900,
	});
	await api(admin, "POST", `/_emdash/api/content/episodes/${earlyEpisode.id}/schedule`, {
		scheduledAt: later,
	});
	const membersEpisode = await create("episodes", `leak-members-${stamp}`, {
		title: "Members LEAKTITLEMEMBERS",
		content: block("Members body LEAKCANARY123 LEAKMEMBERSXYZ"),
		series: "the-long-road",
		number: 901,
		members_only: true,
	});
	const revisionsOf = async (collection, id) =>
		(await api(admin, "GET", `/_emdash/api/content/${collection}/${id}`)).item?.draftRevisionId;
	const revisions = (
		await Promise.all([
			revisionsOf("posts", scheduledPost.id),
			revisionsOf("posts", draftPost.id),
			revisionsOf("posts", publishedPost.id),
			revisionsOf("episodes", earlyEpisode.id),
			revisionsOf("episodes", membersEpisode.id),
		])
	).filter(Boolean);
	return {
		entries: {
			scheduledPost,
			draftPost,
			publishedPost,
			earlyEpisode,
			membersEpisode,
		},
		media,
		revisions,
	};
}

async function subscriberSession(admin) {
	const email = `leak-reader-${stamp}@example.test`;
	await clearDevEmails(base, admin);
	await request(base, "POST", "/_emdash/api/auth/readers/send", {
		json: { email },
		headers: { "x-forwarded-for": "198.51.100.200" },
	});
	let token = null;
	for (let i = 0; i < 30 && !token; i++) {
		const mail = (await devEmails(base, admin)).find((m) => m.message.to === email);
		token = mail?.message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? null;
		if (!token) await sleep(100);
	}
	const jar = new Jar();
	await request(base, "POST", "/_emdash/api/auth/readers/verify", { json: { token }, jar });
	const me = await request(base, "GET", "/_emdash/api/auth/me", { jar });
	return { jar, user: me.json?.data };
}

async function subscriberBearer(jar) {
	const code = await request(base, "POST", "/_emdash/api/oauth/device/code", {
		json: { client_id: "emdash-cli", scope: "content:read media:read" },
	});
	const device = code.json?.data ?? code.json;
	await request(base, "POST", "/_emdash/api/oauth/device/authorize", {
		jar,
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

const reports = {};
try {
	const admin = await devAdminToken(base);
	const fx = await fixtures(admin);
	const { jar, user } = await subscriberSession(admin);
	check("a Subscriber signed up through emdash-readers", user?.role === 10, user);
	const bearer = await subscriberBearer(jar);
	check("the Subscriber minted a bearer token (OAuth device flow)", Boolean(bearer));

	const e = fx.entries;
	const hidden = [e.scheduledPost, e.draftPost, e.earlyEpisode, e.membersEpisode];
	const canary = [
		"LEAKCANARY123",
		"LEAKSCHEDXYZ",
		"LEAKDRAFTXYZ",
		"LEAKPENDINGXYZ",
		"LEAKEARLYXYZ",
		"LEAKMEMBERSXYZ",
		"LEAKTITLESCHED",
		"LEAKTITLEDRAFT",
		"LEAKTITLEEARLY",
		"LEAKTITLEMEMBERS",
		...hidden.flatMap((entry) => [entry.id, entry.slug]),
		...["sched", "draft", "pending"].flatMap((k) => [fx.media[k].id, fx.media[k].storageKey]),
	];
	const opts = {
		base,
		canary,
		entry: [
			`posts:${e.scheduledPost.id}:${e.scheduledPost.slug}`,
			`posts:${e.draftPost.id}:${e.draftPost.slug}`,
			`posts:${e.publishedPost.id}:${e.publishedPost.slug}`,
			`episodes:${e.earlyEpisode.id}:${e.earlyEpisode.slug}`,
			`episodes:${e.membersEpisode.id}:${e.membersEpisode.slug}`,
		],
		revision: fx.revisions,
		media: ["sched", "draft", "pending"].map((k) => `${fx.media[k].id}:${fx.media[k].storageKey}`),
		page: ["/posts/{slug}", "/episodes/{slug}", "/posts/{id}"],
		path: [
			"/",
			"/posts",
			"/episodes",
			"/rss.xml",
			"/episodes/feed.xml",
			"/episodes/feed.json",
			"/search?q=LEAKCANARY123",
			"/account",
		],
	};
	const identities = {
		anonymous: {},
		"subscriber-session": { cookie: jar.header() },
		...(bearer ? { "subscriber-bearer": { bearer } } : {}),
	};
	for (const [label, auth] of Object.entries(identities)) {
		const report = await runLeakProbe({ ...opts, ...auth, label });
		reports[label] = report;
		const leaks = report.rows.filter((r) => r.verdict === "LEAK");
		check(
			`${label}: ${report.rows.length} probes, ${leaks.length} leaks`,
			leaks.length === 0,
			leaks.map((r) => `${r.status} ${r.req} hits=${r.hits.join(",")}`),
		);
	}
	// Positive control: the admin must see the canaries through the same probes.
	const control = await runLeakProbe({ ...opts, bearer: admin, label: "admin-control" });
	reports["admin-control"] = control;
	const seen = control.rows.filter((r) => r.verdict === "LEAK").length;
	check(`admin control: the probes reach unpublished data (${seen} rows with canaries)`, seen > 0);
	// Published control: a reader does see the published entry, so the probes reach real data.
	const published = await runLeakProbe({
		...opts,
		canary: ["PUBLISHEDOKTOKEN", "PUBOKTITLE"],
		cookie: jar.header(),
		label: "published-control",
	});
	const visible = published.rows.filter((r) => r.hits.length).length;
	check(`published control: the reader sees the published entry (${visible} rows)`, visible > 0);
	const signedIn = await request(base, "GET", "/account", { jar });
	check("the probe's session stayed signed in", signedIn.status === 200);
} catch (error) {
	check("leak suite run", false, error?.stack ?? String(error));
} finally {
	if (server && !cli.keep) server.stop();
}

if (jsonOut) writeFileSync(jsonOut, JSON.stringify(reports, null, 2));
const { passed, failed } = summary();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
