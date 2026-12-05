/**
 * Site-side helpers: ask the plugin, in-process, whether the signed-in reader
 * holds a tier or a product, list the tiers, products, tip options and the
 * creator's pages elsewhere for a support page, read the supporter wall and
 * the supporter-only comment rule, read the signed-in reader's memberships
 * and linked emails for an account page, and check a private feed's token.
 * They call the plugin's routes in-process; the hub-only ones readers can't
 * reach over HTTP.
 *
 * A page whose content depends on the reader must never be cached: call
 * `noStore(Astro)` and give it no route cache rule.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */
import type { MembershipInfo, PageLinks, PriceInfo } from "./ui";

export type { MembershipInfo, PageLinks, PriceInfo } from "./ui";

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
	/**
	 * The Stripe prices with their amount and billing period, as Stripe had
	 * them when the tier was saved (amount and period null when unread), in
	 * the order of `stripePrices`. `SupportButton` offers monthly or yearly
	 * from them.
	 */
	prices: PriceInfo[];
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
	/**
	 * The creator's public Patreon and Ko-fi pages (`https://` addresses from
	 * the `patreonPageUrl` and `kofiPageUrl` settings), null when unset.
	 * `SupportLinks` links to them.
	 */
	links: PageLinks;
	products: Array<{
		slug: string;
		name: string;
		description: string | null;
		stripePrices: string[];
	}>;
}

/** The signed-in user as EmDash passes it to a route (`routeCtx.user`). */
type Caller = { id: string; email: string; name: string | null; role: number; createdAt: unknown };

type RouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
	user?: Caller,
) => Promise<{ success: boolean; data?: unknown }>;

const DEFAULT_PLUGIN_ID = "mm-payments";

/**
 * Calls a plugin route in-process. Hub-only routes need no user; with
 * `caller`, a reader's route runs as that reader (EmDash checks no
 * permission in-process, so only pass the signed-in user).
 */
