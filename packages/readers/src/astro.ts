/**
 * Helpers for reader pages: the injected ones, and the site's own when it
 * overrides them. Every reader page varies by visitor, so it must send
 * `Cache-Control: private, no-store` (`noStore(Astro)`) and have no route
 * cache rule.
 */
import {
	confirmDeletion,
	countComments,
	inspectDeletionLink,
	isStaff,
	PAYMENTS_PLUGIN_ID,
	requestDeletion,
} from "./account.js";
import {
	DISPLAY_NAME_ANCHOR,
	DISPLAY_NAME_MAX_LENGTH,
	displayNameUrl,
	needsDisplayName,
	parseDisplayName,
} from "./display-name.js";
import { isSameOrigin, linkAccount } from "./handlers.js";
import { type ErrorCode, errorMessage, isNameError, purgeErrorMessage } from "./messages.js";
import {
	configFromEmDash,
	PATHS,
	PROVIDER_ID,
	ROLE_CONTRIBUTOR,
	type SignUpPolicy,
	safeLocalPath,
} from "./options.js";
import {
	fullRuntime,
	loadSettings,
	type ReadersRuntime,
	readerStores,
	readFields,
	usesExternalAuth,
} from "./server.js";
import { findToken, isTokenShaped } from "./tokens.js";
import { TURNSTILE_FIELD } from "./turnstile.js";

export {
	DISPLAY_NAME_ANCHOR,
	DISPLAY_NAME_MAX_LENGTH,
	displayNameUrl,
	needsDisplayName,
	PATHS,
	parseDisplayName,
	ROLE_CONTRIBUTOR,
	TURNSTILE_FIELD,
};

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	url: URL;
	request?: Request;
	session?: { destroy(): void | Promise<void> } | undefined;
	response?: { headers: Headers; status?: number };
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
	/**
	 * A sign-in token from the emailed link (`?token=`) that still works:
	 * show the confirm button. Null when there's none, or when it's used,
	 * expired or otherwise refused (then `error` says why).
	 */
	token: string | null;
	/**
	 * The address the link was sent to, which is the account it signs in to
	 * (or creates): the confirm page names it. Only the link's holder sees it.
	 */
	linkEmail: string | null;
	/**
	 * Another reader is signed in in this browser: their address. Confirming
	 * the link signs them out here, so the confirm page says so first.
	 */
	switchFrom: string | null;
	/**
	 * The link creates a new account: the confirm form also asks for a display
	 * name (optional). Only the link's holder learns this, after following it.
	 */
	newAccount: boolean;
	/** The longest display name allowed. */
	nameMaxLength: number;
	/** Where to go after signing in (`?next=`, a local path). */
	next: string | null;
	errorCode: string | null;
	/** A plain-language message for `?error=`. */
	error: string | null;
	/**
	 * False when EmDash's runtime or the sign-in settings couldn't be read: the
	 * page can't tell what works, so it asks to try again later.
	 */
	available: boolean;
	/** Reader sign-in is turned off: the Readers plugin (`mm-readers`) is disabled. */
	off: boolean;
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

export type SignInLinkCheck =
	| { ok: true; email: string; newAccount: boolean }
	| {
			ok: false;
			code: Extract<
				ErrorCode,
				"INVALID_TOKEN" | "TOKEN_EXPIRED" | "STAFF_SIGN_IN" | "ACCOUNT_DISABLED"
			>;
	  };

/**
 * What a sign-in link (not used up) would do, as the verify route would
 * decide it: the address it signs in as, and whether it creates the account;
 * or why it won't work.
 */
export async function inspectSignInLink(
	runtime: ReadersRuntime,
	token: unknown,
	now = Date.now(),
): Promise<SignInLinkCheck> {
	const stores = readerStores(runtime.db);
	const found = await findToken(stores.tokens, token, "sign-in", now);
	if (!found) return { ok: false, code: "INVALID_TOKEN" };
	if (found.expired) return { ok: false, code: "TOKEN_EXPIRED" };
	const account = await linkAccount(runtime, stores, found.doc);
	if (!account.ok) return { ok: false, code: "INVALID_TOKEN" };
	const { user } = account;
	if (user && isStaff(user)) return { ok: false, code: "STAFF_SIGN_IN" };
	if (user?.disabled) return { ok: false, code: "ACCOUNT_DISABLED" };
	return { ok: true, email: account.email, newAccount: !user };
}

