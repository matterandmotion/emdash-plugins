// /sign-out (injected by the readers integration). POST from this site signs out;
// GET leads to the account page, which has the sign-out button.
import type { APIRoute } from "astro";
import { handleSignOut } from "../handlers.js";
import { PATHS } from "../options.js";

export const prerender = false;

export const POST: APIRoute = (context) => handleSignOut(context);

export const GET: APIRoute = () =>
	new Response(null, {
		status: 303,
		headers: { location: PATHS.account, "cache-control": "private, no-store" },
	});
