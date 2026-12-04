/**
 * Site-side helpers: ask the plugin, in-process, whether the signed-in reader
 * holds a tier or a product, list the tiers, products and tip options for a
 * support page, and read the supporter wall. They call hub-only routes, which
 * readers can't reach over HTTP.
 *
 * A page whose content depends on the reader must never be cached: call
 * `noStore(Astro)` and give it no route cache rule.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	response?: { headers: Headers };
}

export interface PaymentsOptions {
	/** The plugin's ID: `mm-payments` for config installs, `r_…` for registry installs. */
	pluginId?: string;
}

export interface Access {
	signedIn: boolean;
	allowed: boolean;
	/**
	 * `ok`, `no-tier` (no active membership that high), `unknown-tier`,
	 * `no-product`, `unknown-product`, `signed-out`, or `unavailable` (the
	 * plugin couldn't be reached).
	 */
	reason:
		| "ok"
		| "no-tier"
		| "unknown-tier"
		| "no-product"
		| "unknown-product"
		| "signed-out"
		| "unavailable";
	/** Slugs of the tiers the reader holds, highest first. */
	tiers: string[];
}

export interface PublicTier {
	slug: string;
	name: string;
	rank: number;
	description: string | null;
	/** Stripe price IDs that give the tier, for a monthly/yearly choice. */
	stripePrices: string[];
	/** Patreon tier IDs that give the tier, for "join on Patreon" links. */
	patreonTiers: string[];
	/** Ko-fi membership tier names that give the tier (lowercased). */
	kofiTiers: string[];
}

export interface CheckoutOptions {
	/** False until the site saves a Stripe key. */
	stripe: boolean;
	/** Lowercase ISO 4217 code tips are paid in. */
	currency: string;
	/** Tip bounds and suggestions, in the currency's smallest unit. */
	tip: { min: number; max: number; presets: number[] };
	/** Whether readers who aren't signed in can pay, and whether they need a Turnstile token. */
	guest: { enabled: boolean; turnstile: boolean };
	products: Array<{
		slug: string;
		name: string;
		description: string | null;
		stripePrices: string[];
	}>;
}

type RouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
) => Promise<{ success: boolean; data?: unknown }>;

const DEFAULT_PLUGIN_ID = "mm-payments";

