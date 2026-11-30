import type { APIRoute } from "astro";
import { episodeFeedResponse } from "../../lib/episode-feed";

export const GET: APIRoute = ({ site, url }) =>
	episodeFeedResponse((site ?? new URL(url.origin)).href, "json");
