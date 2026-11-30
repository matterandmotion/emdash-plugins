/**
 * Site-side helpers. Server code (pages, endpoints) reads counts and top lists
 * in-process through EmDash's public plugin route handler; the browser part
 * lives in `Engagement.astro`.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

export interface AstroLike {
	locals: unknown;
	request: Request;
}

export interface EngagementOptions {
	/** The plugin's ID: `mm-engagement` for config installs, `r_…` for registry installs. */
	pluginId?: string;
}

export interface EntryCounts {
	likes: number;
	views: number;
}

type PublicRouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
) => Promise<{ success: boolean; data?: unknown }>;

/** The base URL of the plugin's routes, for browser code. */
export function engagementEndpoint(options: EngagementOptions = {}): string {
	return `/_emdash/api/plugins/${options.pluginId ?? "mm-engagement"}`;
}

async function get<T>(
	astro: AstroLike,
	route: string,
	query: Record<string, string>,
	options: EngagementOptions,
): Promise<T | null> {
	const emdash = (astro.locals as { emdash?: { handlePublicPluginApiRoute?: PublicRouteHandler } })
		.emdash;
	const handler = emdash?.handlePublicPluginApiRoute;
	if (!handler) return null;
	const pluginId = options.pluginId ?? "mm-engagement";
	const url = new URL(`${engagementEndpoint(options)}/${route}`, astro.request.url);
	for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
	const result = await handler(pluginId, "GET", `/${route}`, new Request(url, { method: "GET" }));
	return result.success ? (result.data as T) : null;
}

/**
 * Most-viewed or most-liked entries, as `{ id, likes, views }`. Look the IDs up
 * with `getEmDashEntry` (which returns only published entries) before showing them.
 */
export async function getTopEntries(
	astro: AstroLike,
	input: { collection: string; by?: "views" | "likes"; period?: "all" | "week"; limit?: number },
	options: EngagementOptions = {},
): Promise<Array<{ id: string } & EntryCounts>> {
	const data = await get<{ entries: Array<{ id: string } & EntryCounts> }>(
		astro,
		"top",
		{
			collection: input.collection,
			by: input.by ?? "views",
			period: input.period ?? "all",
			limit: String(input.limit ?? 10),
		},
		options,
	);
	return data?.entries ?? [];
}

/** All-time likes and views for up to 50 entries of one collection. */
export async function getCounts(
	astro: AstroLike,
	input: { collection: string; ids: readonly string[] },
	options: EngagementOptions = {},
): Promise<Record<string, EntryCounts>> {
	if (input.ids.length === 0) return {};
	const data = await get<{ counts: Record<string, EntryCounts> }>(
		astro,
		"counts",
		{ collection: input.collection, ids: input.ids.slice(0, 50).join(",") },
		options,
	);
	return data?.counts ?? {};
}
