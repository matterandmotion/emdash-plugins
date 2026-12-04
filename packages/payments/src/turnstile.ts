/**
 * Cloudflare Turnstile server-side validation (siteverify), for guest
 * checkouts when the site sets `turnstileSecretKey`. The site's support page
 * renders the widget with its own site key and sends the token it gets as
 * `turnstileToken`; a token is valid for five minutes and for one check.
 *
 * Docs: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN_LENGTH = 2048;

export interface TurnstileResult {
	ok: boolean;
	/** Siteverify `error-codes`, or our own `missing-input-response` / `siteverify-unavailable`. */
	codes: string[];
}

interface Fetcher {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

export async function verifyTurnstile(
	http: Fetcher,
	input: { secret: string; token: unknown; remoteIp?: string | null },
): Promise<TurnstileResult> {
	const token = typeof input.token === "string" ? input.token.trim() : "";
	if (!token) return { ok: false, codes: ["missing-input-response"] };
	if (token.length > MAX_TOKEN_LENGTH) return { ok: false, codes: ["invalid-input-response"] };
	const body = new URLSearchParams({ secret: input.secret, response: token });
	if (input.remoteIp) body.set("remoteip", input.remoteIp);
	try {
		const response = await http.fetch(SITEVERIFY_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});
		const data = (await response.json().catch(() => null)) as {
			success?: unknown;
			"error-codes"?: unknown;
		} | null;
		const codes = Array.isArray(data?.["error-codes"])
			? data["error-codes"].filter((code): code is string => typeof code === "string")
			: [];
		if (!response.ok || !data) {
			return { ok: false, codes: codes.length > 0 ? codes : ["siteverify-unavailable"] };
		}
		return { ok: data.success === true, codes };
	} catch {
		return { ok: false, codes: ["siteverify-unavailable"] };
	}
}
