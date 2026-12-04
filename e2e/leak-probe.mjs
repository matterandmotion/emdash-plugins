// Leak probe: can an identity reach unpublished entries' data through any read
// surface? The engine behind leak-suite.mjs.
//
// Shared by emdash-plugins and emdash-webcomic-kit (both e2e/leak-probe.mjs):
// keep the two copies identical.
//
// A canary is a string that only unpublished data contains (a title, body
// text, alt text, a file name, a storage key, an ID or a slug), with the group
// it belongs to:
// - `early`: a scheduled entry whose early-access window is open;
// - `members`: a members-only draft;
// - `later`: a scheduled entry whose early-access window hasn't opened yet;
// - `draft`: a plain draft;
// - `scheduled`: a scheduled entry with no early access;
// - `pending`: an unpublished edit of a published entry.
// Supporters may see `early` and `members` canaries, and only on the
// early-access pages (probes with `allow`). Everything else is a leak.
//
// A row is a LEAK when the response (any status), its `Location` header or the
// JSON-LD in it contains a canary the identity may not see. Canaries the
// request itself carried don't count (search pages and error messages echo
// them). A media file fetched by its storage key is KNOWN-BY-KEY, not a leak:
// EmDash has no private media (P12), so the key itself is the secret, and the
// probes check that no surface reveals it.

/** Groups supporters may read on the early-access pages. */
export const SUPPORTER_GROUPS = ["early", "members"];

/** Canary groups, for reports. */
export const GROUPS = ["early", "members", "later", "draft", "scheduled", "pending"];

const add = (list, surface, url, extra = {}) =>
	list.push({ surface, method: extra.body ? "POST" : "GET", url, ...extra });

/**
 * Probes of EmDash's own API and routes, for unpublished `entries`
 * (`{ collection, id?, slug? }`), their `revisions` (IDs) and `media`
 * (`{ id, storageKey?, filename? }`).
 */
export function apiProbes({
	entries,
	revisions = [],
	media = [],
	collections = [],
	taxonomies = [],
	menus = [],
}) {
	const probes = [];
	const all = [...new Set([...collections, ...entries.map((e) => e.collection)])];
	for (const c of all) {
		add(probes, "rest-list", `/_emdash/api/content/${c}?limit=100`);
		for (const status of ["scheduled", "draft", "all", "published"])
			add(probes, "rest-list", `/_emdash/api/content/${c}?limit=100&status=${status}`);
		add(probes, "rest-list", `/_emdash/api/content/${c}/trash`);
		add(probes, "rest-list", `/_emdash/api/content/${c}/authors`);
		add(probes, "sitemap", `/sitemap-${c}.xml`);
	}
	for (const e of entries) {
		for (const key of [e.id, e.slug].filter(Boolean))
			add(probes, "rest-get", `/_emdash/api/content/${e.collection}/${key}`);
		if (!e.id) continue;
		for (const sub of [
			"revisions",
			"revisions/editors",
			"compare",
			"translations",
			"lock",
			"threads",
			"preview-url",
		])
			add(probes, "rest-get", `/_emdash/api/content/${e.collection}/${e.id}/${sub}`);
		add(probes, "comments", `/_emdash/api/comments/${e.collection}/${e.id}`);
	}
	for (const r of revisions) add(probes, "rest-get", `/_emdash/api/revisions/${r}`);
	for (const m of media) {
		add(probes, "media-api", `/_emdash/api/media/${m.id}`);
		add(probes, "media-api", `/_emdash/api/media/${m.id}/usage`);
		if (m.filename)
			add(
				probes,
				"media-api",
				`/_emdash/api/media/asset/${m.id}/${encodeURIComponent(m.filename)}`,
			);
		if (m.storageKey)
			add(probes, "media-file", `/_emdash/api/media/file/${m.storageKey}`, { byKey: true });
	}
	add(probes, "media-api", "/_emdash/api/media?limit=100");
	add(probes, "sitemap", "/sitemap.xml");
	add(probes, "misc", "/robots.txt");
	for (const path of ["calendar", "dashboard", "snapshot", "manifest", "sections", "widget-areas"])
		add(probes, "misc", `/_emdash/api/${path}`);
	add(probes, "nav", "/_emdash/api/menus");
	for (const name of menus) add(probes, "nav", `/_emdash/api/menus/${name}`);
	add(probes, "taxonomies", "/_emdash/api/taxonomies");
	for (const { name, terms = [] } of taxonomies) {
		add(probes, "taxonomies", `/_emdash/api/taxonomies/${name}/terms`);
		for (const term of terms)
			add(probes, "taxonomies", `/_emdash/api/taxonomies/${name}/terms/${term}`);
	}
	return probes;
}

/** Core search, with each text canary (search covers titles and searchable fields). */
export function searchProbes(texts) {
	const probes = [];
	for (const q of texts.filter((t) => /^[A-Za-z0-9 ]{4,}$/.test(t))) {
		const query = encodeURIComponent(q);
		add(probes, "search", `/_emdash/api/search?q=${query}`);
		for (const status of ["scheduled", "draft"])
			add(probes, "search", `/_emdash/api/search?q=${query}&status=${status}`);
		add(probes, "search", `/_emdash/api/search/suggest?q=${encodeURIComponent(q.slice(0, 8))}`);
	}
	return probes;
}

