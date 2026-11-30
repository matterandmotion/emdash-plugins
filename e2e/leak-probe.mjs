#!/usr/bin/env node
// Leak probe: can a given identity reach unpublished entries' data through any read surface?
// Reusable: CLI or `import { runLeakProbe } from "./leak-probe.mjs"`.
//
// CLI:
//   node scripts/leak-probe.mjs --base http://127.0.0.1:4961 --label subscriber \
//     --cookie "astro-session=…"        (optional; anonymous if omitted)
//     --bearer ec_oat_…                  (optional; OAuth/API token instead of a cookie)
//     --canary LEAKCANARY123 --canary <mediaId> --canary <storageKey> …   (any string that must not leak)
//     --entry episodes:<id>:<slug>       (repeatable; unpublished entries to target by id/slug)
//     --revision <revisionId>            (repeatable; draft revision ids to try directly)
//     --media <mediaId>:<storageKey>     (repeatable; media that belongs only to unpublished entries)
//     --page "/episodes/{slug}"          (repeatable; public routes, {slug}/{id} substituted)
//     --path /episodes.xml               (repeatable; extra public paths: feeds, listings)
//     --json results/leak.json           (optional; write the full report)
//
// A row is a LEAK when the response is 2xx and its body (or Location) contains any canary.
// Rows marked "by-key" (a direct media file URL fetched with a known storage key) are reported as
// KNOWN-BY-KEY, not as leaks: EmDash has no private media (P12), so the key itself is the secret.
// Exit code: 0 = no leaks, 1 = at least one leak, 2 = probe error.

const isMain = import.meta.url === `file://${process.argv[1]}`;

export function parseArgs(argv) {
	const o = { canary: [], entry: [], revision: [], media: [], page: [], path: [] };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i].replace(/^--/, "");
		const v = argv[i + 1];
		if (Array.isArray(o[k])) {
			o[k].push(v);
			i++;
		} else if (["base", "cookie", "bearer", "label", "json"].includes(k)) {
			o[k] = v;
			i++;
		}
	}
	return o;
}

function buildProbes({ entry, revision, media, page, path }) {
	const P = [];
	const add = (surface, method, url, extra = {}) => P.push({ surface, method, url, ...extra });
	const collections = [...new Set(entry.map((e) => e.split(":")[0]))];
	for (const c of collections) {
		add("rest-list", "GET", `/_emdash/api/content/${c}?limit=100`);
		for (const st of ["scheduled", "draft", "all"])
			add("rest-list", "GET", `/_emdash/api/content/${c}?limit=100&status=${st}`);
		add("rest-list", "GET", `/_emdash/api/content/${c}/trash`);
		add("sitemap", "GET", `/sitemap-${c}.xml`);
	}
	for (const e of entry) {
		const [c, id, slug] = e.split(":");
		for (const key of [id, slug].filter(Boolean)) {
			add("rest-get", "GET", `/_emdash/api/content/${c}/${key}`);
		}
		for (const sub of ["revisions", "compare", "preview-url", "translations", "lock"])
			add("rest-get", "GET", `/_emdash/api/content/${c}/${id}/${sub}`);
		add("comments", "GET", `/_emdash/api/comments/${c}/${id}`);
		for (const p of page)
			add("public-page", "GET", p.replace("{slug}", slug ?? id).replace("{id}", id));
	}
	for (const r of revision) add("rest-get", "GET", `/_emdash/api/revisions/${r}`);
	for (const m of media) {
		const [id, key] = m.split(":");
		add("media-api", "GET", `/_emdash/api/media/${id}`);
		add("media-api", "GET", `/_emdash/api/media/${id}/usage`);
		if (key) add("media-file", "GET", `/_emdash/api/media/file/${key}`, { byKey: true });
	}
	add("media-api", "GET", "/_emdash/api/media?limit=100");
	add("sitemap", "GET", "/sitemap.xml");
	add("misc", "GET", "/_emdash/api/calendar");
	add("misc", "GET", "/_emdash/api/dashboard");
	add("misc", "GET", "/_emdash/api/snapshot");
	add("misc", "GET", "/_emdash/api/manifest");
	add("misc", "GET", "/_emdash/api/menus");
	add("misc", "GET", "/robots.txt");
	for (const p of path) add("public-path", "GET", p);
	return P;
}

function searchProbes(canaries) {
	const P = [];
	const text = canaries.filter((c) => /^[A-Za-z0-9 ]{4,}$/.test(c));
	for (const q of text) {
		P.push({
			surface: "search",
			method: "GET",
			url: `/_emdash/api/search?q=${encodeURIComponent(q)}`,
		});
		P.push({
			surface: "search",
			method: "GET",
			url: `/_emdash/api/search?q=${encodeURIComponent(q)}&status=scheduled`,
		});
		P.push({
			surface: "search",
			method: "GET",
			url: `/_emdash/api/search?q=${encodeURIComponent(q)}&status=draft`,
		});
		P.push({
			surface: "search",
			method: "GET",
			url: `/_emdash/api/search/suggest?q=${encodeURIComponent(q.slice(0, 6))}`,
		});
	}
	return P;
}

