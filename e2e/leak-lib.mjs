// The leak suite's runner: starts a built site, makes the identities, runs the
// probes (leak-probe.mjs) as each of them, and checks the controls. Each
// repo's leak-suite.mjs gives it a site profile: its pages, feeds and the
// content fixtures.
//
// Shared by emdash-plugins and emdash-webcomic-kit (both e2e/leak-lib.mjs):
// keep the two copies identical.
//
// Local mode (`--start`, or `--base` on localhost with `--database`) runs the
// site's Node build, which has no dev bypass and no email (P24), so the
// identities are made in the database, test-only:
// - `users` and `_emdash_api_tokens`: an administrator with an API token;
// - `_plugin_storage`, plugin `auth:readers`, collection `tokens`: a sign-in
//   token per reader (stored hashed, as emdash-readers stores its own), which
//   the suite then redeems at emdash-readers' verify route, so the Subscriber
//   account and its session come from the plugin's own code;
// - `_plugin_storage`, plugin `mm-payments`, collections `customers` and
//   `grants`: the supporter's membership, shaped as the plugin stores a
//   Patreon membership (the tier itself is saved through `tiers/save`).
// Bearer tokens come from EmDash's OAuth device flow, approved with each
// reader's session, as a reader would mint one. The content goes through the
// REST API with the admin token, so EmDash's and the plugins' hooks run.
//
// Remote mode (`--remote --base https://…`) writes nothing: the identities
// come from environment variables and the content from a fixture file (see
// the README). With `--mint-tokens` it mints bearer tokens from the readers'
// sessions (device flow) and revokes them at the end.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	apiProbes,
	cacheState,
	GROUPS,
	mcpProbes,
	runProbes,
	SUPPORTER_GROUPS,
	searchProbes,
} from "./leak-probe.mjs";

export const DAY = 86_400_000;

/** Environment variables remote mode reads. Values are never printed. */
export const ENV = {
	readerCookie: "LEAK_READER_COOKIE",
	readerToken: "LEAK_READER_TOKEN",
	supporterCookie: "LEAK_SUPPORTER_COOKIE",
	supporterToken: "LEAK_SUPPORTER_TOKEN",
	adminToken: "LEAK_ADMIN_TOKEN",
	supporterFeed: "LEAK_SUPPORTER_FEED_URL",
};

const HELP = `Options:
  --start              start the site's Node build (dist/) on a fresh database
  --base <url>         a site that is already running
  --database <path>    its SQLite database (local fixtures need it)
  --port <n>           port for --start
  --data-dir <dir>     EMDASH_DATA_DIR the site was built with (default .smoke)
  --remote             remote mode: no fixtures; see the README
  --fixture <file>     remote mode: the entries and canaries (JSON)
  --mint-tokens        remote mode: mint bearer tokens from the cookies, revoke them after
  --delay <ms>         pause between requests (remote runs)
  --json <file>        write every probe row (secrets redacted)
  --keep               leave a started server running
  --verbose            print every row`;

export function parseCli(argv = process.argv.slice(2)) {
	const o = {
		start: false,
		base: null,
		database: null,
		port: null,
		dataDir: ".smoke",
		remote: false,
		fixture: null,
		mintTokens: false,
		delay: 0,
		json: null,
		keep: false,
		verbose: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--start") o.start = true;
		else if (arg === "--remote") o.remote = true;
		else if (arg === "--mint-tokens") o.mintTokens = true;
		else if (arg === "--keep") o.keep = true;
		else if (arg === "--verbose") o.verbose = true;
		else if (arg === "--base") o.base = argv[++i];
		else if (arg === "--database") o.database = argv[++i];
		else if (arg === "--port") o.port = argv[++i];
		else if (arg === "--data-dir") o.dataDir = argv[++i];
		else if (arg === "--fixture") o.fixture = argv[++i];
		else if (arg === "--delay") o.delay = Number(argv[++i]) || 0;
		else if (arg === "--json") o.json = argv[++i];
		else if (arg === "--help" || arg === "-h") {
			console.log(HELP);
			process.exit(0);
		} else throw new Error(`Unknown option ${arg}\n${HELP}`);
	}
	return o;
}

// ---------------------------------------------------------------------------
// Secrets: every cookie, token and feed URL is registered here, and every line
// printed or written goes through redact().

const secrets = new Set();

export function secret(value) {
	if (typeof value === "string" && value.length >= 6) {
		secrets.add(value);
		const at = value.indexOf("=");
		if (at > 0 && value.length - at > 6) secrets.add(value.slice(at + 1));
	}
	return value;
}

export function redact(text) {
	let out = String(text);
	for (const value of secrets) {
		for (const form of new Set([value, encodeURIComponent(value)]))
			out = out.split(form).join("[redacted]");
	}
	return out;
}

const print = (line = "") => console.log(redact(line));

