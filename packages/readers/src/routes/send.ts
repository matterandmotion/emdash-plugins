// POST /_emdash/api/auth/readers/send: { email, next?, cf-turnstile-response? }
import type { APIRoute } from "astro";
import { handleSend } from "../handlers.js";

export const prerender = false;

export const POST: APIRoute = (context) => handleSend(context);
