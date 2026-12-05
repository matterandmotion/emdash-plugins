// Shared helpers for the end-to-end scripts that drive the demo site's dev
// server (`astro dev`): dev-only routes such as the console email inbox exist
// only there (EmDash 1.7.0).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

export const DEMO_SITE = new URL("../fixtures/demo-site/", import.meta.url).pathname;

/** `--base http://…`, `--start`, `--port <n>`, `--keep`, `--json <file>` from argv. */
export function parseCli({ port = "5020", argv = process.argv.slice(2) } = {}) {
	const opts = { base: null, start: false, port, keep: false, json: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--start") opts.start = true;
		else if (arg === "--keep") opts.keep = true;
		else if (arg === "--base") opts.base = argv[++i];
		else if (arg === "--port") opts.port = argv[++i];
		else if (arg === "--json") opts.json = argv[++i];
	}
	opts.base ??= `http://127.0.0.1:${opts.port}`;
	return opts;
}

/** A random EmDash encryption key for a throwaway dev site (needed to save secret settings). */
export function throwawayEncryptionKey() {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `emdash_enc_v1_${Buffer.from(bytes).toString("base64url")}`;
}

/**
 * Starts the demo site's dev server on a fresh database in `dataDir`.
 * Client IPs come from X-Forwarded-For (so tests can act as several clients),
 * and a throwaway encryption key lets the tests save secret settings.
 */
export async function startDevServer({ port, dataDir }) {
	rmSync(dataDir, { recursive: true, force: true });
	mkdirSync(dataDir, { recursive: true });
	const env = {
		...process.env,
		EMDASH_DATA_DIR: dataDir,
		EMDASH_TRUSTED_PROXY_HEADERS: "x-forwarded-for",
		EMDASH_ENCRYPTION_KEY: throwawayEncryptionKey(),
	};
	const child = spawn(
		"npx",
		["astro", "dev", "--port", String(port), "--host", "127.0.0.1", "--ignore-lock"],
		{ cwd: DEMO_SITE, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
	);
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const base = `http://127.0.0.1:${port}`;
	await waitForServer(base, () => output);
	return {
		base,
		output: () => output,
		stop() {
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {}
			spawnSync("npx", ["astro", "dev", "stop"], { cwd: DEMO_SITE, stdio: "ignore" });
		},
	};
}

export async function waitForServer(base, output = () => "") {
	for (let i = 0; i < 180; i++) {
		try {
			await fetch(`${base}/`);
			return;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	throw new Error(`dev server at ${base} did not start:\n${output()}`);
}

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
			else this.#cookies.set(name, value);
		}
	}
	get(name) {
		return this.#cookies.get(name) ?? null;
	}
	set(name, value) {
		this.#cookies.set(name, value);
	}
	header() {
		return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}
	clone() {
		const jar = new Jar();
		for (const [k, v] of this.#cookies) jar.set(k, v);
		return jar;
	}
}

/**
 * One HTTP request. `json` sends JSON, `form` a urlencoded form post (with the
 * site's Origin, as a browser would). Returns { status, headers, text, json, location }.
 */
export async function request(base, method, path, opts = {}) {
	const headers = { ...(opts.headers ?? {}) };
	if (opts.jar) {
		const cookie = opts.jar.header();
		if (cookie) headers.cookie = cookie;
	}
	if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
	let body;
	if (opts.json !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(opts.json);
	} else if (opts.form) {
		headers["content-type"] = "application/x-www-form-urlencoded";
		body = new URLSearchParams(opts.form).toString();
	}
	if (method !== "GET" && method !== "HEAD" && opts.origin !== false) headers.origin ??= base;
	if (opts.csrf) headers["x-emdash-request"] = "1";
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

/**
 * The `Origin` a browser sends on a form post from `page` (a response from this
 * site) back to this site, under the page's `Referrer-Policy` (Fetch, "append a
 * request Origin header"): `no-referrer` makes it the string "null"; the other
 * policies keep the site's origin for a same-site, same-scheme post. Post with
 * it so a check sees what a browser would send, not a hand-set header.
 */
export function browserOrigin(page, base) {
	const policies = (page.headers.get("referrer-policy") ?? "")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	return policies.at(-1) === "no-referrer" ? "null" : new URL(base).origin;
}

/** Completes setup (with the demo seed) and returns an admin API token. Dev servers only. */
export async function devAdminToken(base) {
	const r = await request(base, "POST", "/_emdash/api/setup/dev-bypass?token=1", { csrf: true });
	const token = r.json?.data?.token;
	if (!token) throw new Error(`dev-bypass failed (${r.status}): ${r.text.slice(0, 300)}`);
	return token;
}

/** Emails captured by the dev console email provider. */
export async function devEmails(base, adminToken) {
	const r = await request(base, "GET", "/_emdash/api/dev/emails", { bearer: adminToken });
	return r.json?.data?.items ?? [];
}

export async function clearDevEmails(base, adminToken) {
	await request(base, "DELETE", "/_emdash/api/dev/emails", { bearer: adminToken });
}

/** Saves plugin settings as the admin. */
export async function saveSettings(base, adminToken, pluginId, values) {
	const r = await request(base, "PUT", `/_emdash/api/admin/plugins/${pluginId}/settings`, {
		bearer: adminToken,
		json: { values },
	});
	if (r.status !== 200)
		throw new Error(`settings ${pluginId}: ${r.status} ${r.text.slice(0, 300)}`);
	return r.json;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A tiny check runner: prints each result and counts failures. */
export function checker() {
	let passed = 0;
	let failed = 0;
	const check = (label, ok, detail) => {
		if (ok) passed++;
		else failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
		if (!ok && detail !== undefined)
			console.log(`     ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
		return ok;
	};
	return { check, summary: () => ({ passed, failed }) };
}