/** Check runner: prints each result (redacted) and keeps them for the report. */
function reporter() {
	const results = [];
	const check = (label, ok, detail) => {
		results.push({ label, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
		print(`${ok ? "ok  " : "FAIL"} ${label}`);
		if (!ok && detail !== undefined)
			for (const line of (Array.isArray(detail) ? detail : [detail]).slice(0, 20))
				print(`     ${typeof line === "string" ? line : JSON.stringify(line)}`);
		return Boolean(ok);
	};
	const skipped = [];
	const skip = (label, why) => {
		skipped.push({ label, why });
		print(`skip ${label}: ${why}`);
	};
	return { check, skip, results, skipped };
}

// ---------------------------------------------------------------------------
// HTTP

/** A cookie jar for one browser. */
export class Jar {
	#cookies = new Map();
	update(response) {
		for (const line of response.headers.getSetCookie?.() ?? []) {
			const [pair, ...attrs] = line.split(";");
			const at = pair.indexOf("=");
			const name = pair.slice(0, at).trim();
			const value = pair.slice(at + 1).trim();
			const expired = attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim()));
			if (expired || value === "deleted") this.#cookies.delete(name);
			else this.#cookies.set(name, secret(value));
		}
	}
	header() {
		return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}
}

/** One request: `{ status, headers, text, json, location }`. */
export async function request(base, method, path, opts = {}) {
	const headers = { ...(opts.headers ?? {}) };
	const cookie = opts.cookie ?? opts.jar?.header();
	if (cookie) headers.cookie = cookie;
	if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
	let body;
	if (opts.json !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(opts.json);
	} else if (opts.form) body = opts.form;
	if (method !== "GET" && method !== "HEAD") {
		headers.origin ??= base;
		headers["x-emdash-request"] = "1";
	}
	const response = await fetch(base + path, { method, headers, body, redirect: "manual" });
	opts.jar?.update(response);
	const text = await response.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {}
	return {
		status: response.status,
		headers: response.headers,
		text,
		json,
		location: response.headers.get("location"),
	};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLocal(base) {
	try {
		return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(base).hostname);
	} catch {
		return false;
	}
}

/** Adds `name=value` to a path's query. */
export function withQuery(path, name, value) {
	return `${path}${path.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(value)}`;
}

// ---------------------------------------------------------------------------
// The built site

/**
 * Starts `<siteDir>/dist/server/entry.mjs` in `<siteDir>/.e2e/leaks`, so its
 * database (`<dataDir>/data.db`, relative to the working directory as the
 * build baked it in) is fresh and apart from the smoke test's.
 */
export async function startBuiltServer({ siteDir, port, dataDir }) {
	const entry = join(siteDir, "dist/server/entry.mjs");
	if (!existsSync(entry))
		throw new Error(
			`No build at ${entry}. Run \`pnpm smoke\` first: it builds the site with EMDASH_DATA_DIR=.smoke.`,
		);
	const work = join(siteDir, ".e2e/leaks");
	rmSync(work, { recursive: true, force: true });
	mkdirSync(join(work, dataDir), { recursive: true });
	const base = `http://127.0.0.1:${port}`;
	const child = spawn(process.execPath, [entry], {
		cwd: work,
		env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), EMDASH_SITE_URL: base },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	for (let i = 0; ; i++) {
		try {
			await fetch(`${base}/`);
			break;
		} catch {
			if (i > 120 || child.exitCode !== null) throw new Error(`server did not start:\n${output}`);
			await sleep(250);
		}
	}
	return {
		base,
		databasePath: join(work, dataDir, "data.db"),
		output: () => output,
		stop: () => child.kill(),
	};
}

/** Runs the setup wizard's seed step (sample content included), as the smoke test does. */
export async function runSetupSeed(base, setup) {
	await fetch(`${base}/`);
	for (let i = 0; i < 10; i++) {
		const r = await request(base, "POST", "/_emdash/api/setup", {
			json: { ...setup, includeContent: true },
		});
		if (r.status !== 200) throw new Error(`setup failed (${r.status}): ${r.text.slice(0, 300)}`);
		if (r.json?.data?.seedComplete !== false) return;
	}
	throw new Error("setup seed did not complete in 10 requests");
}

export async function openDatabase(path) {
	if (!existsSync(path)) throw new Error(`No database at ${path}`);
	// node:sqlite warns that it's experimental; the warning isn't useful here.
	const emitWarning = process.emitWarning;
	process.emitWarning = (warning, ...rest) =>
		String(warning).includes("SQLite") ? undefined : emitWarning.call(process, warning, ...rest);
	const { DatabaseSync } = await import("node:sqlite").finally(() => {
		process.emitWarning = emitWarning;
	});
	const db = new DatabaseSync(path);
	db.exec("PRAGMA busy_timeout = 5000");
	return db;
}

