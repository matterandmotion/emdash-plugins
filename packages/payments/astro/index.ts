/**
 * Site-side helpers: ask the plugin, in-process, whether the signed-in reader
 * holds a tier, and list the tiers for a support page. They call hub-only
 * routes, which readers can't reach over HTTP.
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
	 * `signed-out`, or `unavailable` (the plugin couldn't be reached).
	 */
	reason: "ok" | "no-tier" | "unknown-tier" | "signed-out" | "unavailable";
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
 * Whether the signed-in reader holds `tier` (or a higher-ranked one). Without
 * a tier, whether they hold any. Memberships are found by the reader's user
 * ID, by their account email and by the addresses they linked and confirmed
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
	query: { tier?: string | null; email?: string | null } = {},
	options: PaymentsOptions = {},
): Promise<Access> {
	const user = signedInUser(astro);
	if (!user) return { signedIn: false, allowed: false, reason: "signed-out", tiers: [] };
	const email = query.email === undefined ? user.email : query.email;
	const result = await hub<Omit<Access, "signedIn">>(
		astro,
		"access/check",
		{ userId: user.id, email, tier: query.tier ?? null },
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
	}));
}
