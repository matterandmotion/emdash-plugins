/**
 * Site-side helpers for early-access and members-only pages. They call the
 * plugin's hub-only routes in-process (readers can't reach those routes over
 * HTTP), and only hand back an entry's content after the site's own access
 * check says yes.
 *
 * Pages that use them vary by reader, so they must never be cached: call
 * `noStore(Astro)` and give them no route cache rule.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	response?: { headers: Headers };
}

export interface ReleasesOptions {
	/** The plugin's ID: `mm-releases` for config installs, `r_…` for registry installs. */
	pluginId?: string;
}

export type WindowKind = "early" | "members";

export interface GatedSummary {
	kind: WindowKind;
	collection: string;
	id: string;
	slug: string | null;
	series: string | null;
	title: string | null;
	/** The tier needed, or null when neither the entry, its series nor the settings name one. */
	tier: string | null;
	/** When readers with access can open it (early access only). */
	earlyAccessAt: string | null;
	/** The scheduled public release (early access only). */
	releaseAt: string | null;
}

export type EarlyEntryResult =
	/** No early-access or members-only entry by that slug. */
	| { state: "not-found" }
	/** Already public: redirect to `url`. */
	| { state: "released"; url: string | null }
	/** Scheduled, but early access hasn't started. */
	| ({ state: "not-yet" } & GatedSummary)
	/** Open, but the reader doesn't have the tier (or isn't signed in). */
	| ({ state: "locked" } & GatedSummary)
	/** The reader may read it: `data` holds the entry's latest fields. */
	| ({ state: "open"; data: Record<string, unknown> } & GatedSummary)
	/** The plugin couldn't be reached. */
	| { state: "unavailable" };

type RouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
) => Promise<{ success: boolean; data?: unknown }>;

const DEFAULT_PLUGIN_ID = "mm-releases";

async function hub<T>(
	astro: AstroLike,
	route: string,
	body: Record<string, unknown>,
	options: ReleasesOptions,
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
		console.error(`[emdash-releases] ${route} failed:`, error);
		return null;
	}
}

/** Marks the response as personal: never stored by any cache. */
export function noStore(astro: AstroLike): void {
	astro.response?.headers.set("Cache-Control", "private, no-store");
}

/**
 * The entry behind an early-access or members-only page.
 *
 * `canRead(tier)` is the site's access check (for example `emdash-payments`'
 * `getAccess`). It's only called when the entry is open, and the content is
 * only returned when it says yes.
 *
 * ```astro
 * ---
 * noStore(Astro);
 * const result = await getEarlyEntry(Astro, {
 *   collection: "chapters",
 *   slug: Astro.params.slug,
 *   canRead: async (tier) => Boolean(Astro.locals.user),
 * });
 * if (result.state === "released" && result.url) return Astro.redirect(result.url);
 * ---
 * ```
 */
export async function getEarlyEntry(
	astro: AstroLike,
	query: {
		collection: string;
		slug?: string;
		id?: string;
		canRead: (tier: string | null, entry: GatedSummary) => boolean | Promise<boolean>;
	},
	options: ReleasesOptions = {},
): Promise<EarlyEntryResult> {
	const result = await hub<
		| { state: "not-found" }
		| { state: "released"; url: string | null }
		| ({ state: "not-yet" } & GatedSummary)
		| ({ state: "open"; data: Record<string, unknown> } & GatedSummary)
	>(
		astro,
		"gated/entry",
		{
			collection: query.collection,
			...(query.id ? { id: query.id } : {}),
			...(query.slug ? { slug: query.slug } : {}),
		},
		options,
	);
	if (!result) return { state: "unavailable" };
	if (result.state !== "open") return result;
	const { data, state: _open, ...summary } = result;
	if (!(await query.canRead(summary.tier, summary))) return { state: "locked", ...summary };
	return { state: "open", ...summary, data };
}

/**
 * Entries readers with access can open now (early access that has started,
 * and members-only entries), without their content. Use it for a supporters'
 * page; the links go to the site's early-access route.
 */
export async function listEarlyAccess(
	astro: AstroLike,
	filter: { collection?: string; series?: string; limit?: number; membersOnly?: boolean } = {},
	options: ReleasesOptions = {},
): Promise<GatedSummary[]> {
	const result = await hub<{ items: GatedSummary[] }>(astro, "gated/list", filter, options);
	return result?.items ?? [];
}

export interface ReleaseStatus {
	series: string | null;
	/** False when no published series has that slug. */
	found: boolean;
	title?: string | null;
	/** The posting schedule, such as "Mon, Thu 09:00 UTC". */
	schedule?: string | null;
	onHiatus?: boolean;
	hiatusUntil?: string | null;
	hiatusNote?: string | null;
	/** The next scheduled public release, for a countdown. */
	nextRelease?: string | null;
}

type PublicRouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
) => Promise<{ success: boolean; data?: unknown }>;

/**
 * The next release, posting schedule and hiatus of a series (or, without a
 * series, the site's next release), for a banner or countdown. Public data:
 * the page stays cacheable. Null when the plugin can't be reached.
 */
export async function getReleaseStatus(
	astro: AstroLike,
	query: { series?: string } = {},
	options: ReleasesOptions = {},
): Promise<ReleaseStatus | null> {
	const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
	const search = query.series ? `?series=${encodeURIComponent(query.series)}` : "";
	const handler = (astro.locals as { emdash?: { handlePublicPluginApiRoute?: PublicRouteHandler } })
		.emdash?.handlePublicPluginApiRoute;
	if (!handler) return null;
	try {
		const result = await handler(
			pluginId,
			"GET",
			"/status",
			new Request(`http://localhost/_emdash/api/plugins/${pluginId}/status${search}`),
		);
		return result.success ? (result.data as ReleaseStatus) : null;
	} catch (error) {
		console.error("[emdash-releases] status failed:", error);
		return null;
	}
}
