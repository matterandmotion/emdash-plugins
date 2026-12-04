/**
 * Site-side helpers for subscription pages. They call the plugin's public
 * routes in-process through EmDash (`Astro.locals.emdash.handlePublicPluginApiRoute`),
 * so the pages work as plain HTML forms, without client-side JavaScript.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

/** The parts of the `Astro` global the helpers use. */
export interface AstroLike {
	locals: unknown;
	request: Request;
}

export interface NotifyOptions {
	/** The plugin's ID: `mm-notify` for config installs, `r_…` for registry installs. */
	pluginId?: string;
}

export type NotifyError =
	| "invalid-email"
	| "invalid-scope"
	| "invalid-token"
	| "invalid-action"
	| "not-configured"
	| "rate-limited"
	| "send-failed"
	| "unavailable";

export interface SubscriptionSummary {
	scope: string;
	label: string;
	status: "pending" | "active" | "unsubscribed" | "bounced" | "complained";
}

export type SubscribeResult = { ok: true } | { ok: false; error: NotifyError };
export type ConfirmResult =
	| { ok: true; scope: string; label: string; email: string }
	| { ok: false; error: NotifyError };
export type ManageResult =
	| { ok: true; email: string; subscriptions: SubscriptionSummary[] }
	| { ok: false; error: NotifyError };

type PublicRouteHandler = (
	pluginId: string,
	method: string,
	path: string,
	request: Request,
) => Promise<{ success: boolean; data?: unknown }>;

/** Request headers worth passing on: the client address (for rate limits) and agent. */
const FORWARDED_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "user-agent"];

async function call<T>(
	astro: AstroLike,
	route: string,
	body: Record<string, unknown>,
	options: NotifyOptions = {},
): Promise<T | { ok: false; error: "unavailable" }> {
	const emdash = (astro.locals as { emdash?: { handlePublicPluginApiRoute?: PublicRouteHandler } })
		.emdash;
	const handler = emdash?.handlePublicPluginApiRoute;
	if (!handler) return { ok: false, error: "unavailable" };
	const pluginId = options.pluginId ?? "mm-notify";
	const headers = new Headers({ "content-type": "application/json" });
	for (const name of FORWARDED_HEADERS) {
		const value = astro.request.headers.get(name);
		if (value) headers.set(name, value);
	}
	const url = new URL(`/_emdash/api/plugins/${pluginId}/${route}`, astro.request.url);
	const result = await handler(
		pluginId,
		"POST",
		`/${route}`,
		new Request(url, { method: "POST", headers, body: JSON.stringify(body) }),
	);
	return result.success ? (result.data as T) : { ok: false, error: "unavailable" };
}

/**
 * The scope string for a subscription: everything (no argument), one
 * collection, or one series in a collection.
 */
export function scopeFor(target: { collection?: string; series?: string } = {}): string {
	if (!target.collection) return "all";
	return target.series
		? `series:${target.collection}:${target.series}`
		: `collection:${target.collection}`;
}

/** Starts a subscription; the plugin emails a confirmation link to the address. */
export function subscribe(
	astro: AstroLike,
	input: { email: string; scope?: string; website?: string },
	options?: NotifyOptions,
): Promise<SubscribeResult> {
	return call<SubscribeResult>(astro, "subscribe", input, options);
}

/** Reads `email`, `scope` and the hidden `website` honeypot from a posted form. */
export async function readSubscribeForm(
	astro: AstroLike,
): Promise<{ email: string; scope: string; website: string }> {
	const form = await astro.request.formData();
	const field = (name: string) => {
		const value = form.get(name);
		return typeof value === "string" ? value : "";
	};
	return { email: field("email"), scope: field("scope") || "all", website: field("website") };
}

/** Confirms a subscription from the token in the confirmation link. */
export function confirmSubscription(
	astro: AstroLike,
	token: string,
	options?: NotifyOptions,
): Promise<ConfirmResult> {
	return call<ConfirmResult>(astro, "confirm", { token }, options);
}

/**
 * Lists the address's subscriptions, optionally changing them first:
 * `{ action: "unsubscribe", scope? }`, `{ action: "unsubscribe-all" }` or
 * `{ action: "subscribe", scope }`.
 */
export function manageSubscriptions(
	astro: AstroLike,
	token: string,
	change?: { action: "unsubscribe" | "unsubscribe-all" | "subscribe"; scope?: string },
	options?: NotifyOptions,
): Promise<ManageResult> {
	return call<ManageResult>(astro, "manage", { token, ...change }, options);
}

/** Words for each error, for pages that don't want their own. */
export const NOTIFY_ERROR_MESSAGES: Readonly<Record<NotifyError, string>> = {
	"invalid-email": "That doesn't look like an email address.",
	"invalid-scope": "That subscription isn't available.",
	"invalid-token": "This link isn't valid. Use the link from your most recent email.",
	"invalid-action": "That action isn't available.",
	"not-configured": "Email subscriptions aren't set up on this site yet.",
	"rate-limited": "Too many requests. Please try again in an hour.",
	"send-failed": "We couldn't send the email. Please try again later.",
	unavailable: "Subscriptions are unavailable right now. Please try again later.",
};

export {
	DEFAULT_EARLY_PATH,
	fillPath,
	type OpenedEntry,
	type PluginCaller,
	runSupporterEmails,
	type SupporterEmailOptions,
	type SupporterEmailsResult,
	sendSupporterEmails,
} from "./supporters.js";
