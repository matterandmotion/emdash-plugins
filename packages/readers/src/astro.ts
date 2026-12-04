/**
 * Helpers for reader pages: the injected ones, and the site's own when it
 * overrides them. Every reader page varies by visitor, so it must send
 * `Cache-Control: private, no-store` (`noStore(Astro)`) and have no route
 * cache rule.
 */
import { errorMessage } from "./messages.js";
import {
	configFromEmDash,
	PATHS,
	PROVIDER_ID,
	ROLE_CONTRIBUTOR,
	type SignUpPolicy,
	safeLocalPath,
} from "./options.js";
import { fullRuntime, loadSettings, type ReadersRuntime, usesExternalAuth } from "./server.js";
import { isTokenShaped } from "./tokens.js";
import { TURNSTILE_FIELD } from "./turnstile.js";

export { PATHS, ROLE_CONTRIBUTOR, TURNSTILE_FIELD };

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	url: URL;
	response?: { headers: Headers };
}

export interface Reader {
	id: string;
	email: string;
	name: string | null;
	role: number;
	createdAt: Date | string | null;
}

/** Marks the response as personal: never stored by any cache. */
export function noStore(astro: Pick<AstroLike, "response">): void {
	astro.response?.headers.set("Cache-Control", "private, no-store");
}

/** The signed-in user (any role), or null. */
export function getReader(astro: Pick<AstroLike, "locals">): Reader | null {
	const user = (astro.locals as { user?: Partial<Reader> | null }).user;
	if (!user?.id || typeof user.email !== "string") return null;
	return {
		id: user.id,
		email: user.email,
		name: typeof user.name === "string" ? user.name : null,
		role: typeof user.role === "number" ? user.role : 0,
		createdAt: user.createdAt ?? null,
	};
}

/**
 * Runs `fn` with EmDash's runtime: the request's own when it has the full one
 * (signed-in visitors), otherwise through `withEmDashRuntime`, since
 * anonymous page requests get a reduced `locals.emdash`.
 */
export async function withRuntime<T>(
	astro: Pick<AstroLike, "locals">,
	fn: (runtime: ReadersRuntime) => Promise<T>,
): Promise<T | null> {
	try {
		const own = fullRuntime((astro.locals as { emdash?: unknown }).emdash);
		if (own) return await fn(own);
		const { withEmDashRuntime } = await import("emdash/middleware");
		return await withEmDashRuntime((runtime) => fn(runtime as unknown as ReadersRuntime));
	} catch (error) {
		console.error("[emdash-readers] runtime unavailable:", error);
		return null;
	}
}

export interface SignInPageState {
	/** The signed-in visitor, if any. */
	reader: Reader | null;
	/** A sign-in token from the emailed link (`?token=`): show the confirm button. */
	token: string | null;
	/** Where to go after signing in (`?next=`, a local path). */
	next: string | null;
	errorCode: string | null;
	/** A plain-language message for `?error=`. */
	error: string | null;
	/** False when EmDash's runtime couldn't be reached (the page can't tell what works). */
	available: boolean;
	/** False when the site has no email provider: no link can be sent. */
	emailReady: boolean;
	/** False when the site's admin uses an external sign-in (such as Cloudflare Access). */
	supported: boolean;
	signUp: SignUpPolicy;
	/** Show the Turnstile widget with this site key. */
	turnstileSiteKey: string | null;
	/** Where the forms post. */
	actions: { send: string; verify: string; signOut: string };
}

export async function getSignInState(astro: AstroLike): Promise<SignInPageState> {
	const params = astro.url.searchParams;
	const token = params.get("token");
	const errorCode = params.get("error");
	const next = params.get("next");
	const facts = await withRuntime(astro, async (runtime) => {
		const config = configFromEmDash(runtime.config);
		const settings = await loadSettings(runtime, config);
		return {
			emailReady: Boolean(runtime.email?.isAvailable()),
			supported: !usesExternalAuth(runtime.config),
			signUp: settings.signUp,
			turnstileSiteKey: settings.turnstileSiteKey,
		};
	});
	return {
		reader: getReader(astro),
		token: isTokenShaped(token) ? token : null,
		next: next ? safeLocalPath(next, "") || null : null,
		errorCode,
		error: errorMessage(errorCode),
		available: facts !== null,
		emailReady: facts?.emailReady ?? false,
		supported: facts?.supported ?? true,
		signUp: facts?.signUp ?? "open",
		turnstileSiteKey: facts?.turnstileSiteKey ?? null,
		actions: {
			send: `/_emdash/api/auth/${PROVIDER_ID}/send`,
			verify: `/_emdash/api/auth/${PROVIDER_ID}/verify`,
			signOut: PATHS.signOut,
		},
	};
}

/** A readable role name. */
export function roleName(role: number): string {
	if (role >= 50) return "Administrator";
	if (role >= 40) return "Editor";
	if (role >= 30) return "Author";
	if (role >= 20) return "Contributor";
	return "Reader";
}