/** An administrator with an API token (tables `users`, `_emdash_api_tokens`). */
export async function createAdmin(
	db,
	stamp,
	scopes = ["admin", "mcp:tools", "content:read", "content:write", "media:read"],
) {
	const { generatePrefixedToken } = await import("@emdash-cms/auth");
	const id = `leak-admin-${stamp}`;
	db.prepare(
		"INSERT INTO users (id, email, name, role, email_verified) VALUES (?, ?, ?, 50, 1)",
	).run(id, `${id}@example.test`, "Leak suite admin");
	const { raw, hash, prefix } = generatePrefixedToken("ec_pat_");
	db.prepare(
		"INSERT INTO _emdash_api_tokens (id, name, token_hash, prefix, user_id, scopes) VALUES (?, ?, ?, ?, ?, ?)",
	).run(`${id}-token`, "leak suite", hash, prefix, id, JSON.stringify(scopes));
	return secret(raw);
}

/**
 * Signs a reader in through emdash-readers: stores a sign-in token as the
 * plugin would after emailing a link, then redeems it at the verify route,
 * which creates the Subscriber and starts the session.
 */
export async function signInReader(base, db, email) {
	const token = randomBytes(32).toString("base64url");
	const now = Date.now();
	db.prepare(
		"INSERT INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('auth:readers', 'tokens', ?, ?)",
	).run(
		createHash("sha256").update(token).digest("hex"),
		JSON.stringify({ email, userId: null, next: null, createdAt: now, expiresAt: now + 600_000 }),
	);
	const jar = new Jar();
	const r = await request(base, "POST", "/_emdash/api/auth/readers/verify", {
		json: { token },
		jar,
	});
	const user = r.json?.data?.user;
	if (!user) throw new Error(`readers/verify failed (${r.status}): ${r.text.slice(0, 300)}`);
	return { jar, cookie: secret(jar.header()), user };
}

/** A bearer token for a signed-in reader, through EmDash's OAuth device flow. */
export async function mintBearer(base, cookie) {
	const code = await request(base, "POST", "/_emdash/api/oauth/device/code", {
		json: { client_id: "emdash-cli", scope: "content:read media:read mcp:tools" },
	});
	const device = code.json?.data ?? code.json;
	const approve = await request(base, "POST", "/_emdash/api/oauth/device/authorize", {
		cookie,
		json: { user_code: device?.user_code, action: "approve" },
	});
	const token = await request(base, "POST", "/_emdash/api/oauth/device/token", {
		json: {
			device_code: device?.device_code,
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		},
	});
	const data = token.json?.data ?? token.json;
	if (!data?.access_token)
		throw new Error(
			`device flow failed: code ${code.status}, approve ${approve.status}, token ${token.status}`,
		);
	return {
		bearer: secret(data.access_token),
		refresh: secret(data.refresh_token ?? null),
		scope: data.scope ?? "",
	};
}

/** Revokes a minted token: the refresh token takes its access tokens with it. */
async function revokeBearer(base, { bearer, refresh }) {
	await request(base, "POST", "/_emdash/api/oauth/token/revoke", {
		json: { token: refresh ?? bearer },
	});
}

/**
 * Makes `user` a supporter: saves the tier through emdash-payments' own
 * `tiers/save` route, then writes a Patreon-shaped customer and active
 * membership into the plugin's storage.
 */
export async function grantSupporter(base, db, admin, user, tier, stamp) {
	// Patreon tier IDs are numeric.
	const patreonTier = String(900_000_000 + (Date.now() % 100_000_000));
	const saved = await request(base, "POST", "/_emdash/api/plugins/mm-payments/tiers/save", {
		bearer: admin,
		json: { slug: tier, name: "Supporter", rank: 1, patreonTiers: [patreonTier] },
	});
	if (saved.json?.data?.ok !== true)
		throw new Error(`tiers/save failed (${saved.status}): ${saved.text.slice(0, 300)}`);
	const at = new Date().toISOString();
	const until = new Date(Date.now() + 30 * DAY).toISOString();
	const customer = `patreon:leak-${stamp}`;
	const put = db.prepare(
		"INSERT OR REPLACE INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('mm-payments', ?, ?, ?)",
	);
	put.run(
		"customers",
		customer,
		JSON.stringify({
			provider: "patreon",
			providerId: `leak-${stamp}`,
			email: user.email,
			userId: user.id,
			createdAt: at,
			updatedAt: at,
		}),
	);
	put.run(
		"grants",
		`patreon:leak-member-${stamp}`,
		JSON.stringify({
			provider: "patreon",
			kind: "membership",
			sourceId: `leak-member-${stamp}`,
			customer,
			refs: [`patreon:${patreonTier}`],
			status: "active",
			providerStatus: "active_patron",
			validUntil: until,
			periodEnd: until,
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: Date.now(),
			createdAt: at,
			updatedAt: at,
		}),
	);
}

/** The reader's tiers, from emdash-payments' `access/me` (a session route). */
async function tiersOf(base, cookie) {
	const r = await request(base, "POST", "/_emdash/api/plugins/mm-payments/access/me", {
		cookie,
		json: {},
	});
	return (r.json?.data?.tiers ?? []).map((t) => t.slug);
}

