/**
 * Site-side helpers for early-access and members-only pages. They call the
 * plugin's hub-only routes in-process (readers can't reach those routes over
 * HTTP), and only hand back what an entry is (its title, slug and content)
 * after the site's own access check says yes. Safe by default: a page that
 * renders whatever it gets back can't show an entry to a reader without
 * access.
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

/**
 * What a page may show about a gated entry whether or not the reader has
 * access: when it opens, its series, the tier it needs. Never what it is: no
 * title and no slug (slugs are usually made from the title).
 */
export interface GatedSummary {
	kind: WindowKind;
	collection: string;
	id: string;
	series: string | null;
	/** The tier needed, or null when neither the entry, its series nor the settings name one. */
	tier: string | null;
	/** When readers with access can open it (early access only). */
	earlyAccessAt: string | null;
	/** The scheduled public release (early access only). */
	releaseAt: string | null;
	/**
	 * When readers with access could first open it: early access started (or
	 * the entry was scheduled, if later), or the members-only entry was first
	 * marked. Feeds use it as the item's date.
	 */
	openAt: string | null;
}

/** A gated entry the reader may open: the summary plus what it is. */
export interface GatedEntry extends GatedSummary {
	slug: string | null;
	title: string | null;
}

/**
 * The site's access check. It gets the summary only (never the title), and
 * the content or title is handed back only when it says yes.
 */
export type CanRead = (tier: string | null, entry: GatedSummary) => boolean | Promise<boolean>;

/**
 * The answer of `getEarlyEntry()`. Only the `open` state says anything about
 * the entry (`title`, `slug`, `data` and the summary); reading them in any
 * other state is a type error, and they aren't there at run time either.
 */
export type EarlyEntryResult =
	/**
	 * Nothing this reader can open: no early-access or members-only entry by
	 * that slug, one whose early access hasn't started, or one the access check
	 * refused (or a reader who isn't signed in). One answer for all three, with
	 * nothing in it, so a page renders the same for each and a guessed slug
	 * can't confirm that an unpublished entry exists.
	 */
	| { state: "locked" }
	/** Already public: redirect to `url`. */
	| { state: "released"; url: string | null }
	/** The reader may read it: `data` holds the entry's latest fields. */
	| ({ state: "open"; data: Record<string, unknown> } & GatedEntry)
	/** The plugin couldn't be reached. */
	| { state: "unavailable" };

/** One entry of `listEarlyAccess()`: with its title and slug only when `canRead` said yes. */
export type EarlyAccessItem =
	| ({ state: "open" } & GatedEntry)
	| ({ state: "locked" } & GatedSummary);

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

/** What the hub routes answer: titles and slugs included (they're hub-only). */
type HubEntry = GatedEntry & Record<string, unknown>;
type HubEntryResult =
	| { state: "not-found" }
	| { state: "released"; url?: string | null }
	| ({ state: "not-yet" } & Partial<HubEntry>)
	| ({ state: "open"; data?: Record<string, unknown> } & HubEntry);

/**
 * The summary of a hub answer, field by field: whatever else the answer holds
 * (a title, a slug, a field added later) never reaches a reader without access.
 */
function summaryOf(entry: Partial<GatedSummary>): GatedSummary {
	return {
		kind: entry.kind === "members" ? "members" : "early",
		collection: String(entry.collection ?? ""),
		id: String(entry.id ?? ""),
		series: entry.series ?? null,
		tier: entry.tier ?? null,
		earlyAccessAt: entry.earlyAccessAt ?? null,
		releaseAt: entry.releaseAt ?? null,
		openAt: entry.openAt ?? null,
	};
}

function entryOf(entry: Partial<GatedEntry>): GatedEntry {
	return { ...summaryOf(entry), slug: entry.slug ?? null, title: entry.title ?? null };
}

/**
 * The entry behind an early-access or members-only page.
 *
 * `canRead(tier, summary)` is the site's access check (for example
 * `emdash-payments`' `tierCheck()`). It's only called when the entry is open,
 * and the entry is only described when it says yes. Anything else the reader
 * can't open (no such entry, not open yet, refused) is one `locked` answer
 * with nothing in it: render one page for it, with one status, so a page
 * can't show an entry to the wrong reader or confirm a guessed slug.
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
 * // "locked": the same "for supporters" page whatever the slug.
 * ---
 * ```
 */
export async function getEarlyEntry(
	astro: AstroLike,
	query: {
		collection: string;
		slug?: string;
		id?: string;
		canRead: CanRead;
	},
	options: ReleasesOptions = {},
): Promise<EarlyEntryResult> {
	const result = await hub<HubEntryResult>(
		astro,
		"gated/entry",
		{
			collection: query.collection,
			...(query.id ? { id: query.id } : {}),
			...(query.slug ? { slug: query.slug } : {}),
		},
		options,
	);
	switch (result?.state) {
		case "not-found":
		case "not-yet":
			return { state: "locked" };
		case "released":
			return { state: "released", url: result.url ?? null };
		case "open": {
			const summary = summaryOf(result);
			// Without a check (a JavaScript caller that left it out), nobody may read it.
			const readable =
				typeof query.canRead === "function" && (await query.canRead(summary.tier, summary));
			if (!readable) return { state: "locked" };
			return { state: "open", ...entryOf(result), data: result.data ?? {} };
		}
		default:
			return { state: "unavailable" };
	}
}

/**
 * Entries readers with access can open now (early access that has started,
 * and members-only entries), newest first by `openAt`, without their content,
 * for a supporters' page or private feed.
 *
 * Each entry goes through `canRead(tier, summary)`, like `getEarlyEntry()`'s.
 * Entries it says yes to come back `open`, with their title and slug for a
 * link to the site's early-access route; the rest come back `locked`, with no
 * title or slug, so a page can count them ("3 more for supporters") but not
 * name them. `canRead: () => false` gives counts only.
 *
 * ```astro
 * const items = await listEarlyAccess(Astro, { collection: "chapters", canRead: tierCheck(Astro) });
 * const open = items.filter((item) => item.state === "open");
 * ```
 */
export async function listEarlyAccess(
	astro: AstroLike,
	query: {
		collection?: string;
		series?: string;
		limit?: number;
		membersOnly?: boolean;
		canRead: CanRead;
	},
	options: ReleasesOptions = {},
): Promise<EarlyAccessItem[]> {
	const { canRead, ...filter } = query ?? ({} as Partial<typeof query>);
	const result = await hub<{ items?: HubEntry[] }>(astro, "gated/list", filter, options);
	const items = Array.isArray(result?.items) ? result.items : [];
	return Promise.all(
		items.map(async (item): Promise<EarlyAccessItem> => {
			const summary = summaryOf(item);
			// Without a check (a JavaScript caller that left it out), nothing is readable.
			const readable = typeof canRead === "function" && (await canRead(summary.tier, summary));
			return readable ? { state: "open", ...entryOf(item) } : { state: "locked", ...summary };
		}),
	);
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
