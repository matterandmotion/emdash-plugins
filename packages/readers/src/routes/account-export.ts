// /account/export (injected by the readers integration). POST from this site
// downloads the signed-in reader's data as JSON; GET leads to the account page.
import type { APIRoute } from "astro";
import { handleExport } from "../account.js";
import { PATHS } from "../options.js";

export const prerender = false;

export const POST: APIRoute = (context) => handleExport(context);

export const GET: APIRoute = () =>
	new Response(null, {
		status: 303,
		headers: { location: PATHS.account, "cache-control": "private, no-store" },
	});
