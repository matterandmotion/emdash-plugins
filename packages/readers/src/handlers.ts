/**
 * The sign-in routes: `POST /_emdash/api/auth/readers/send` and
 * `POST /_emdash/api/auth/readers/verify`, plus the integration's
 * `POST /sign-out`.
 *
 * Both auth routes are listed in the provider's `publicRoutes`, so EmDash's
 * middleware lets anonymous visitors in and checks the `Origin` of every
 * POST (CSRF). On sites whose admin signs in through an external provider,
 * EmDash answers them with `400 NOT_SUPPORTED` before they run.
 *
 * Both read the admin settings from the `mm-readers` plugin first and refuse
 * when they can't (`SIGN_IN_OFF` when the plugin is disabled,
 * `SIGN_IN_UNAVAILABLE` otherwise), without using a link up.
 */
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import type { APIContext } from "astro";
import { after } from "emdash";
import { apiError, apiSuccess, getPublicOrigin } from "emdash/api/route-utils";
import { parseDisplayName } from "./display-name.js";
import { buildSignInEmail } from "./email.js";
import {
	checkSendLimits,
	clientIp,
	clientNetwork,
	countSiteEmail,
	siteCapReached,
	trustedProxyHeaders,
} from "./limits.js";
import { type ErrorCode, MESSAGES } from "./messages.js";
import { configFromEmDash, isStaffRole, PATHS, ROLE_SUBSCRIBER, safeLocalPath } from "./options.js";
import {
	callPlugin,
	fullRuntime,
	isFormPost,
	loadSettings,
	pruneReaderStorage,
	type ReaderStores,
	type ReadersRuntime,
	readerStores,
	readFields,
	type SettingsResult,
	siteName,
	siteOrigin,
	siteSalt,
} from "./server.js";
import { startReaderSession } from "./session.js";
import { canSignUp, normalizeEmail, type ReaderSettings } from "./settings.js";
import {
	consumeToken,
	hashToken,
	issueToken,
	isTokenShaped,
	linkMatchesAddress,
	type TokenDoc,
} from "./tokens.js";
import { TURNSTILE_FIELD, type TurnstileResult } from "./turnstile.js";

/** The answer to every accepted send, whatever the address. */
export const SENT_MESSAGE =
	"If this address can sign in here, a sign-in link is on its way. It expires in 15 minutes.";

const NO_STORE = { "cache-control": "private, no-store" };

function redirect(location: string, extra: Record<string, string> = {}): Response {
	return new Response(null, { status: 303, headers: { location, ...NO_STORE, ...extra } });
}

function fail(
	form: boolean,
	code: ErrorCode,
	status: number,
	next: string | null,
	headers: Record<string, string> = {},
	/** A link that still works: a form post goes back to its confirm page. */
	token: string | null = null,
): Response {
	if (form) {
		const params = new URLSearchParams({ error: code });
		if (next) params.set("next", next);
		if (token) params.set("token", token);
		return redirect(`${PATHS.signIn}?${params}`, headers);
	}
	const response = apiError(code, MESSAGES[code], status);
	for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
	return response;
}

/** Refuses a request whose settings couldn't be read: sign-in is off, or try again. */
function settingsFailure(
	form: boolean,
	result: Extract<SettingsResult, { ok: false }>,
	next: string | null,
	token: string | null = null,
): Response {
	return result.reason === "off"
		? fail(form, "SIGN_IN_OFF", 403, next)
		: fail(form, "SIGN_IN_UNAVAILABLE", 503, next, { "retry-after": "60" }, token);
}

type Context = Pick<APIContext, "request" | "locals" | "url"> & {
	session?: APIContext["session"];
};

export type DeliveryResult = "sent" | "skipped" | "capped";

/**
 * Looks the address up and, when it may sign in and the site's hourly cap
 * allows another email, stores a token and sends the link.
 */
export async function deliverSignInLink(
	runtime: ReadersRuntime,
	stores: ReaderStores,
	settings: ReaderSettings,
	input: { email: string; next: string | null; origin: string; siteName: string; salt: string },
	now = Date.now(),
): Promise<DeliveryResult> {
	const adapter = createKyselyAdapter(runtime.db);
	const user = await adapter.getUserByEmail(input.email);
	if (user) {
		// Staff sign in through the admin; disabled accounts get nothing.
		if (user.disabled || isStaffRole(user.role)) return "skipped";
	} else if (!canSignUp(input.email, settings)) {
		return "skipped";
	}
	// Only emails actually sent count against the cap.
	if (!(await countSiteEmail(stores.limits, settings.signInEmailsPerHour, now))) {
		console.warn("[emdash-readers] the hourly cap on sign-in emails is reached; one wasn't sent");
		return "capped";
	}
	const token = await issueToken(
		stores.tokens,
		{ email: input.email, userId: user?.id ?? null, next: input.next, salt: input.salt },
		now,
	);
	const link = `${input.origin}${PATHS.signIn}?token=${encodeURIComponent(token)}`;
	const message = buildSignInEmail({
		to: input.email,
		link,
		siteName: input.siteName,
		newAccount: !user,
	});
	try {
		if (!runtime.email) throw new Error("No email provider");
		// "system" keeps the token out of email:beforeSend/afterSend plugin hooks, as core does.
		await runtime.email.send(message, "system");
	} catch (error) {
		await stores.tokens.deleteMany([await hashToken(token)]);
		throw error;
	}
	return "sent";
}