/**
 * Sets `Referrer-Policy: strict-origin`, for pages whose URL carries a token
 * (`/sign-in?token=`, `/account/delete?token=`): a `Referer` header from the
 * page carries only the site's origin, so the token never leaves in one,
 * whatever the layout loads.
 *
 * Not `no-referrer`: with it, browsers send `Origin: null` on the page's form
 * post, and EmDash's origin check refuses the confirm button (403
 * `CSRF_REJECTED`). `strict-origin` keeps the real `Origin` on same-site posts.
 */
export function noReferrer(astro: Pick<AstroLike, "response">): void {
	astro.response?.headers.set("Referrer-Policy", "strict-origin");
}

/**
 * State for the sign-in page. With `?token=` it also sets
 * `Referrer-Policy: strict-origin` (`noReferrer`); the page must send
 * `Cache-Control: private, no-store` (`noStore(Astro)`).
 */
export async function getSignInState(astro: AstroLike): Promise<SignInPageState> {
	const params = astro.url.searchParams;
	const token = params.get("token");
	let errorCode = params.get("error");
	const next = params.get("next");
	if (token !== null) noReferrer(astro);
	const reader = getReader(astro);
	const facts = await withRuntime(astro, async (runtime) => {
		const config = configFromEmDash(runtime.config);
		const settings = await loadSettings(runtime, config);
		let link: SignInLinkCheck | null = null;
		if (settings.ok && token !== null) {
			try {
				link = await inspectSignInLink(runtime, token);
			} catch (error) {
				console.error("[emdash-readers] couldn't read the sign-in link:", error);
				return null;
			}
		}
		return {
			emailReady: Boolean(runtime.email?.isAvailable()),
			supported: !usesExternalAuth(runtime.config),
			settings,
			link,
		};
	});
	const settings = facts?.settings.ok ? facts.settings.settings : null;
	const off = facts?.settings.ok === false && facts.settings.reason === "off";
	const link = facts?.link ?? null;
	// A link that won't work shows why, and the form to ask for a new one.
	if (link && !link.ok) errorCode = link.code;
	// The page says so itself.
	if (off && errorCode === "SIGN_IN_OFF") errorCode = null;
	const linkEmail = link?.ok ? link.email : null;
	return {
		reader,
		token: link?.ok && isTokenShaped(token) ? token : null,
		linkEmail,
		switchFrom:
			reader && linkEmail && reader.email.toLowerCase() !== linkEmail ? reader.email : null,
		newAccount: link?.ok ? link.newAccount : false,
		nameMaxLength: DISPLAY_NAME_MAX_LENGTH,
		next: next ? safeLocalPath(next, "") || null : null,
		errorCode,
		error: errorMessage(errorCode),
		available: Boolean(facts && (settings || off)),
		off,
		emailReady: facts?.emailReady ?? false,
		supported: facts?.supported ?? true,
		signUp: settings?.signUp ?? "open",
		turnstileSiteKey: settings?.turnstileSiteKey ?? null,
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

/**
 * The account page's message for `?error=`, or null. `section` keeps each
 * section to its own errors: `"data"` (export and deletion) or `"name"` (the
 * display name). Without it, any known code.
 */
export function accountError(
	astro: Pick<AstroLike, "url">,
	section?: "data" | "name",
): { code: string; message: string } | null {
	const code = astro.url.searchParams.get("error");
	if (section && isNameError(code) !== (section === "name")) return null;
	const message = errorMessage(code);
	return code && message ? { code, message } : null;
}

/** What the account page's display-name section shows. */
export interface DisplayNameState {
	/** The current display name, or null. */
	name: string | null;
	/** Staff accounts are named by an administrator in the admin: no form. */
	staff: boolean;
	/** Just saved (`?name=saved`) or removed (`?name=removed`). */
	notice: "saved" | "removed" | null;
	errorCode: string | null;
	error: string | null;
	/** Where to go once a name is saved (`?next=`, a local path), such as the page with the comment form. */
	next: string | null;
	maxLength: number;
	/** Where the form posts. */
	action: string;
	/** The section's `id`, for links to it. */
	anchor: string;
}

export function getDisplayNameState(
	astro: Pick<AstroLike, "url">,
	reader: Pick<Reader, "name" | "role">,
): DisplayNameState {
	const params = astro.url.searchParams;
	const notice = params.get("name");
	const error = accountError(astro, "name");
	const next = params.get("next");
	return {
		name: reader.name,
		staff: isStaff(reader),
		notice: notice === "saved" || notice === "removed" ? notice : null,
		errorCode: error?.code ?? null,
		error: error?.message ?? null,
		next: next ? safeLocalPath(next, "") || null : null,
		maxLength: DISPLAY_NAME_MAX_LENGTH,
		action: PATHS.displayName,
		anchor: DISPLAY_NAME_ANCHOR,
	};
}

/** What the deletion page explains, besides the account itself. */
export interface DeletionNotes {
	/** Comments the reader posted (any status), or null when unknown. They stay, unlinked. */
	commentCount: number | null;
	/** A purge target is `emdash-payments`: Stripe subscriptions are cancelled, Patreon isn't touched. */
	payments: boolean;
}

export type DeletePageState = { status: number; actions: { delete: string; account: string } } & (
	| { view: "redirect"; location: string }
	/** A signed-in reader: what deleting does, and the button that emails the link. */
	| {
			view: "request";
			email: string;
			notes: DeletionNotes;
			errorCode: string | null;
			error: string | null;
	  }
	/** The link is on its way. */
	| { view: "sent"; email: string }
	/** Staff accounts can't delete themselves here. */
	| { view: "staff"; error: string }
	/** From the emailed link: the last step, with the confirm button. */
	| { view: "confirm"; token: string; email: string; notes: DeletionNotes }
	/** The link is used, expired or otherwise refused. */
	| { view: "invalid"; errorCode: string; error: string }
	/** A purge target failed: the account still exists. `token` lets the reader try again. */
	| {
			view: "failed";
			token: string;
			email: string;
			notes: DeletionNotes;
			failed: { pluginId: string; code: string; message: string };
			/** Targets that finished before the failure. */
			done: string[];
			/** Targets not reached. */
			skipped: string[];
	  }
);

function hasPayments(targets: readonly string[]): boolean {
	return targets.includes(PAYMENTS_PLUGIN_ID);
}

const ACTIONS = { delete: PATHS.deleteAccount, account: PATHS.account };

const STATUS: Partial<Record<ErrorCode, number>> = {
	DELETE_LINK_INVALID: 400,
	DELETE_LINK_EXPIRED: 410,
	STAFF_ACCOUNT: 403,
	FOREIGN_ORIGIN: 403,
	DELETE_RATE_LIMITED: 429,
	DELETE_EMAIL_UNAVAILABLE: 503,
	DELETE_EMAIL_FAILED: 502,
	DELETE_FAILED: 500,
	NOT_CONFIGURED: 500,
};

function invalid(code: ErrorCode): DeletePageState {
	return {
		view: "invalid",
		errorCode: code,
		error: errorMessage(code) ?? code,
		status: STATUS[code] ?? 400,
		actions: ACTIONS,
	};
}

/**
 * State for the account-deletion page (`/account/delete`), which handles
 * both steps:
 *
 * - `GET` signed in: what deleting does, and a button that emails a link
 *   (`POST intent=request`);
 * - `GET ?token=`: the confirm button (`POST intent=confirm`), which works
 *   in any browser, signed in or not, since the link proves the address;
 * - on success the session is destroyed (when it's the deleted account's)
 *   and the state is a redirect to `/account/deleted`.
 *
 * Posts must come from this site (`Origin`). The page must send
 * `Cache-Control: private, no-store` and use `status`. With `?token=` this
 * sets `Referrer-Policy: strict-origin` (`noReferrer`).
 */
export async function getDeletePageState(astro: AstroLike): Promise<DeletePageState> {
	const reader = getReader(astro);
	const request = astro.request;
	const method = request?.method.toUpperCase() ?? "GET";
	if (astro.url.searchParams.has("token")) noReferrer(astro);
	const signInFirst: DeletePageState = {
		view: "redirect",
		location: `${PATHS.signIn}?next=${encodeURIComponent(PATHS.deleteAccount)}`,
		status: 303,
		actions: ACTIONS,
	};

	if (method === "POST" && request) {
		const own = fullRuntime((astro.locals as { emdash?: { config?: unknown } }).emdash);
		const emdashConfig = (astro.locals as { emdash?: { config?: unknown } }).emdash?.config;
		if (!isSameOrigin(request, astro.url, own?.config ?? emdashConfig))
			return invalid("FOREIGN_ORIGIN");
		const fields = await readFields(request);

		if (fields.intent === "confirm") {
			const outcome = await withRuntime(astro, async (runtime) => {
				const config = configFromEmDash(runtime.config);
				try {
					return { config, result: await confirmDeletion(runtime, config, fields.token) };
				} catch (error) {
					console.error("[emdash-readers] account deletion failed:", error);
					return null;
				}
			});
			if (!outcome) return invalid("DELETE_FAILED");
			const { config, result } = outcome;
			if (result.kind === "deleted" || result.kind === "already-deleted") {
				// Other sessions of the account stop working on their own: EmDash
				// signs nobody in for a user that no longer exists.
				if (reader?.id === result.userId) await astro.session?.destroy();
				return { view: "redirect", location: PATHS.accountDeleted, status: 303, actions: ACTIONS };
			}
			if (result.kind === "refused") return invalid(result.code);
			const failed = result.purge.failed;
			const code = failed?.error ?? "error";
			return {
				view: "failed",
				token: result.retryToken,
				email: result.email,
				notes: { commentCount: null, payments: hasPayments(config.purgeTargets) },
				failed: { pluginId: failed?.pluginId ?? "", code, message: purgeErrorMessage(code) },
				done: result.purge.steps.filter((step) => step.ok).map((step) => step.pluginId),
				skipped: result.purge.skipped,
				status: 200,
				actions: ACTIONS,
			};
		}

		// intent=request: email a link to the signed-in reader.
		if (!reader) return signInFirst;
		if (isStaff(reader))
			return {
				view: "staff",
				error: errorMessage("STAFF_ACCOUNT") ?? "",
				status: 403,
				actions: ACTIONS,
			};
		const sent = await withRuntime(astro, async (runtime) => {
			const config = configFromEmDash(runtime.config);
			return { config, result: await requestDeletion(runtime, config, reader, astro.url) };
		});
		if (!sent) return invalid("NOT_CONFIGURED");
		if (sent.result.ok)
			return { view: "sent", email: sent.result.email, status: 200, actions: ACTIONS };
		const code = sent.result.code;
		return {
			view: "request",
			email: reader.email,
			notes: { commentCount: null, payments: hasPayments(sent.config.purgeTargets) },
			errorCode: code,
			error: errorMessage(code),
			status: STATUS[code] ?? 400,
			actions: ACTIONS,
		};
	}

	const token = astro.url.searchParams.get("token");
	if (token !== null) {
		if (!isTokenShaped(token)) return invalid("DELETE_LINK_INVALID");
		const checked = await withRuntime(astro, async (runtime) => ({
			config: configFromEmDash(runtime.config),
			link: await inspectDeletionLink(runtime, token),
		}));
		if (!checked) return invalid("NOT_CONFIGURED");
		if (!checked.link.ok) return invalid(checked.link.code);
		return {
			view: "confirm",
			token,
			email: checked.link.email,
			notes: {
				commentCount: checked.link.commentCount,
				payments: hasPayments(checked.config.purgeTargets),
			},
			status: 200,
			actions: ACTIONS,
		};
	}

	if (!reader) return signInFirst;
	if (isStaff(reader))
		return {
			view: "staff",
			error: errorMessage("STAFF_ACCOUNT") ?? "",
			status: 403,
			actions: ACTIONS,
		};
	const facts = await withRuntime(astro, async (runtime) => ({
		config: configFromEmDash(runtime.config),
		commentCount: await countComments(runtime.db, reader.id),
	}));
	return {
		view: "request",
		email: reader.email,
		notes: {
			commentCount: facts?.commentCount ?? null,
			payments: hasPayments(facts?.config.purgeTargets ?? []),
		},
		errorCode: null,
		error: null,
		status: 200,
		actions: ACTIONS,
	};
}