/** Uploads `bytes` as `filename` with `alt`, as the admin. Returns the media item. */
export async function upload(base, admin, { bytes, filename, alt, type = "image/png" }) {
	const form = new FormData();
	form.append("file", new Blob([bytes], { type }), filename);
	if (alt) form.append("alt", alt);
	const r = await request(base, "POST", "/_emdash/api/media", { bearer: admin, form });
	const item = r.json?.data?.item;
	if (!item) throw new Error(`upload ${filename}: ${r.status} ${r.text.slice(0, 300)}`);
	return item;
}

/** A 1×1 PNG with a unique text chunk, so every upload has its own bytes. */
export function pngBytes(tag) {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	);
	const text = Buffer.from(`Comment\0${tag}`, "latin1");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(text.length);
	const type = Buffer.from("tEXt");
	let crc = 0xffffffff;
	for (const byte of Buffer.concat([type, text])) {
		let c = (crc ^ byte) & 0xff;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crc = (crc >>> 8) ^ c;
	}
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
	const iend = png.length - 12;
	return Buffer.concat([png.subarray(0, iend), length, type, text, checksum, png.subarray(iend)]);
}

/** Portable Text: one paragraph. */
export const block = (text) => ({
	_type: "block",
	_key: `k${randomBytes(4).toString("hex")}`,
	style: "normal",
	markDefs: [],
	children: [{ _type: "span", _key: "s1", text, marks: [] }],
});

/** An admin REST call; throws on an error status. Returns `data`. */
export function adminApi(base, admin) {
	return async (method, path, json) => {
		const r = await request(base, method, `/_emdash/api/${path}`, { bearer: admin, json });
		if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
		return r.json?.data;
	};
}

// ---------------------------------------------------------------------------
// Remote inputs

/** Media IDs found in an entry's fields (image values carry `id` and `provider`). */
function mediaIdsIn(value, found = new Set()) {
	if (Array.isArray(value)) for (const item of value) mediaIdsIn(item, found);
	else if (value && typeof value === "object") {
		if (typeof value.id === "string" && typeof value.provider === "string") found.add(value.id);
		if (value.asset && typeof value.asset._ref === "string") found.add(value.asset._ref);
		for (const item of Object.values(value)) mediaIdsIn(item, found);
	}
	return found;
}

const EXPECTED_STATUS = {
	early: "scheduled",
	later: "scheduled",
	scheduled: "scheduled",
	members: "draft",
	draft: "draft",
	pending: "published",
};

/**
 * Remote mode's content: the fixture file's entries and canaries. With an
 * admin token, each entry is read (GET only) for its ID, draft revision and
 * media, which become canaries too.
 */
async function remoteFixture(base, file, admin, check, skip) {
	const input = JSON.parse(readFileSync(file, "utf8"));
	const fx = { entries: [], media: [], canaries: [], published: input.published ?? null };
	for (const e of input.entries ?? []) {
		if (!GROUPS.includes(e.group))
			throw new Error(`fixture entry ${e.slug}: unknown group ${e.group}`);
		const entry = {
			collection: e.collection,
			slug: e.slug,
			series: e.series ?? null,
			group: e.group,
		};
		for (const value of e.canaries ?? []) fx.canaries.push({ value, group: e.group });
		if (admin) {
			const r = await request(base, "GET", `/_emdash/api/content/${e.collection}/${e.slug}`, {
				bearer: admin,
			});
			const item = r.json?.data?.item;
			if (
				!check(
					`fixture: ${e.collection}/${e.slug} is ${EXPECTED_STATUS[e.group]}`,
					item?.status === EXPECTED_STATUS[e.group],
					{ status: r.status, entry: item?.status ?? null },
				)
			)
				continue;
			entry.id = item.id;
			entry.revisionId = item.draftRevisionId ?? null;
			let data = item.data ?? {};
			if (entry.revisionId) {
				const rev = await request(base, "GET", `/_emdash/api/revisions/${entry.revisionId}`, {
					bearer: admin,
				});
				data = { ...data, ...(rev.json?.data?.item?.data ?? rev.json?.data?.data ?? {}) };
			}
			for (const id of mediaIdsIn(data)) {
				const m = await request(base, "GET", `/_emdash/api/media/${id}`, { bearer: admin });
				const media = m.json?.data?.item;
				if (media) fx.media.push({ ...media, group: e.group });
			}
		}
		fx.entries.push(entry);
	}
	if (!admin)
		skip(
			"ID, revision and media probes",
			`no ${ENV.adminToken}: only slugs and the given canaries are probed`,
		);
	return fx;
}

// ---------------------------------------------------------------------------
// The suite

/**
 * Canaries for the hidden entries and media: the profile's text canaries plus
 * each entry's ID, slug and draft revision, and each image's ID, storage key
 * and file name. The `pending` entry is published, so its own slug and ID
 * aren't secret.
 */
function allCanaries(fx) {
	const list = [...fx.canaries];
	for (const e of fx.entries) {
		if (e.group !== "pending")
			for (const v of [e.id, e.slug]) if (v) list.push({ value: v, group: e.group });
		if (e.revisionId) list.push({ value: e.revisionId, group: e.group });
	}
	for (const m of fx.media)
		for (const v of [m.id, m.storageKey, m.filename])
			if (v) list.push({ value: v, group: m.group });
	const seen = new Set();
	return list.filter((c) => c.value.length >= 6 && !seen.has(c.value) && seen.add(c.value));
}