/** Deletes expired tokens and rate-limit windows on 5% of sends (sign-ins and the cron always do). */
async function maybePrune(stores: ReaderStores): Promise<void> {
	if (Math.random() >= 0.05) return;
	await pruneReaderStorage(stores);
}

export async function handleSend(context: Context): Promise<Response> {
	const { request, url } = context;
	const runtime = fullRuntime((context.locals as { emdash?: unknown }).emdash);
	const form = isFormPost(request);
	if (!runtime) return fail(form, "NOT_CONFIGURED", 500, null);
	const config = configFromEmDash(runtime.config);
	const fields = await readFields(request);
	const next = fields.next ? safeLocalPath(fields.next, "") || null : null;
	const email = normalizeEmail(fields.email);
	if (!email) return fail(form, "INVALID_EMAIL", 400, next);

	const loaded = await loadSettings(runtime, config);
	if (!loaded.ok) return settingsFailure(form, loaded, next);
	const { settings } = loaded;
	const ip = clientIp(request, trustedProxyHeaders(runtime.config));
	if (settings.turnstileSiteKey) {
		const check = await callPlugin<TurnstileResult>(runtime, config, "turnstile/verify", {
			token: fields[TURNSTILE_FIELD] ?? fields.turnstileToken ?? "",
			remoteIp: ip,
		});
		if (!check?.ok) return fail(form, "TURNSTILE_FAILED", 400, next);
	}

	const stores = readerStores(runtime.db);
	const now = Date.now();
	const cap = await siteCapReached(stores.limits, settings.signInEmailsPerHour, now);
	if (cap.reached)
		return fail(form, "SITE_RATE_LIMITED", 429, next, { "retry-after": String(cap.retryAfter) });
	const salt = await siteSalt(stores.state);
	const limit = await checkSendLimits(
		stores.limits,
		{ salt, email, network: ip ? clientNetwork(ip) : null, rules: config.rateLimits },
		now,
	);
	if (!limit.ok)
		return fail(form, "RATE_LIMITED", 429, next, { "retry-after": String(limit.retryAfter) });

	if (!runtime.email?.isAvailable()) return fail(form, "EMAIL_NOT_CONFIGURED", 503, next);

	// Everything above is the same for every address. The account lookup and
	// the email happen after the response, so its timing can't tell anyone
	// whether an address has an account.
	const origin = await siteOrigin(runtime, url);
	const name = await siteName(runtime);
	after(async () => {
		try {
			// Yield a macrotask: a synchronous driver (SQLite) would otherwise run
			// the lookup before the response is written.
			await new Promise((resolve) => setTimeout(resolve, 0));
			await deliverSignInLink(runtime, stores, settings, {
				email,
				next,
				origin,
				siteName: name,
				salt,
			});
			await maybePrune(stores);
		} catch (error) {
			console.error("[emdash-readers] sign-in email failed:", error);
		}
	});
	if (form) return redirect(PATHS.checkEmail);
	return apiSuccess({ success: true, message: SENT_MESSAGE });
}

/** Deletes expired links and windows once the answer is out. */
function pruneAfter(stores: ReaderStores): void {
	after(async () => {
		try {
			await pruneReaderStorage(stores);
		} catch (error) {
			console.error("[emdash-readers] pruning expired links failed:", error);
		}
	});
}