async function hub<T>(
	astro: AstroLike,
	route: string,
	body: Record<string, unknown>,
	options: PaymentsOptions,
): Promise<T | null> {
	const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
	const path = `/${route}`;
	const request = () =>
		new Request(`http://localhost/_emdash/api/plugins/${pluginId}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		const direct = (astro.locals as { emdash?: { handlePluginApiRoute?: RouteHandler } }).emdash
			?.handlePluginApiRoute;
		let result: { success: boolean; data?: unknown };
		if (direct) {
			result = await direct(pluginId, "POST", path, request());
		} else {
			// Anonymous page requests get a reduced `locals.emdash`; go through the runtime.
			const { withEmDashRuntime } = await import("emdash/middleware");
			result = (await withEmDashRuntime((runtime) =>
				runtime.handlePluginApiRoute(pluginId, "POST", path, request()),
			)) as { success: boolean; data?: unknown };
		}
		return result.success ? (result.data as T) : null;
	} catch (error) {
		console.error(`[emdash-payments] ${route} failed:`, error);
		return null;
	}
}

function signedInUser(astro: AstroLike): { id: string; email: string | null } | null {
	const user = (astro.locals as { user?: { id?: unknown; email?: unknown } | null }).user;
	if (!user || typeof user.id !== "string") return null;
	return { id: user.id, email: typeof user.email === "string" ? user.email : null };
}

/** Marks the response as personal: never stored by any cache. */
export function noStore(astro: AstroLike): void {
	astro.response?.headers.set("Cache-Control", "private, no-store");
}

/**
 * Whether the signed-in reader holds `tier` (or a higher-ranked one), or
 * owns `product` (by slug). Without either, whether they hold any tier.
 * Memberships and purchases are found by the reader's user ID, by their
 * account email and by the addresses they linked and confirmed
 * (`emails/link`), so pass `email: null` when the site's accounts don't prove
 * their email addresses.
 *
 * ```astro
 * ---
 * noStore(Astro);
 * const access = await getAccess(Astro, { tier: "supporter" });
 * ---
 * {access.allowed ? <Chapter /> : <SupportPrompt signedIn={access.signedIn} />}
 * ```
 */
export async function getAccess(
	astro: AstroLike,
	query: { tier?: string | null; product?: string; email?: string | null } = {},
	options: PaymentsOptions = {},
): Promise<Access> {
	const user = signedInUser(astro);
	if (!user) return { signedIn: false, allowed: false, reason: "signed-out", tiers: [] };
	const email = query.email === undefined ? user.email : query.email;
	const result = await hub<Omit<Access, "signedIn">>(
		astro,
		"access/check",
		{
			userId: user.id,
			email,
			tier: query.tier ?? null,
			...(query.product ? { product: query.product } : {}),
		},
		options,
	);
	if (!result) return { signedIn: true, allowed: false, reason: "unavailable", tiers: [] };
	return { signedIn: true, ...result };
}

/**
 * A `canRead(tier)` callback for `emdash-releases`' `getEarlyEntry`, with one
 * access check per tier per request.
 *
 * ```astro
 * const result = await getEarlyEntry(Astro, { collection, slug, canRead: tierCheck(Astro) });
 * ```
 */
export function tierCheck(
	astro: AstroLike,
	options: PaymentsOptions = {},
): (tier: string | null) => Promise<boolean> {
	const checked = new Map<string, Promise<Access>>();
	return async (tier) => {
		const key = tier ?? "";
		let access = checked.get(key);
		if (!access) {
			access = getAccess(astro, { tier }, options);
			checked.set(key, access);
		}
		return (await access).allowed;
	};
}

function refsOf(refs: string[], provider: string): string[] {
	const prefix = `${provider}:`;
	return refs.filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
}

/** The site's tiers, highest first, for a support page. Empty when unavailable. */
export async function getTiers(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<PublicTier[]> {
	const result = await hub<{
		tiers: Array<{
			slug: string;
			name: string;
			rank: number;
			description: string | null;
			refs: string[];
		}>;
	}>(astro, "tiers/list", {}, options);
	return (result?.tiers ?? []).map((tier) => ({
		slug: tier.slug,
		name: tier.name,
		rank: tier.rank,
		description: tier.description,
		stripePrices: refsOf(tier.refs, "stripe"),
		patreonTiers: refsOf(tier.refs, "patreon"),
		kofiTiers: refsOf(tier.refs, "kofi").filter((name) => !name.startsWith("shop:")),
	}));
}

/**
 * The currency, tip bounds and presets, products and guest checkout, for a
 * support page. Null when the plugin is unavailable.
 */
export async function getCheckoutOptions(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<CheckoutOptions | null> {
	return hub<CheckoutOptions>(astro, "checkout/options", {}, options);
}

/**
 * The supporter wall: the newest public Ko-fi donations, names and messages
 * only (escape them when rendering; Astro's `{…}` does). Empty unless the
 * site turned the wall on.
 */
export async function getSupporterWall(
	astro: AstroLike,
	query: { limit?: number } = {},
	options: PaymentsOptions = {},
): Promise<Array<{ name: string; message: string | null }>> {
	const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
	const limit = query.limit ?? 20;
	const path = "/supporters/wall";
	const request = new Request(
		`http://localhost/_emdash/api/plugins/${pluginId}${path}?limit=${encodeURIComponent(String(limit))}`,
		{ method: "GET" },
	);
	try {
		const direct = (astro.locals as { emdash?: { handlePluginApiRoute?: RouteHandler } }).emdash
			?.handlePluginApiRoute;
		let result: { success: boolean; data?: unknown };
		if (direct) {
			result = await direct(pluginId, "GET", path, request);
		} else {
			const { withEmDashRuntime } = await import("emdash/middleware");
			result = (await withEmDashRuntime((runtime) =>
				runtime.handlePluginApiRoute(pluginId, "GET", path, request),
			)) as { success: boolean; data?: unknown };
		}
		const data = result.success
			? (result.data as { supporters?: Array<{ name: string; message: string | null }> })
			: null;
		return data?.supporters ?? [];
	} catch (error) {
		console.error("[emdash-payments] supporters/wall failed:", error);
		return [];
	}
}
