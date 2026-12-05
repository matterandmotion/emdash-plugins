/**
 * `@matterandmotion/emdash-readers/browser`: for pages whose comment area is
 * decided in the browser, such as pages served from a shared cache, where
 * the server render can't know who is signed in. Import it in a `<script>`:
 *
 * ```js
 * import { displayNameUrl, fetchSignedInUser, needsDisplayName } from "@matterandmotion/emdash-readers/browser";
 *
 * const user = await fetchSignedInUser();
 * if (needsDisplayName(user)) {
 *   // Show "Set a display name to comment" with a link to displayNameUrl(location.pathname)
 *   // instead of the comment form, which would fail.
 * }
 * ```
 *
 * It has no server imports. `fetchSignedInUser()` asks EmDash's own
 * `GET /_emdash/api/auth/me`, which answers for the session cookie (EmDash's
 * visual-editing toolbar uses it the same way) and `401` when nobody is
 * signed in. That's one request per call, so call it when it matters (for
 * example when the visitor opens the comment form), not on every page view.
 */
export {
	DISPLAY_NAME_ANCHOR,
	DISPLAY_NAME_MAX_LENGTH,
	type DisplayNameError,
	type DisplayNameResult,
	displayNameUrl,
	needsDisplayName,
	parseDisplayName,
} from "./display-name.js";

/** EmDash's "who am I" route. */
export const ME_PATH = "/_emdash/api/auth/me";

/** The signed-in user, as far as the comment area needs it. */
export interface SignedInUser {
	id: string;
	email: string;
	name: string | null;
	role: number;
}

/**
 * The signed-in user (any role), or null when nobody is signed in or the
 * check fails. `path` is EmDash's `auth/me` route (change it under a base
 * path); `fetch` replaces the global one (tests).
 */
export async function fetchSignedInUser(
	options: { path?: string; fetch?: typeof fetch } = {},
): Promise<SignedInUser | null> {
	const doFetch = options.fetch ?? fetch;
	try {
		const response = await doFetch(options.path ?? ME_PATH, {
			credentials: "same-origin",
			headers: { "X-EmDash-Request": "1" },
		});
		if (!response.ok) return null;
		const body = (await response.json()) as { data?: Partial<SignedInUser> } | null;
		const data = body?.data;
		if (!data || typeof data.id !== "string" || typeof data.email !== "string") return null;
		return {
			id: data.id,
			email: data.email,
			name: typeof data.name === "string" ? data.name : null,
			role: typeof data.role === "number" ? data.role : 0,
		};
	} catch {
		return null;
	}
}
