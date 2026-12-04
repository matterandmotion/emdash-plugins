// POST /_emdash/api/auth/readers/verify: { token }
import type { APIRoute } from "astro";
import { handleVerify } from "../handlers.js";

export const prerender = false;

export const POST: APIRoute = (context) => handleVerify(context);
