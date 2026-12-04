/**
 * Runtime glue shared by the sign-in routes and the pages: the EmDash
 * runtime they talk to, settings, storage, the site's name and origin.
 */

import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import { getAuthProviderStorage, getPublicOrigin, OptionsRepository } from "emdash/api/route-utils";
import type { LimitDoc } from "./limits.js";
import { PROVIDER_ID, type RuntimeConfig } from "./options.js";
import { type ReaderSettings, settingsFromConfig } from "./settings.js";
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
	): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }>;
}

/** `locals.emdash` when it's the full runtime (EmDash routes and signed-in requests). */
export function fullRuntime(emdash: unknown): ReadersRuntime | null {
	const e = emdash as Partial<ReadersRuntime> | null | undefined;
	return e?.db && e.config && typeof e.handlePluginApiRoute === "function"
		? (e as ReadersRuntime)
		: null;
}

/** Calls one of the settings plugin's hub routes in-process. */
export async function callPlugin<T>(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	route: string,
	body: Record<string, unknown> = {},
): Promise<T | null> {
	try {
		const request = new Request(
			`http://localhost/_emdash/api/plugins/${config.pluginId}/${route}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		const result = await runtime.handlePluginApiRoute(
			config.pluginId,
			"POST",
			`/${route}`,
			request,
		);
		return result.success ? (result.data as T) : null;
	} catch (error) {
		console.error(`[emdash-readers] ${route} failed:`, error);
		return null;
	}
}

/** The admin settings, or the config alone when the settings plugin isn't installed. */
export async function loadSettings(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
): Promise<ReaderSettings> {
	const fromPlugin = await callPlugin<ReaderSettings>(runtime, config, "settings");
	return fromPlugin ?? settingsFromConfig(config);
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

let cachedSalt: string | null = null;

/** A random per-site salt for rate-limit hashes, created on first use. */
export async function rateLimitSalt(state: TypedStore<{ value: string }>): Promise<string> {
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
	throw new Error("Could not read the rate-limit salt");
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
