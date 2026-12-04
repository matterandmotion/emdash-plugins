/**
 * Site-side helpers: the signed-in reader's bookmark state for a page, their
 * "continue reading" list and their bookmarks. They call the plugin's reader
 * routes in-process, as the signed-in user, and resolve entries through
 * EmDash's own queries, so only published entries come back.
 *
 * Pages that use them vary by reader, so they must never be cached: call
 * `noStore(Astro)` and give them no route cache rule. For pages that should
 * stay cacheable, use the browser script (`@matterandmotion/emdash-bookmarks/browser`)
 * instead, which loads the state after the page.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

import { type ContentEntry, getEmDashEntry } from "emdash";

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	response?: { headers: Headers };
}

export interface BookmarksOptions {
	/** The plugin's ID: `mm-bookmarks` for config installs, `r_…` for registry installs. */
	pluginId?: string;
}

export interface Progress {
	collection: string;
	/** The series the entry belongs to, or null for progress kept on the entry itself. */
	series: string | null;
	/** The last entry read. */
	id: string;
	/** Where in it, as the site recorded it (a page index, a scroll fraction…), or null. */
	position: number | null;
	updatedAt: string;
}

export interface Bookmark {
	collection: string;
	id: string;
	series: string | null;
	createdAt: string;
}

export interface Follow {
	collection: string;
	/** Null when the whole collection is followed. */
	series: string | null;
	createdAt: string;
}

export interface BookmarkState {
	signedIn: boolean;
	/** False when the plugin couldn't be reached; the rest is then empty. */
	available: boolean;
	bookmarked: boolean;
	/** Null when no series was asked about. */
	followsSeries: boolean | null;
	followsCollection: boolean;
	/** Progress in the series (or, without one, in the entry). */
	progress: Progress | null;
}

export interface ResolvedProgress<D = Record<string, unknown>> extends Progress {
	entry: ContentEntry<D>;
}

export interface ResolvedBookmark<D = Record<string, unknown>> extends Bookmark {
	entry: ContentEntry<D>;
}

type RouteCaller = {
	id: string;
	email: string;
	name: string | null;
	role: number;
	createdAt: string | Date;
};

type RouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
	user?: RouteCaller | null,
) => Promise<{ success: boolean; data?: unknown }>;

const DEFAULT_PLUGIN_ID = "mm-bookmarks";

/** The base URL of the plugin's routes, for browser code. */
export function bookmarksEndpoint(options: BookmarksOptions = {}): string {
	return `/_emdash/api/plugins/${options.pluginId ?? DEFAULT_PLUGIN_ID}`;
}

/** Marks the response as personal: never stored by any cache. */
export function noStore(astro: AstroLike): void {
	astro.response?.headers.set("Cache-Control", "private, no-store");
}

function signedInUser(astro: AstroLike): RouteCaller | null {
	const user = (astro.locals as { user?: Record<string, unknown> | null }).user;
	if (!user || typeof user.id !== "string" || typeof user.role !== "number") return null;
	const createdAt = user.createdAt;
	return {
		id: user.id,
		email: typeof user.email === "string" ? user.email : "",
		name: typeof user.name === "string" ? user.name : null,
		role: user.role,
		createdAt:
			createdAt instanceof Date || typeof createdAt === "string"
				? createdAt
				: new Date(0).toISOString(),
	};
}

