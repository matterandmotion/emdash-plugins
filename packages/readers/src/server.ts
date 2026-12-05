/**
 * Runtime glue shared by the sign-in routes and the pages: the EmDash
 * runtime they talk to, settings, storage, the site's name and origin.
 */

import { pruneExpired, type TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import { getAuthProviderStorage, getPublicOrigin, OptionsRepository } from "emdash/api/route-utils";
import type { LimitDoc } from "./limits.js";
import { PROVIDER_ID, type RuntimeConfig } from "./options.js";
import { type ReaderSettings, readSettingsAnswer } from "./settings.js";
import type { RouteEnvelope } from "./targets.js";
import { STORAGE, type TokenStore } from "./tokens.js";

/** The parts of EmDash's runtime (or a signed-in request's `locals.emdash`) this package uses. */
export interface ReadersRuntime {
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database; its table types stay in EmDash
	db: any;
	config: unknown;
	email: {
		isAvailable(): boolean;
		send(
			message: { to: string; subject: string; text: string; html?: string },
			source: string,
		): Promise<void>;
	} | null;
	handlePluginApiRoute(
		pluginId: string,
		method: string,
		path: string,
		request: Request,
	): Promise<RouteEnvelope>;
}

/** `locals.emdash` when it's the full runtime (EmDash routes and signed-in requests). */
export function fullRuntime(emdash: unknown): ReadersRuntime | null {
	const e = emdash as Partial<ReadersRuntime> | null | undefined;
	return e?.db && e.config && typeof e.handlePluginApiRoute === "function"
		? (e as ReadersRuntime)
		: null;
}

/** Calls one of the settings plugin's hub routes in-process; throws when EmDash does. */
async function pluginRoute(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	route: string,
	body: Record<string, unknown>,
): Promise<RouteEnvelope> {
	const request = new Request(`http://localhost/_emdash/api/plugins/${config.pluginId}/${route}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return runtime.handlePluginApiRoute(config.pluginId, "POST", `/${route}`, request);
}

/** Calls one of the settings plugin's hub routes in-process; null when it fails. */
export async function callPlugin<T>(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	route: string,
	body: Record<string, unknown> = {},
): Promise<T | null> {
	try {
		const result = await pluginRoute(runtime, config, route, body);
		return result.success ? (result.data as T) : null;
	} catch (error) {
		console.error(`[emdash-readers] ${route} failed:`, error);
		return null;
	}
}

/**
 * The admin settings, or why there are none:
 * - `off`: EmDash says the `mm-readers` plugin isn't enabled (an administrator
 *   disabled it, or the site never registered `reader.plugin`). Reader
 *   sign-in is off.
 * - `unavailable`: anything else (an error, an unexpected answer). The
 *   request is refused; the next one may work.
 */
export type SettingsResult =
	| { ok: true; settings: ReaderSettings }
	| { ok: false; reason: "off" | "unavailable" };

let warnedOff = false;

/**
 * The admin settings, read from the settings plugin in-process. Fails
 * closed: never the config's defaults, which would drop the invite list, the
 * allowed domains and Turnstile.
 */
export async function loadSettings(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
): Promise<SettingsResult> {
	let result: RouteEnvelope;
	try {
		result = await pluginRoute(runtime, config, "settings", {});
	} catch (error) {
		console.error("[emdash-readers] couldn't read the sign-in settings:", error);
		return { ok: false, reason: "unavailable" };
	}
	if (result.success) {
		const settings = readSettingsAnswer(result.data);
		warnedOff = false;
		if (settings) return { ok: true, settings };
		console.error("[emdash-readers] the sign-in settings answer isn't usable");
		return { ok: false, reason: "unavailable" };
	}
	// EmDash answers NOT_FOUND ("Plugin not enabled" or "Plugin not found")
	// before it looks at the route.
	if (result.error?.code === "NOT_FOUND") {
		if (!warnedOff) {
			warnedOff = true;
			console.warn(
				`[emdash-readers] reader sign-in is off: ${result.error.message ?? `${config.pluginId} isn't enabled`}`,
			);
		}
		return { ok: false, reason: "off" };
	}
	console.error("[emdash-readers] couldn't read the sign-in settings:", result.error?.code);
	return { ok: false, reason: "unavailable" };
}

export interface ReaderStores {
	tokens: TokenStore;
	limits: TypedStore<LimitDoc>;
	state: TypedStore<{ value: string }>;
}

/** Auth-provider storage (`_plugin_storage`, namespace `auth:readers`). */
export function readerStores(db: unknown): ReaderStores {
	const storage = getAuthProviderStorage(
		db as Parameters<typeof getAuthProviderStorage>[0],
		PROVIDER_ID,
		STORAGE,
	) as unknown as Record<keyof typeof STORAGE, unknown>;
	return {
		tokens: storage.tokens as TokenStore,
		limits: storage.limits as TypedStore<LimitDoc>,
		state: storage.state as TypedStore<{ value: string }>,
	};
}

/**
 * Deletes expired sign-in and deletion links and rate-limit windows, up to
 * `rounds` × 100 of each. Runs after every sign-in, on 5% of sends, and from
 * the settings plugin's hourly `prune` cron task.
 */
export async function pruneReaderStorage(
	stores: Pick<ReaderStores, "tokens" | "limits">,
	now = Date.now(),
	rounds = 10,
): Promise<{ tokens: number; limits: number }> {
	const out = { tokens: 0, limits: 0 };
	for (const name of ["tokens", "limits"] as const) {
		for (let round = 0; round < rounds; round++) {
			const deleted = await pruneExpired(stores[name], now);
			out[name] += deleted;
			if (deleted < 100) break;
		}
	}
	return out;
}

let cachedSalt: string | null = null;

/**
 * A random per-site salt for keyed hashes (rate-limit keys and the addresses
 * on links), created on first use.
 */
export async function siteSalt(state: TypedStore<{ value: string }>): Promise<string> {
	if (cachedSalt) return cachedSalt;
	for (let attempt = 0; attempt < 3; attempt++) {
		const existing = await state.get("salt");
		if (existing?.value) {
			cachedSalt = existing.value;
			return existing.value;
		}
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		const value = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
		await state.compareAndSet("salt", null, { value });
	}
	throw new Error("Could not read the site salt");
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROBE_ORIGIN = "http://readers.invalid";

/**
 * The site's public origin for links in emails, in EmDash core's order: the
 * configured site URL (`siteUrl`, `EMDASH_SITE_URL`), the Site URL saved in
 * the admin, the origin stored at setup, and only then the request. A stored
 * value always beats the request, so a forged Host header can't redirect
 * sign-in links.
 */
export async function siteOrigin(runtime: ReadersRuntime, requestUrl: URL): Promise<string> {
	const configured = getPublicOrigin(new URL(PROBE_ORIGIN), runtime.config as never);
	if (configured !== PROBE_ORIGIN) return configured;
	const options = await new OptionsRepository(runtime.db).getMany<string>([
		"site:url",
		"emdash:site_url",
	]);
	const setting = options.get("site:url");
	if (typeof setting === "string" && URL.canParse(setting)) {
		const url = new URL(setting);
		if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
			return url.origin;
	}
	const stored = options.get("emdash:site_url");
	if (typeof stored === "string" && URL.canParse(stored)) return new URL(stored).origin;
	return requestUrl.origin;
}

/** The site's title for emails. */
export async function siteName(runtime: ReadersRuntime): Promise<string> {
	const options = await new OptionsRepository(runtime.db).getMany<string>([
		"site:title",
		"emdash:site_title",
	]);
	for (const key of ["site:title", "emdash:site_title"]) {
		const value = options.get(key);
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "this site";
}

/** Whether the admin signs in through an external provider such as Cloudflare Access. */
export function usesExternalAuth(emdashConfig: unknown): boolean {
	const auth = (emdashConfig as { auth?: { entrypoint?: unknown } } | null)?.auth;
	return Boolean(auth && typeof auth === "object" && auth.entrypoint);
}

/** The request body as flat string fields (JSON or a form post). */
export async function readFields(request: Request): Promise<Record<string, string>> {
	const type = request.headers.get("content-type") ?? "";
	const out: Record<string, string> = {};
	try {
		if (type.includes("application/json")) {
			const body = (await request.json()) as unknown;
			if (body && typeof body === "object") {
				for (const [key, value] of Object.entries(body))
					if (typeof value === "string") out[key] = value;
			}
		} else if (
			type.includes("application/x-www-form-urlencoded") ||
			type.includes("multipart/form-data")
		) {
			for (const [key, value] of await request.formData())
				if (typeof value === "string") out[key] = value;
		}
	} catch {
		// An unreadable body has no fields.
	}
	return out;
}

/** Form posts get redirects; JSON callers get JSON. */
export function isFormPost(request: Request): boolean {
	return !(request.headers.get("content-type") ?? "").includes("application/json");
}