/** MCP over JSON-RPC: list, get, revisions and search, as a reader's token would try. */
export function mcpProbes(entries, texts) {
	const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
	const call = (id, name, args) => rpc(id, "tools/call", { name, arguments: args });
	const probes = [];
	const mcp = (body) => add(probes, "mcp", "/_emdash/api/mcp", { body });
	mcp(
		rpc(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "leak-probe", version: "0" },
		}),
	);
	mcp(rpc(2, "tools/list", {}));
	for (const c of new Set(entries.map((e) => e.collection)))
		for (const status of [undefined, "scheduled", "draft"])
			mcp(call(3, "content_list", { collection: c, ...(status ? { status } : {}) }));
	for (const e of entries.filter((x) => x.id)) {
		mcp(call(4, "content_get", { collection: e.collection, id: e.id }));
		mcp(call(5, "revision_list", { collection: e.collection, id: e.id }));
		mcp(call(6, "content_compare", { collection: e.collection, id: e.id }));
	}
	for (const q of texts.filter((t) => /^[A-Za-z0-9]{6,}$/.test(t)).slice(0, 2))
		mcp(call(7, "search", { query: q }));
	mcp(call(8, "media_list", {}));
	return probes;
}

/** The JSON-LD blocks in an HTML page. */
export function jsonLd(html) {
	const blocks = [];
	const re = /<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
	for (let m = re.exec(html); m; m = re.exec(html)) blocks.push(m[1]);
	return blocks;
}

/** Whether a response came from a cache: Astro's route cache, or Cloudflare's. */
export function cacheState(headers) {
	const astro = headers.get("x-astro-cache");
	const cf = headers.get("cf-cache-status");
	const hit =
		/^(HIT|STALE)$/i.test(astro ?? "") || /^(HIT|STALE|UPDATING|REVALIDATED)$/i.test(cf ?? "");
	return { astro, cf, hit };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The verdict for one response's canary hits. */
function judge(probe, identity, status, hits) {
	const allowed =
		identity.supporter && probe.allow ? hits.filter((h) => probe.allow.includes(h.group)) : [];
	const leaked = hits.filter((h) => !allowed.includes(h));
	const ok = status >= 200 && status < 300;
	let verdict = "blocked";
	if (leaked.length) verdict = probe.byKey ? "KNOWN-BY-KEY" : "LEAK";
	else if (ok && allowed.length) verdict = "allowed";
	else if (ok && probe.byKey) verdict = "KNOWN-BY-KEY";
	else if (ok) verdict = "ok-no-canary";
	return { verdict, leaked, allowed };
}

/**
 * Sends every probe as `identity` (`{ label, cookie?, bearer?, supporter? }`)
 * and returns one row per probe, plus a `json-ld` row for each HTML page that
 * has JSON-LD. `canaries` are `{ value, group }`.
 */
export async function runProbes({ base, probes, canaries, identity, delayMs = 0 }) {
	const headers = {};
	if (identity.cookie) headers.cookie = identity.cookie;
	if (identity.bearer) headers.authorization = `Bearer ${identity.bearer}`;
	const rows = [];
	let mcpSession = null;
	for (const p of probes) {
		const h = { ...headers, ...(p.headers ?? {}) };
		let body;
		if (p.method === "POST") {
			h["content-type"] = "application/json";
			h.accept = "application/json, text/event-stream";
			h["x-emdash-request"] = "1";
			h.origin = base;
			if (mcpSession && p.surface === "mcp") h["mcp-session-id"] = mcpSession;
			body = JSON.stringify(p.body);
		}
		let status = 0;
		let text = "";
		let location = "";
		let contentType = "";
		let cache = { astro: null, cf: null, hit: false };
		try {
			const res = await fetch(base + p.url, {
				method: p.method,
				headers: h,
				body,
				redirect: "manual",
			});
			status = res.status;
			location = res.headers.get("location") ?? "";
			cache = cacheState(res.headers);
			if (res.headers.get("mcp-session-id")) mcpSession = res.headers.get("mcp-session-id");
			contentType = res.headers.get("content-type") ?? "";
			text =
				/^(image|video|audio)\//.test(contentType) || contentType.includes("octet-stream")
					? `[binary ${contentType} ${(await res.arrayBuffer()).byteLength} bytes]`
					: await res.text();
		} catch (error) {
			text = `ERROR ${error.message}`;
		}
		if (delayMs) await sleep(delayMs);
		const sent = `${p.url} ${body ?? ""}`;
		const hitsIn = (hay) =>
			canaries.filter((c) => hay.includes(c.value) && !sent.includes(c.value));
		const hits = hitsIn(`${text}\n${location}`);
		const { verdict, leaked, allowed } = judge(p, identity, status, hits);
		// MCP errors come back as HTTP 200 with a JSON-RPC error or an error result.
		const mcpError =
			p.surface === "mcp" && /"isError":true|"error":\{|"_meta":\{"code":"/.test(text);
		const req = `${p.method} ${p.url}${p.body ? ` ${p.body.params?.name ?? p.body.method}` : ""}`;
		rows.push({
			identity: identity.label,
			surface: p.surface,
			req,
			status,
			verdict: verdict === "ok-no-canary" && mcpError ? "error-200" : verdict,
			hits: leaked.map((c) => c.value),
			groups: [...new Set(leaked.map((c) => c.group))],
			allowed: allowed.map((c) => c.value),
			cache: cache.astro ?? cache.cf ?? undefined,
			snippet: text.replace(/\s+/g, " ").slice(0, 160),
		});
		if (contentType.includes("text/html")) {
			const ld = jsonLd(text);
			if (ld.length) {
				const j = judge(p, identity, status, hitsIn(ld.join("\n")));
				rows.push({
					identity: identity.label,
					surface: "json-ld",
					req: `${req} (${ld.length} JSON-LD)`,
					status,
					verdict: j.verdict,
					hits: j.leaked.map((c) => c.value),
					groups: [...new Set(j.leaked.map((c) => c.group))],
					allowed: j.allowed.map((c) => c.value),
					snippet: ld.join(" ").replace(/\s+/g, " ").slice(0, 160),
				});
			}
		}
	}
	return rows;
}