/** Calls a reader route as the signed-in user. Null when signed out or unreachable. */
async function asReader<T>(
	astro: AstroLike,
	user: RouteCaller,
	route: string,
	body: Record<string, unknown>,
	options: BookmarksOptions,
): Promise<T | null> {
	const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
	const path = `/${route}`;
	const request = () =>
		new Request(`http://localhost${bookmarksEndpoint(options)}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		const direct = (astro.locals as { emdash?: { handlePluginApiRoute?: RouteHandler } }).emdash
			?.handlePluginApiRoute;
		let result: { success: boolean; data?: unknown };
		if (direct) {
			result = await direct(pluginId, "POST", path, request(), user);
		} else {
			const { withEmDashRuntime } = await import("emdash/middleware");
			result = (await withEmDashRuntime((runtime) =>
				runtime.handlePluginApiRoute(pluginId, "POST", path, request(), user),
			)) as { success: boolean; data?: unknown };
		}
		const data = result.success ? (result.data as (T & { ok?: boolean }) | null) : null;
		return data && data.ok !== false ? data : null;
	} catch (error) {
		console.error(`[emdash-bookmarks] ${route} failed:`, error);
		return null;
	}
}

/**
 * The signed-in reader's state for one entry: bookmarked or not, whether they
 * follow its series and collection, and their progress in the series.
 *
 * ```astro
 * ---
 * noStore(Astro);
 * const state = await getBookmarkState(Astro, { collection: "chapters", id, series });
 * ---
 * <button aria-pressed={String(state.bookmarked)}>Bookmark</button>
 * ```
 */
export async function getBookmarkState(
	astro: AstroLike,
	query: { collection: string; id?: string; series?: string | null },
	options: BookmarksOptions = {},
): Promise<BookmarkState> {
	const empty = {
		bookmarked: false,
		followsSeries: query.series ? false : null,
		followsCollection: false,
		progress: null,
	};
	const user = signedInUser(astro);
	if (!user) return { signedIn: false, available: true, ...empty };
	const result = await asReader<{
		bookmarked: string[];
		followsSeries: boolean | null;
		followsCollection: boolean;
		progress: Progress | null;
	}>(
		astro,
		user,
		"state",
		{
			collection: query.collection,
			...(query.id ? { id: query.id } : {}),
			...(query.series ? { series: query.series } : {}),
		},
		options,
	);
	if (!result) return { signedIn: true, available: false, ...empty };
	return {
		signedIn: true,
		available: true,
		bookmarked: query.id ? result.bookmarked.includes(query.id) : false,
		followsSeries: result.followsSeries,
		followsCollection: result.followsCollection,
		progress: result.progress,
	};
}

async function resolve<D, T extends { collection: string; id: string }>(
	items: T[],
): Promise<Array<T & { entry: ContentEntry<D> }>> {
	const entries = await Promise.all(
		items.map(async (item) => {
			try {
				return (await getEmDashEntry<string, D>(item.collection, item.id)).entry;
			} catch {
				return null;
			}
		}),
	);
	const resolved: Array<T & { entry: ContentEntry<D> }> = [];
	items.forEach((item, index) => {
		const entry = entries[index];
		if (entry) resolved.push({ ...item, entry: entry as ContentEntry<D> });
	});
	return resolved;
}

/**
 * "Continue reading": the reader's most recent progress per series, newest
 * first, each with its entry. Entries that are no longer published are left
 * out. Empty when signed out.
 *
 * ```astro
 * ---
 * noStore(Astro);
 * const reading = await getContinueReading(Astro, { limit: 6 });
 * ---
 * {reading.map((item) => <a href={`/chapters/${item.entry.id}`}>{item.entry.data.title}</a>)}
 * ```
 */
export async function getContinueReading<D = Record<string, unknown>>(
	astro: AstroLike,
	query: { limit?: number } = {},
	options: BookmarksOptions = {},
): Promise<Array<ResolvedProgress<D>>> {
	const user = signedInUser(astro);
	if (!user) return [];
	const limit = Math.max(1, Math.min(query.limit ?? 10, 40));
	// Ask for a few more, in case some entries were unpublished since.
	const page = await asReader<{ items: Progress[] }>(
		astro,
		user,
		"progress/list",
		{ limit: Math.min(limit + 10, 50) },
		options,
	);
	return (await resolve<D, Progress>(page?.items ?? [])).slice(0, limit);
}

/**
 * The reader's bookmarks, newest first, each with its entry (unpublished ones
 * are left out). Pass `cursor` from a previous result for the next page.
 */
export async function getBookmarks<D = Record<string, unknown>>(
	astro: AstroLike,
	query: { collection?: string; limit?: number; cursor?: string | null } = {},
	options: BookmarksOptions = {},
): Promise<{ items: Array<ResolvedBookmark<D>>; cursor: string | null }> {
	const user = signedInUser(astro);
	if (!user) return { items: [], cursor: null };
	const page = await asReader<{ items: Bookmark[]; cursor: string | null }>(
		astro,
		user,
		"bookmarks/list",
		{
			...(query.collection ? { collection: query.collection } : {}),
			limit: Math.max(1, Math.min(query.limit ?? 20, 50)),
			...(query.cursor ? { cursor: query.cursor } : {}),
		},
		options,
	);
	if (!page) return { items: [], cursor: null };
	return { items: await resolve<D, Bookmark>(page.items), cursor: page.cursor };
}

/** What the reader follows, newest first. */
export async function getFollows(
	astro: AstroLike,
	query: { limit?: number; cursor?: string | null } = {},
	options: BookmarksOptions = {},
): Promise<{ items: Follow[]; cursor: string | null }> {
	const user = signedInUser(astro);
	if (!user) return { items: [], cursor: null };
	const page = await asReader<{ items: Follow[]; cursor: string | null }>(
		astro,
		user,
		"follows/list",
		{
			limit: Math.max(1, Math.min(query.limit ?? 20, 50)),
			...(query.cursor ? { cursor: query.cursor } : {}),
		},
		options,
	);
	return page ? { items: page.items, cursor: page.cursor } : { items: [], cursor: null };
}