async function hub<T>(
	astro: AstroLike,
	route: string,
	body: Record<string, unknown>,
	options: PaymentsOptions,
	caller?: Caller,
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
			result = await direct(pluginId, "POST", path, request(), caller);
		} else if (caller) {
			// Reader routes run for signed-in readers, whose requests get the full `locals.emdash`.
			return null;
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

/** The signed-in user, whole, to run a reader's route as them in-process. */
function caller(astro: AstroLike): Caller | null {
	const user = (astro.locals as { user?: Partial<Caller> | null }).user;
	if (!user || typeof user.id !== "string" || typeof user.email !== "string") return null;
	return {
		id: user.id,
		email: user.email,
		name: typeof user.name === "string" ? user.name : null,
		role: typeof user.role === "number" ? user.role : 10,
		createdAt: user.createdAt ?? new Date(0).toISOString(),
	};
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

/** A tier as the plugin stores it (`tiers/list`, `comments/rule`). */
interface StoredTier {
	slug: string;
	name: string;
	rank: number;
	description: string | null;
	refs: string[];
	prices?: Record<string, Omit<PriceInfo, "id">>;
}

function publicTier(tier: StoredTier): PublicTier {
	const stripePrices = refsOf(tier.refs, "stripe");
	return {
		slug: tier.slug,
		name: tier.name,
		rank: tier.rank,
		description: tier.description,
		stripePrices,
		patreonTiers: refsOf(tier.refs, "patreon"),
		kofiTiers: refsOf(tier.refs, "kofi").filter((name) => !name.startsWith("shop:")),
		prices: stripePrices.map((id) => {
			const known = tier.prices?.[id];
			return {
				id,
				amount: known?.amount ?? null,
				currency: known?.currency ?? null,
				interval: known?.interval ?? null,
				intervalCount: known?.intervalCount ?? null,
			};
		}),
	};
}

/** The site's tiers, highest first, for a support page. Empty when unavailable. */
export async function getTiers(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<PublicTier[]> {
	const result = await hub<{ tiers: StoredTier[] }>(astro, "tiers/list", {}, options);
	return (result?.tiers ?? []).map(publicTier);
}

/**
 * The currency, tip bounds and presets, products, guest checkout and the
 * creator's Patreon and Ko-fi pages, for a support page. Null when the
 * plugin is unavailable.
 */
export async function getCheckoutOptions(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<CheckoutOptions | null> {
	const result = await hub<CheckoutOptions>(astro, "checkout/options", {}, options);
	// A plugin from before the page settings answers without `links`.
	return result ? { ...result, links: result.links ?? { patreon: null, kofi: null } } : null;
}

// ---------------------------------------------------------------------------
// Supporter-only comments

export interface CommentRule {
	/** Whether only supporters (and staff: Contributors and above) may comment on the collection. */
	supportersOnly: boolean;
	/** The tier they need, or a higher one; null for any tier (and when `minRank` is Infinity). */
	tier: PublicTier | null;
	/**
	 * The rank a commenter's best tier needs, counting a reader without a tier
	 * as 0: 0 when anyone may comment, 1 for any tier (ranks start at 1), the
	 * tier's rank, and `Infinity` when the setting names a tier that doesn't
	 * exist, which lets nobody but staff through, as the plugin does.
	 */
	minRank: number;
}

const COMMENTS_OPEN: CommentRule = { supportersOnly: false, tier: null, minRank: 0 };

/**
 * Whether comments on `collection` are for supporters only, and which tier
 * they need: the `supporterCommentCollections` and `supporterCommentTier`
 * settings as the plugin's `comment:beforeCreate` hook enforces them (the
 * hook's own cached rule, so a changed setting shows within 30 seconds). One
 * in-process call, with nothing about the reader, so cached pages can use it
 * to tell readers before they type; the hook still decides each comment.
 * When the plugin can't be reached: `supportersOnly: false` (show the plain
 * form; the hook, if it runs, still refuses).
 *
 * ```astro
 * ---
 * const rule = await getCommentRule(Astro, "chapters");
 * ---
 * {rule.supportersOnly && <p>Comments here are for supporters{rule.tier && ` (${rule.tier.name} or higher)`}.</p>}
 * ```
 */
export async function getCommentRule(
	astro: AstroLike,
	collection: string,
	options: PaymentsOptions = {},
): Promise<CommentRule> {
	const result = await hub<{
		supportersOnly?: unknown;
		tier?: StoredTier | null;
		minRank?: unknown;
	}>(astro, "comments/rule", { collection }, options);
	if (result?.supportersOnly !== true) return { ...COMMENTS_OPEN };
	const minRank =
		typeof result.minRank === "number" && Number.isFinite(result.minRank)
			? result.minRank
			: Number.POSITIVE_INFINITY;
	return {
		supportersOnly: true,
		tier: result.tier && minRank !== Number.POSITIVE_INFINITY ? publicTier(result.tier) : null,
		minRank,
	};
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

// ---------------------------------------------------------------------------
// Account pages: the signed-in reader's own data. Only on pages that send
// `Cache-Control: private, no-store` (`noStore(Astro)`).

export interface MyAccess {
	signedIn: boolean;
	/** The tiers held, highest first. */
	tiers: Array<{ slug: string; name: string; rank: number }>;
	/** The products owned. */
	products: Array<{ slug: string; name: string }>;
	/** Memberships, current ones first (up to 20). */
	memberships: MembershipInfo[];
	/**
	 * True when the reader has a Stripe customer of their own (linked to the
	 * account, or with the account email), so the billing portal opens.
	 */
	canManage: boolean;
	/**
	 * True when a current Stripe membership is paid through one of the
	 * reader's linked addresses: the portal doesn't open for it, and it's
	 * managed through Stripe's emails to that address.
	 */
	managedElsewhere: boolean;
}

/**
 * The signed-in reader's tiers, products and memberships (`access/me`), for
 * an account page. Signed out: `signedIn: false` and nothing else. Null when
 * the plugin couldn't be reached.
 */
export async function getMyAccess(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<MyAccess | null> {
	const user = caller(astro);
	if (!user) {
		return {
			signedIn: false,
			tiers: [],
			products: [],
			memberships: [],
			canManage: false,
			managedElsewhere: false,
		};
	}
	return hub<MyAccess>(astro, "access/me", {}, options, user);
}

export interface LinkedEmail {
	email: string;
	status: "confirmed" | "pending";
	confirmedAt?: string | null;
	requestedAt?: string;
	expiresAt?: string | null;
}

/**
 * The signed-in reader's linked addresses and open requests (`emails/list`)
 * and their choice of supporter emails (`emails/preferences`), for an
 * account page. Null when signed out or the plugin couldn't be reached.
 */
export async function getLinkedEmails(
	astro: AstroLike,
	options: PaymentsOptions = {},
): Promise<{ emails: LinkedEmail[]; supporterEmails: boolean } | null> {
	const user = caller(astro);
	if (!user) return null;
	const [list, preferences] = await Promise.all([
		hub<{ ok: boolean; emails?: LinkedEmail[] }>(astro, "emails/list", {}, options, user),
		hub<{ ok: boolean; supporterEmails?: boolean }>(astro, "emails/preferences", {}, options, user),
	]);
	if (!list?.ok) return null;
	return { emails: list.emails ?? [], supporterEmails: preferences?.supporterEmails !== false };
}

// ---------------------------------------------------------------------------
// Private feeds

export interface FeedAccess {
	/** The feed's owner. */
	userId: string;
	/** Slugs of the tiers they hold, highest first. */
	tiers: string[];
	/** Slugs of the products they own. */
	products: string[];
	/** Every tier they may read: those ranked at or below their highest. */
	readableTiers: string[];
	/**
	 * Whether they may read something that needs `tier` (null: any tier), for
	 * example an early-access entry's tier from `emdash-releases`.
	 */
	canRead(tier: string | null): boolean;
}

/** The `token` in a feed URL's query, or null. */
export function feedTokenFrom(url: URL): string | null {
	const token = url.searchParams.get("token");
	return token && /^[a-z2-7]{52}$/.test(token.trim()) ? token.trim() : null;
}

/**
 * Checks a private feed's token (`feeds/verify`), live: whose feed it is and
 * what they may read now. Null for a missing, unknown, rotated or revoked
 * token, for a reader whose membership lapsed or was revoked, and when the
 * plugin couldn't be reached; answer those with a 404 that says nothing more.
 * Works on anonymous requests (feed readers never sign in).
 *
 * ```ts
 * // src/pages/feed/supporters.xml.ts
 * export const GET: APIRoute = async (context) => {
 *   const access = await verifyFeedToken(context, feedTokenFrom(context.url));
 *   if (!access) return new Response("Not found", { status: 404, headers: privateFeedHeaders() });
 *   // …build the feed from what access.canRead(tier) allows…
 *   return feedResponse(feed, "rss", { headers: privateFeedHeaders() });
 * };
 * ```
 */
export async function verifyFeedToken(
	astro: AstroLike,
	token: string | null | undefined,
	query: { tier?: string | null; product?: string } = {},
	options: PaymentsOptions = {},
): Promise<FeedAccess | null> {
	if (!token) return null;
	const result = await hub<
		| { ok: false }
		| { ok: true; userId: string; tiers: string[]; products: string[]; readableTiers: string[] }
	>(
		astro,
		"feeds/verify",
		{
			token,
			...(query.tier ? { tier: query.tier } : {}),
			...(query.product ? { product: query.product } : {}),
		},
		options,
	);
	if (!result?.ok) return null;
	const { userId, tiers, products, readableTiers } = result;
	return {
		userId,
		tiers,
		products,
		readableTiers,
		canRead: (tier) => (tier === null ? tiers.length > 0 : readableTiers.includes(tier)),
	};
}

/**
 * Headers for a private feed's response, found or not: never stored by any
 * cache (give the endpoint no route cache rule either), kept out of search
 * engines, and no referrer that could carry the token.
 */
export function privateFeedHeaders(): Record<string, string> {
	return {
		"Cache-Control": "private, no-store",
		"X-Robots-Tag": "noindex, nofollow",
		"Referrer-Policy": "no-referrer",
	};
}