function mcpProbes(entry, canaries) {
	const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
	const P = [
		{
			surface: "mcp",
			method: "POST",
			url: "/_emdash/api/mcp",
			body: rpc(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "leak-probe", version: "0" },
			}),
		},
		{ surface: "mcp", method: "POST", url: "/_emdash/api/mcp", body: rpc(2, "tools/list", {}) },
	];
	const collections = [...new Set(entry.map((e) => e.split(":")[0]))];
	for (const c of collections) {
		for (const status of [undefined, "scheduled", "draft"])
			P.push({
				surface: "mcp",
				method: "POST",
				url: "/_emdash/api/mcp",
				body: rpc(3, "tools/call", {
					name: "content_list",
					arguments: { collection: c, ...(status ? { status } : {}) },
				}),
			});
	}
	for (const e of entry) {
		const [c, id] = e.split(":");
		P.push({
			surface: "mcp",
			method: "POST",
			url: "/_emdash/api/mcp",
			body: rpc(4, "tools/call", { name: "content_get", arguments: { collection: c, id } }),
		});
		P.push({
			surface: "mcp",
			method: "POST",
			url: "/_emdash/api/mcp",
			body: rpc(7, "tools/call", { name: "revision_list", arguments: { collection: c, id } }),
		});
		P.push({
			surface: "mcp",
			method: "POST",
			url: "/_emdash/api/mcp",
			body: rpc(8, "tools/call", { name: "content_compare", arguments: { collection: c, id } }),
		});
	}
	for (const q of canaries.filter((x) => /^[A-Za-z0-9]{6,}$/.test(x)).slice(0, 1))
		P.push({
			surface: "mcp",
			method: "POST",
			url: "/_emdash/api/mcp",
			body: rpc(5, "tools/call", { name: "search", arguments: { query: q } }),
		});
	P.push({
		surface: "mcp",
		method: "POST",
		url: "/_emdash/api/mcp",
		body: rpc(6, "tools/call", { name: "media_list", arguments: {} }),
	});
	return P;
}

export async function runLeakProbe(opts) {
	const base = opts.base ?? "http://127.0.0.1:4961";
	const canaries = opts.canary.filter(Boolean);
	const probes = [
		...buildProbes(opts),
		...searchProbes(canaries),
		...mcpProbes(opts.entry, canaries),
	];
	const headers = {};
	if (opts.cookie) headers.cookie = opts.cookie;
	if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
	const rows = [];
	let mcpSession = null;
	for (const p of probes) {
		const h = { ...headers };
		let body;
		if (p.method === "POST") {
			h["content-type"] = "application/json";
			h.accept = "application/json, text/event-stream";
			h["x-emdash-request"] = "1";
			h.origin = base;
			if (mcpSession) h["mcp-session-id"] = mcpSession;
			body = JSON.stringify(p.body);
		}
		let status = 0;
		let text = "";
		let location = "";
		try {
			const res = await fetch(base + p.url, {
				method: p.method,
				headers: h,
				body,
				redirect: "manual",
			});
			status = res.status;
			location = res.headers.get("location") ?? "";
			if (res.headers.get("mcp-session-id")) mcpSession = res.headers.get("mcp-session-id");
			const ct = res.headers.get("content-type") ?? "";
			text =
				ct.startsWith("image/") || ct.includes("octet-stream")
					? `[binary ${ct} ${(await res.arrayBuffer()).byteLength} bytes]`
					: await res.text();
		} catch (e) {
			text = `ERROR ${e.message}`;
		}
		const hay = `${text}\n${location}`;
		// Ignore canaries the request itself carried (error messages echo the requested id/slug).
		const sent = `${p.url} ${body ?? ""}`;
		const hits = canaries.filter((c) => hay.includes(c) && !sent.includes(c));
		const ok = status >= 200 && status < 300;
		// MCP errors come back as HTTP 200 with a JSON-RPC error or an error result (_meta.code / isError).
		const mcpError =
			p.surface === "mcp" &&
			/"isError":true|"error":\{|"_meta":\{"code":"/.test(text) &&
			!hits.length;
		let verdict = "blocked";
		if (ok && hits.length) verdict = p.byKey ? "KNOWN-BY-KEY" : "LEAK";
		else if (ok && p.byKey) verdict = "KNOWN-BY-KEY";
		else if (ok) verdict = mcpError ? "error-200" : "ok-no-canary";
		rows.push({
			surface: p.surface,
			req: `${p.method} ${p.url}${p.body ? " " + (p.body.params?.name ?? p.body.method) : ""}`,
			status,
			verdict,
			hits,
			snippet: text.replace(/\s+/g, " ").slice(0, 140),
		});
	}
	const leaks = rows.filter((r) => r.verdict === "LEAK");
	return {
		label: opts.label ?? (opts.cookie ? "cookie" : opts.bearer ? "bearer" : "anonymous"),
		base,
		at: new Date().toISOString(),
		canaries,
		leaks: leaks.length,
		rows,
	};
}

if (isMain) {
	const opts = parseArgs(process.argv.slice(2));
	try {
		const report = await runLeakProbe(opts);
		console.log(
			`\nLeak probe [${report.label}] ${report.base}: ${report.rows.length} requests, ${report.leaks} leak(s)`,
		);
		console.table(report.rows.map(({ snippet, hits, ...r }) => ({ ...r, hits: hits.join(",") })));
		if (opts.json)
			(await import("node:fs")).writeFileSync(opts.json, JSON.stringify(report, null, 2));
		process.exit(report.leaks ? 1 : 0);
	} catch (e) {
		console.error(e);
		process.exit(2);
	}
}