export async function handleVerify(context: Context): Promise<Response> {
	const { request, session } = context;
	const runtime = fullRuntime((context.locals as { emdash?: unknown }).emdash);
	const form = isFormPost(request);
	if (!runtime) return fail(form, "NOT_CONFIGURED", 500, null);
	// Check before using the token up, so a failed sign-in can be retried.
	if (!session) return fail(form, "SESSION_UNAVAILABLE", 500, null);
	const config = configFromEmDash(runtime.config);
	const fields = await readFields(request);
	const token = isTokenShaped(fields.token) ? fields.token : null;
	// The confirm page asks new accounts for a display name (optional). It's
	// checked before the token is used up, so the reader can fix it and retry.
	const displayName = parseDisplayName(fields.name);
	if (!displayName.ok) {
		if (!form) return apiError(displayName.code, MESSAGES[displayName.code], 400);
		const params = new URLSearchParams({ error: displayName.code });
		if (token) params.set("token", token);
		return redirect(`${PATHS.signIn}?${params}`);
	}
	// Also before the token is used up: with sign-in off, or the settings
	// unreadable, the link still works later.
	const loaded = await loadSettings(runtime, config);
	if (!loaded.ok) return settingsFailure(form, loaded, null, token);

	const stores = readerStores(runtime.db);
	const consumed = await consumeToken(stores.tokens, fields.token);
	if (consumed.ok || consumed.reason === "expired") pruneAfter(stores);
	if (!consumed.ok)
		return consumed.reason === "expired"
			? fail(form, "TOKEN_EXPIRED", 410, null)
			: fail(form, "INVALID_TOKEN", 400, null);
	const { doc } = consumed;

	const found = await linkAccount(runtime, stores, doc);
	if (!found.ok) return fail(form, "INVALID_TOKEN", 400, null);
	let user = found.user;
	let created = false;
	if (!user) {
		const email = doc.email as string;
		// The policy may have changed since the link was sent.
		if (!canSignUp(email, loaded.settings)) return fail(form, "SIGNUP_CLOSED", 403, null);
		try {
			// The name only applies here, to a new account: existing readers
			// change theirs on the account page.
			user = await createKyselyAdapter(runtime.db).createUser({
				email,
				name: displayName.name,
				role: ROLE_SUBSCRIBER,
				emailVerified: true,
			});
			created = true;
		} catch {
			// Another link for the same address created it first.
			user = await createKyselyAdapter(runtime.db).getUserByEmail(email);
			if (!user) return fail(form, "INVALID_TOKEN", 400, null);
		}
	}
	// Checked again here, not only when the link was sent: the account may
	// have become staff since, or a staff account may now hold the address a
	// new-account link went to. Staff sign in through the admin.
	if (isStaffRole(user.role)) return fail(form, "STAFF_SIGN_IN", 403, null);
	if (user.disabled) return fail(form, "ACCOUNT_DISABLED", 403, null);
	// Following the link proves the reader controls the address.
	if (!user.emailVerified)
		await createKyselyAdapter(runtime.db).updateUser(user.id, { emailVerified: true });

	await startReaderSession(runtime.db, session, user.id);

	const next = safeLocalPath(doc.next, config.afterSignIn);
	if (form) return redirect(next);
	return apiSuccess({
		success: true,
		created,
		next,
		user: { id: user.id, email: user.email, name: user.name ?? null, role: user.role },
	});
}

type LinkUser = NonNullable<
	Awaited<ReturnType<ReturnType<typeof createKyselyAdapter>["getUserById"]>>
>;

/**
 * The account a sign-in link is for: `user` when one exists, null when the
 * link creates it. Not ok when the link no longer fits: its account was
 * deleted or its address changed, or a new-account link has no address.
 */
export async function linkAccount(
	runtime: ReadersRuntime,
	stores: Pick<ReaderStores, "state">,
	doc: TokenDoc,
): Promise<{ ok: true; user: LinkUser | null; email: string } | { ok: false }> {
	const adapter = createKyselyAdapter(runtime.db);
	if (doc.userId) {
		const user = await adapter.getUserById(doc.userId);
		if (!user || !(await linkMatchesAddress(doc, user.email, await siteSalt(stores.state))))
			return { ok: false };
		return { ok: true, user, email: user.email.toLowerCase() };
	}
	if (!doc.email) return { ok: false };
	return { ok: true, user: await adapter.getUserByEmail(doc.email), email: doc.email };
}

/** Whether a POST came from this site (the `Origin` header, or `Sec-Fetch-Site`). */
export function isSameOrigin(request: Request, url: URL, emdashConfig: unknown): boolean {
	const origin = request.headers.get("origin");
	if (origin) {
		return origin === url.origin || origin === getPublicOrigin(url, emdashConfig as never);
	}
	return request.headers.get("sec-fetch-site") === "same-origin";
}

export async function handleSignOut(context: Context): Promise<Response> {
	const { request, url, session } = context;
	const emdash = (context.locals as { emdash?: { config?: unknown } }).emdash;
	if (!isSameOrigin(request, url, emdash?.config)) {
		return new Response("Sign-out must come from this site.", {
			status: 403,
			headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" },
		});
	}
	const config = configFromEmDash(fullRuntime(emdash)?.config ?? emdash?.config);
	session?.destroy();
	const fields = await readFields(request);
	return redirect(safeLocalPath(fields.next, config.afterSignOut));
}