const leaksOf = (rows) => rows.filter((r) => r.verdict === "LEAK");
const describe = (r) =>
	`${r.status} ${r.req} [${r.surface}] hits=${r.hits.join(",")}${r.cache ? ` cache=${r.cache}` : ""}`;

/**
 * Fetches `path` and reports the canaries in it (body and Location), except
 * those the path itself carries, and its cache state.
 */
async function look(base, path, canaries, auth = {}) {
	const r = await request(base, "GET", path, auth);
	const hay = `${r.text}\n${r.location ?? ""}`;
	const hits = canaries.filter((c) => hay.includes(c.value) && !path.includes(c.value));
	return { ...r, hits, cache: cacheState(r.headers) };
}

/**
 * Runs the suite for `profile` (see leak-suite.mjs) and exits: 0 when every
 * check passes (no leaks, every control sees its canaries), 1 otherwise.
 */
export async function runLeakSuite(profile) {
	const cli = parseCli();
	const t0 = Date.now();
	const stamp = Date.now().toString(36).toUpperCase();
	const { check, skip, results, skipped } = reporter();
	const rows = [];
	const minted = [];
	let server = null;
	let base = (cli.base ?? `http://127.0.0.1:${cli.port ?? profile.port}`).replace(/\/+$/, "");
	try {
		// The target.
		if (cli.remote) {
			if (!cli.base) throw new Error("--remote needs --base <url>");
			if (!cli.fixture) throw new Error("--remote needs --fixture <file> (see the README)");
			// Keep the site's address out of the output and the JSON file too.
			if (!isLocal(base)) {
				secret(new URL(base).origin);
				secret(new URL(base).host);
			}
		} else if (cli.start) {
			server = await startBuiltServer({
				siteDir: profile.siteDir,
				port: cli.port ?? profile.port,
				dataDir: cli.dataDir,
			});
			base = server.base;
			await runSetupSeed(base, profile.setup);
		} else if (!isLocal(base)) {
			throw new Error("Local mode writes fixtures: --base must be localhost, or pass --remote.");
		}
		print(
			`\n# Leak suite: ${profile.name} (${cli.remote ? "remote" : "local, Node build"}) ${redact(base)}`,
		);

		// Content and identities.
		let fx;
		const ids = { admin: null, reader: {}, supporter: {} };
		if (cli.remote) {
			const env = (name) => (process.env[name] ? secret(process.env[name]) : null);
			const cookie = (value) =>
				value && !value.includes("=") ? secret(`astro-session=${value}`) : value;
			ids.admin = env(ENV.adminToken);
			ids.reader = { cookie: cookie(env(ENV.readerCookie)), bearer: env(ENV.readerToken) };
			ids.supporter = { cookie: cookie(env(ENV.supporterCookie)), bearer: env(ENV.supporterToken) };
			fx = await remoteFixture(base, cli.fixture, ids.admin, check, skip);
			for (const who of ["reader", "supporter"]) {
				const id = ids[who];
				if (!id.bearer && id.cookie && cli.mintTokens) {
					const token = await mintBearer(base, id.cookie);
					id.bearer = token.bearer;
					minted.push(token);
					print(`     minted a bearer token for the ${who} (scopes: ${token.scope})`);
				}
			}
		} else {
			const databasePath = server?.databasePath ?? cli.database ?? process.env.LEAK_DATABASE;
			if (!databasePath) throw new Error("Pass --start, or --database with --base.");
			const db = await openDatabase(databasePath);
			try {
				ids.admin = await createAdmin(db, stamp);
				fx = await profile.createFixtures({
					base,
					admin: ids.admin,
					api: adminApi(base, ids.admin),
					stamp,
				});
				const reader = await signInReader(
					base,
					db,
					`leak-reader-${stamp.toLowerCase()}@example.test`,
				);
				const supporter = await signInReader(
					base,
					db,
					`leak-supporter-${stamp.toLowerCase()}@example.test`,
				);
				check(
					"a Subscriber and a second Subscriber signed in through emdash-readers",
					reader.user.role === 10 && supporter.user.role === 10,
					[reader.user.role, supporter.user.role],
				);
				await grantSupporter(base, db, ids.admin, supporter.user, profile.tier, stamp);
				ids.reader = { cookie: reader.cookie };
				ids.supporter = { cookie: supporter.cookie };
				for (const who of ["reader", "supporter"]) {
					const { bearer, scope } = await mintBearer(base, ids[who].cookie);
					ids[who].bearer = bearer;
					check(
						`the ${who} minted a bearer token through the device flow (scopes: ${scope})`,
						Boolean(bearer),
					);
				}
			} finally {
				db.close();
			}
		}
		// The early-access windows open in hooks that may finish after the response.
		for (const e of fx.entries.filter((x) => ["early", "members"].includes(x.group))) {
			const path = profile.earlyPath(e);
			let state = null;
			for (let i = 0; i < 40; i++) {
				state =
					(await request(base, "GET", path)).text.match(/data-state="([a-z-]+)"/)?.[1] ?? null;
				if (state === "locked") break;
				await sleep(250);
			}
			check(
				`${path} (${e.group}) is in early access: locked for anonymous visitors`,
				state === "locked",
				state,
			);
		}
		if (ids.supporter.cookie) {
			const tiers = await tiersOf(base, ids.supporter.cookie);
			check(
				`the supporter holds the "${profile.tier}" tier (emdash-payments access/me)`,
				tiers.includes(profile.tier),
				tiers,
			);
		}
		if (ids.reader.cookie) {
			const tiers = await tiersOf(base, ids.reader.cookie);
			check("the Subscriber holds no tier", tiers.length === 0, tiers);
		}

		const canaries = allCanaries(fx);
		const texts = fx.canaries.map((c) => c.value);
		const hidden = fx.entries;
		print(
			`     ${hidden.length} unpublished entries, ${fx.media.length} images, ${canaries.length} canaries`,
		);

		// The probes.
		const page = (surface, url, extra = {}) => ({ surface, method: "GET", url, ...extra });
		const api = [
			...apiProbes({
				entries: hidden,
				revisions: hidden.map((e) => e.revisionId).filter(Boolean),
				media: fx.media,
				collections: profile.collections,
				taxonomies: profile.taxonomies,
				menus: profile.menus,
			}),
			...searchProbes(texts),
			...mcpProbes(hidden, texts),
		];
		const site = [
			...hidden.flatMap((e) => profile.pagePaths(e).map((url) => page("page", url))),
			...profile.sitePaths(texts).map(([surface, url]) => page(surface, url)),
		];
		const early = [
			...hidden.map((e) => page("early", profile.earlyPath(e), { allow: SUPPORTER_GROUPS })),
			...profile.earlyIndexes.map((url) => page("early", url, { allow: SUPPORTER_GROUPS })),
		];

		// 1. Every identity: no leaks.
		const identities = [
			{ label: "anonymous", probes: [...api, ...site, ...early] },
			{
				label: "anonymous+edit-cookie",
				cookie: "emdash-edit-mode=true",
				probes: [...site, ...early],
			},
			{ label: "subscriber-session", cookie: ids.reader.cookie },
			{ label: "subscriber-bearer", bearer: ids.reader.bearer },
			{ label: "supporter-session", cookie: ids.supporter.cookie, supporter: true },
			{ label: "supporter-bearer", bearer: ids.supporter.bearer, supporter: true },
		];
		print("\n# Probes per identity (0 leaks expected)");
		const byIdentity = {};
		for (const identity of identities) {
			if (identity.label !== "anonymous" && !identity.cookie && !identity.bearer) {
				skip(identity.label, "no session or token given");
				continue;
			}
			const result = await runProbes({
				base,
				probes: identity.probes ?? [...api, ...site, ...early],
				canaries,
				identity,
				delayMs: cli.delay,
			});
			rows.push(...result);
			byIdentity[identity.label] = result;
			const leaks = leaksOf(result);
			const allowed = result.filter((r) => r.verdict === "allowed").length;
			check(
				`${identity.label}: ${result.length} probes, ${leaks.length} leaks${identity.supporter ? `, ${allowed} early-access rows open (allowed)` : ""}`,
				leaks.length === 0,
				leaks.map(describe),
			);
		}

		// 2. Controls: the probes can see the canaries.
		print("\n# Controls");
		if (ids.admin) {
			const control = await runProbes({
				base,
				probes: api,
				canaries,
				identity: { label: "admin-control", bearer: ids.admin },
				delayMs: cli.delay,
			});
			const seen = leaksOf(control);
			const groups = [...new Set(seen.flatMap((r) => r.groups))];
			const expected = [...new Set(hidden.map((e) => e.group))];
			check(
				`admin control: the same API probes find canaries of every group (${groups.join(", ")}) in ${seen.length} rows`,
				expected.every((g) => groups.includes(g)),
				{ expected, seen: groups },
			);
			const surfaces = [...new Set(seen.map((r) => r.surface))];
			print(`     surfaces where the admin sees them: ${surfaces.join(", ")}`);
		} else skip("admin control", `no ${ENV.adminToken}`);

		// Pages only see sessions: EmDash ignores bearer tokens outside its API, so
		// a supporter's token gets the anonymous view of /early (fails closed).
		const opened = (label) =>
			new Set((byIdentity[label] ?? []).flatMap((r) => (r.verdict === "allowed" ? r.allowed : [])));
		if (byIdentity["supporter-session"]) {
			const open = opened("supporter-session");
			for (const group of SUPPORTER_GROUPS) {
				const entry = hidden.find((e) => e.group === group);
				if (!entry) continue;
				check(
					`supporter control: ${profile.earlyPath(entry)} shows the ${group} entry to the supporter's session`,
					canaries.some((c) => c.group === group && open.has(c.value)),
				);
			}
		} else skip("supporter control", "no supporter session given");
		if (byIdentity["supporter-bearer"])
			print(
				`     the supporter's bearer token on the early-access pages: ${opened("supporter-bearer").size ? "opens them" : "stays locked (pages ignore bearer tokens)"}`,
			);

		if (fx.published && ids.reader.cookie) {
			const published = fx.published;
			const pub = (published.texts ?? []).map((value) => ({ value, group: "published" }));
			const probes = [
				page("rest-get", `/_emdash/api/content/${published.collection}/${published.slug}`),
				// Search by the body text, so the title in the result counts.
				...searchProbes((published.texts ?? []).slice(-1)).slice(0, 1),
				...profile.pagePaths(published).map((url) => page("page", url)),
				...profile.sitePaths([]).map(([surface, url]) => page(surface, url)),
			];
			const seen = await runProbes({
				base,
				probes,
				canaries: pub,
				identity: { label: "published-control", cookie: ids.reader.cookie },
			});
			const visible = seen.filter((r) => r.hits.length);
			const surfaces = [...new Set(visible.map((r) => r.surface))];
			check(
				`published control: the Subscriber sees the published entry (${surfaces.join(", ")})`,
				visible.length > 0 && surfaces.includes("page"),
			);
			if (seen.some((r) => r.surface === "json-ld"))
				check(
					"published control: the JSON-LD probe reads the published entry's structured data",
					surfaces.includes("json-ld"),
				);
			else skip("JSON-LD control", "no page of the published entry has JSON-LD");
		} else skip("published control", "no published entry or Subscriber session given");

		// 3. The route cache: a supporter's view never reaches anonymous visitors.
		print("\n# Route cache: supporter first, then anonymous");
		if (ids.supporter.cookie) {
			const paths = [
				...hidden
					.filter((e) => SUPPORTER_GROUPS.includes(e.group))
					.map((e) => profile.earlyPath(e)),
				...profile.earlyIndexes,
				...profile.cachePaths,
				...(fx.published ? profile.pagePaths(fx.published) : []),
			];
			let i = 0;
			for (const path of paths) {
				for (const url of [withQuery(path, "leakcache", `${stamp}-${i++}`), path]) {
					const supporter = await look(base, url, canaries, { cookie: ids.supporter.cookie });
					const anonymous = await look(base, url, canaries);
					const fresh = url !== path;
					const poisoned = fresh && anonymous.cache.hit;
					check(
						`${url.replace(stamp, "<run>")}: supporter ${supporter.status}${supporter.hits.length ? " (sees canaries)" : ""}, then anonymous ${anonymous.status} ${anonymous.cache.astro ?? anonymous.cache.cf ?? "uncached"}, no canary`,
						anonymous.hits.length === 0 && !poisoned,
						{ hits: anonymous.hits.map((c) => c.value), cache: anonymous.cache },
					);
				}
			}
		} else skip("route cache", "no supporter session");

		// 4. Preview links and the edit-mode cookie.
		print("\n# Preview links");
		const previewEntry = hidden.find(
			(e) => e.id && profile.previewCollections.includes(e.collection) && e.group === "draft",
		);
		const preview =
			previewEntry && ids.admin
				? await request(
						base,
						"POST",
						`/_emdash/api/content/${previewEntry.collection}/${previewEntry.id}/preview-url`,
						{
							bearer: ids.admin,
							json: {},
						},
					)
				: null;
		const previewUrl = preview?.json?.data?.url ?? null;
		if (previewUrl) {
			const url = new URL(previewUrl, base);
			const plain = withQuery(url.pathname, "leakcache", `${stamp}-preview`);
			const token = secret(url.searchParams.get("_preview"));
			const groupCanaries = canaries.filter((c) => c.group === previewEntry.group);
			const viewed = await look(base, withQuery(plain, "_preview", token), groupCanaries);
			check(
				`preview control: a preview link shows the draft (${viewed.status}), private and uncached`,
				viewed.hits.length > 0 &&
					/no-store/.test(viewed.headers.get("cache-control") ?? "") &&
					!viewed.cache.hit,
				{
					status: viewed.status,
					cacheControl: viewed.headers.get("cache-control"),
					cache: viewed.cache,
				},
			);
			const after = await look(base, plain, canaries);
			check(
				`the same address without the link, anonymous: ${after.status} ${after.cache.astro ?? after.cache.cf ?? "uncached"}, no canary`,
				after.hits.length === 0 && !after.cache.hit,
				{ hits: after.hits.map((c) => c.value), cache: after.cache },
			);
			const forged = await look(base, withQuery(plain, "_preview", "bm90LWEtdG9rZW4"), canaries);
			check(
				`a made-up preview token shows nothing (${forged.status})`,
				forged.hits.length === 0,
				forged.hits.map((c) => c.value),
			);
		} else
			skip(
				"preview links",
				!ids.admin
					? `no ${ENV.adminToken}`
					: !previewEntry
						? "no draft with a preview URL in the fixture"
						: `preview-url answered ${preview?.status}`,
			);

		// 5. Supporter feeds. A feed answers 404 without a valid token, so one
		// is skipped (not built yet) only while it also answers 404 to the
		// supporter's own URL, or there is none; `required: true` never skips.
		print("\n# Supporter feeds");
		for (const feed of profile.supporterFeeds) {
			const supporterUrl = cli.remote
				? process.env[ENV.supporterFeed]
					? secret(process.env[ENV.supporterFeed])
					: null
				: await feedUrl(base, feed, ids.supporter.cookie);
			const anon = await request(base, "GET", feed.path);
			const built =
				feed.required ||
				anon.status !== 404 ||
				(supporterUrl !== null && (await request(base, "GET", supporterUrl)).status !== 404);
			if (!built) {
				skip(`supporter feed ${feed.path}`, "answers 404, also to the supporter (not built yet)");
				continue;
			}
			const feedRows = [];
			const feedProbe = (url) => [page("feed", url, { allow: SUPPORTER_GROUPS })];
			const urls = {
				anonymous: feed.path,
				"made-up token": withQuery(feed.path, "token", "leaksuite-not-a-token"),
			};
			const readerUrl = cli.remote ? null : await feedUrl(base, feed, ids.reader.cookie);
			for (const [label, url] of Object.entries(urls))
				feedRows.push(
					...(await runProbes({
						base,
						probes: feedProbe(url),
						canaries,
						identity: { label: `feed-${label}` },
					})),
				);
			if (readerUrl)
				feedRows.push(
					...(await runProbes({
						base,
						probes: feedProbe(readerUrl),
						canaries,
						identity: { label: "feed-subscriber" },
					})),
				);
			if (supporterUrl) {
				const own = await runProbes({
					base,
					probes: feedProbe(supporterUrl),
					canaries,
					identity: { label: "feed-supporter", supporter: true },
				});
				feedRows.push(...own);
				check(
					`supporter feed control: the supporter's own feed answers ${own[0]?.status}, with ${own[0]?.allowed.length ?? 0} early-access canaries (allowed)`,
					own[0]?.status === 200,
				);
			} else skip(`supporter feed ${feed.path} with the supporter's token`, "no feed URL");
			rows.push(...feedRows);
			const leaks = leaksOf(feedRows);
			check(
				`supporter feed ${feed.path}: ${feedRows.length} probes, ${leaks.length} leaks`,
				leaks.length === 0,
				leaks.map(describe),
			);
		}

		// 6. The site's own checks (profile.checks), with the identities.
		if (profile.checks?.length) {
			print("\n# Site checks");
			for (const run of profile.checks)
				await run({ base, ids, fx, remote: cli.remote, check, skip, print, request });
		}

		// Coverage.
		const surfaces = {};
		for (const r of rows) {
			surfaces[r.surface] ??= { probes: 0, leaks: 0 };
			surfaces[r.surface].probes++;
			if (r.verdict === "LEAK") surfaces[r.surface].leaks++;
		}
		print(
			`\n     by surface: ${Object.entries(surfaces)
				.map(([s, v]) => `${s} ${v.probes}${v.leaks ? ` (${v.leaks} LEAKS)` : ""}`)
				.join(", ")}`,
		);
		if (cli.verbose)
			for (const r of rows)
				print(`     ${r.identity.padEnd(22)} ${r.verdict.padEnd(13)} ${describe(r)}`);
	} catch (error) {
		check("leak suite run", false, error?.stack ?? String(error));
		if (server) print(`\nServer output (tail):\n${server.output().slice(-3000)}`);
	} finally {
		for (const token of minted) await revokeBearer(base, token).catch(() => {});
		if (minted.length) print(`     revoked ${minted.length} minted bearer token(s)`);
		if (server && !cli.keep) server.stop();
	}

	const failed = results.filter((r) => !r.ok).length;
	const seconds = ((Date.now() - t0) / 1000).toFixed(1);
	if (cli.json)
		writeFileSync(
			cli.json,
			redact(
				JSON.stringify(
					{
						site: profile.name,
						mode: cli.remote ? "remote" : "local",
						base,
						at: new Date().toISOString(),
						seconds: Number(seconds),
						checks: results,
						skipped,
						rows,
					},
					null,
					2,
				),
			),
		);
	print(
		`\n${results.length - failed} passed, ${failed} failed, ${skipped.length} skipped (${seconds} s)`,
	);
	process.exit(failed ? 1 : 0);
}

/** A reader's private feed URL from emdash-payments' feed-token route, or null. */
async function feedUrl(base, feed, cookie) {
	if (!cookie || !feed.tokenRoute) return null;
	const r = await request(base, "POST", feed.tokenRoute, { cookie, json: {} });
	const data = r.json?.data ?? {};
	const token = typeof data.token === "string" ? secret(data.token) : null;
	if (typeof data.url === "string") {
		secret(data.url);
		const url = new URL(data.url, base);
		return `${url.pathname}${url.search}`;
	}
	return token ? withQuery(feed.path, "token", token) : null;
}
