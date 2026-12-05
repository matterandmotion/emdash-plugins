// /account/name (injected by the readers integration). POST from this site
// sets, changes or removes the signed-in reader's display name; GET leads to
// the account page's display-name section.
import type { APIRoute } from "astro";
import { DISPLAY_NAME_ANCHOR } from "../display-name.js";
import { PATHS } from "../options.js";
import { handleDisplayName } from "../profile.js";

export const prerender = false;

export const POST: APIRoute = (context) => handleDisplayName(context);

export const GET: APIRoute = () =>
	new Response(null, {
		status: 303,
		headers: {
			location: `${PATHS.account}#${DISPLAY_NAME_ANCHOR}`,
			"cache-control": "private, no-store",
		},
	});
