/**
 * The logic behind the `components/*.astro` files, shared by their server
 * side and their browser scripts: route URLs, sign-in links, amounts and
 * prices, membership lines, and calls to the plugin's routes. No DOM, so it's
 * tested outside a browser.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

export const DEFAULT_PLUGIN_ID = "mm-payments";
export const DEFAULT_SIGN_IN_PATH = "/sign-in";

/** `/_emdash/api/plugins/<pluginId>`: where the components send their requests. */
export function routeBase(pluginId: string = DEFAULT_PLUGIN_ID): string {
	return `/_emdash/api/plugins/${encodeURIComponent(pluginId)}`;
}

/** A path on this site (`/…`, not `//…`), or the fallback. */
export function sitePath(value: unknown, fallback: string): string {
	return typeof value === "string" && /^\/(?![/\\])/.test(value) ? value : fallback;
}

/** The sign-in page with `?next=<returnPath>` (emdash-readers' convention). */
export function signInUrl(signInPath: string, returnPath: string): string {
	const path = sitePath(signInPath, DEFAULT_SIGN_IN_PATH);
	const next = sitePath(returnPath, "/");
	return `${path}${path.includes("?") ? "&" : "?"}next=${encodeURIComponent(next)}`;
}

/** The private feed's address: the site's feed path with `?token=`. */
export function feedUrl(origin: string, feedPath: string, token: string): string {
	const url = new URL(sitePath(feedPath, "/"), origin);
	url.searchParams.set("token", token);
	return url.href;
}

/** An `https://` address with a host, or null: what the components link to off the site. */
export function httpsUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!/^https:\/\/[^\s/?#]+\S*$/i.test(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		return url.protocol === "https:" && url.hostname && !url.username && !url.password
			? trimmed
			: null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Guest checkout and the creator's pages elsewhere

/** Guest checkout as `getCheckoutOptions(Astro)?.guest` gives it, or a boolean. */
export type GuestOption = boolean | { enabled: boolean; turnstile?: boolean } | null | undefined;

/**
 * How a component offers guest checkout. On when the site allows it, and,
 * when the site needs a Turnstile token, only with a site key: without the
 * widget the check can never pass, so visitors are sent to sign in instead.
 * `turnstile` is the site key for the widget, unless the reader is known to
 * be signed in.
 */
export function guestOffer(
	guest: GuestOption,
	turnstileSiteKey: string | null | undefined,
	signedIn?: boolean,
): { enabled: boolean; turnstile: string | null } {
	const allowed = typeof guest === "boolean" ? guest : Boolean(guest?.enabled);
	const needsTurnstile = typeof guest === "object" && guest !== null && guest.turnstile === true;
	const siteKey = typeof turnstileSiteKey === "string" ? turnstileSiteKey.trim() : "";
	const enabled = allowed && (!needsTurnstile || siteKey !== "");
	return {
		enabled,
		turnstile: enabled && needsTurnstile && signedIn !== true ? siteKey : null,
	};
}

/** The creator's public pages elsewhere (`getCheckoutOptions(Astro)?.links`). */
export interface PageLinks {
	patreon: string | null;
	kofi: string | null;
}

/** The pages that are set (and `https://`), Patreon first. */
export function pageLinks(
	links: Partial<PageLinks> | null | undefined,
): Array<{ provider: keyof PageLinks; href: string }> {
	const found: Array<{ provider: keyof PageLinks; href: string }> = [];
	for (const provider of ["patreon", "kofi"] as const) {
		const href = httpsUrl(links?.[provider]);
		if (href) found.push({ provider, href });
	}
	return found;
}

// ---------------------------------------------------------------------------
// Money

/** Digits after the decimal point in `currency` (2 for usd, 0 for jpy). */
export function currencyDigits(currency: string): number {
	try {
		return (
			new Intl.NumberFormat("en", {
				style: "currency",
				currency: currency.toUpperCase(),
			}).resolvedOptions().maximumFractionDigits ?? 2
		);
	} catch {
		return 2;
	}
}

/** An amount in the currency's smallest unit, formatted: `500` usd → `$5.00`. */
export function formatAmount(amount: number, currency: string, locale?: string): string {
	const digits = currencyDigits(currency);
	const value = amount / 10 ** digits;
	try {
		return new Intl.NumberFormat(locale || undefined, {
			style: "currency",
			currency: currency.toUpperCase(),
			minimumFractionDigits: Number.isInteger(value) && digits > 0 ? 0 : digits,
			maximumFractionDigits: digits,
		}).format(value);
	} catch {
		return `${value.toFixed(digits)} ${currency.toUpperCase()}`;
	}
}

/**
 * What a reader types (`7.50`, `7,50`, `8`) in the smallest unit, or null
 * when it isn't an amount.
 */
export function parseAmount(text: string, currency: string): number | null {
	const cleaned = text.trim().replace(/\s/g, "");
	if (!/^\d{1,9}([.,]\d{1,3})?$/.test(cleaned)) return null;
	const digits = currencyDigits(currency);
	const [whole = "0", fraction = ""] = cleaned.replace(",", ".").split(".");
	if (fraction.length > digits) return null;
	return Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, "0") || "0");
}

export interface TipRules {
	min: number;
	max: number;
	presets: number[];
}

/** Whether the plugin will take this tip: a preset, or within min and max. */
export function tipAllowed(amount: number | null, rules: TipRules): amount is number {
	if (amount === null || !Number.isInteger(amount) || amount < 1) return false;
	return rules.presets.includes(amount) || (amount >= rules.min && amount <= rules.max);
}

// ---------------------------------------------------------------------------
// Prices

export interface PriceInfo {
	id: string;
	/** In the currency's smallest unit; null when unknown. */
	amount: number | null;
	currency: string | null;
	interval: "day" | "week" | "month" | "year" | null;
	intervalCount: number | null;
}

export interface PriceChoice {
	id: string;
	/** `month`, `year` or `other`. */
	period: "month" | "year" | "other";
	/** `$5.00`, or null when the amount isn't known. */
	amount: string | null;
}

/**
 * The prices a reader chooses between for a tier: one monthly and one
 * yearly price when the tier has both (the first of each), otherwise none,
 * and the plugin takes the tier's first price.
 */
export function priceChoices(
	prices: readonly PriceInfo[] | undefined,
	locale?: string,
): PriceChoice[] {
	const list = prices ?? [];
	const monthly = list.find(
		(price) => price.interval === "month" && (price.intervalCount ?? 1) === 1,
	);
	const yearly = list.find(
		(price) => price.interval === "year" && (price.intervalCount ?? 1) === 1,
	);
	if (!monthly || !yearly) return [];
	return [monthly, yearly].map((price) => ({
		id: price.id,
		period: price.interval === "month" ? "month" : "year",
		amount:
			price.amount !== null && price.currency
				? formatAmount(price.amount, price.currency, locale)
				: null,
	}));
}

export interface SinglePrice {
	/** `$5.00`. */
	amount: string;
	interval: "day" | "week" | "month" | "year";
	intervalCount: number;
}

/**
 * What a tier costs when the reader has no choice of price: its first price,
 * the one checkout takes. Null when there's a choice (`priceChoices`), no
 * price, or the amount isn't known.
 */
export function singlePrice(
	prices: readonly PriceInfo[] | undefined,
	locale?: string,
): SinglePrice | null {
	const price = prices?.[0];
	if (!price || priceChoices(prices, locale).length > 0) return null;
	if (price.amount === null || !price.currency || !price.interval) return null;
	return {
		amount: formatAmount(price.amount, price.currency, locale),
		interval: price.interval,
		intervalCount: price.intervalCount ?? 1,
	};
}

// ---------------------------------------------------------------------------
// Memberships

export interface MembershipInfo {
	provider: "stripe" | "patreon" | "kofi" | "manual" | string;
	tiers: Array<{ slug: string; name: string }>;
	active: boolean;
	status: string;
	validUntil: string | null;
	periodEnd: string | null;
	renews: boolean;
}

export type MembershipState =
	/** Renews by itself on `date`. */
	| { kind: "renews"; date: string | null }
	/** Active until `date` (cancelled, a gift, or a lapsing renewal); null never ends. */
	| { kind: "ends"; date: string | null }
	/** Over. */
	| { kind: "ended"; date: string | null };

/** How a membership reads on the account page. */
export function membershipState(membership: MembershipInfo): MembershipState {
	if (!membership.active) return { kind: "ended", date: membership.validUntil };
	if (membership.renews) return { kind: "renews", date: membership.periodEnd };
	return { kind: "ends", date: membership.validUntil };
}

/** A date for people, in the page's language: `5 Jan 2027`. */
export function formatDate(iso: string | null, locale?: string): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	try {
		return new Intl.DateTimeFormat(locale || undefined, {
			dateStyle: "medium",
			timeZone: "UTC",
		}).format(date);
	} catch {
		return iso.slice(0, 10);
	}
}

/**
 * The last day something that ends at `iso` lasts, for people. Access given
 * "through 25 December" ends at midnight, which is already the 26th.
 */
export function formatLastDay(iso: string | null, locale?: string): string | null {
	const end = iso ? Date.parse(iso) : Number.NaN;
	return Number.isNaN(end) ? null : formatDate(new Date(end - 1).toISOString(), locale);
}

// ---------------------------------------------------------------------------
// Calling the plugin from the browser

export type RouteAnswer = { ok?: boolean; error?: string; [key: string]: unknown };

/**
 * POSTs `body` to a plugin route as the signed-in reader (the session cookie
 * goes along; `X-EmDash-Request` passes EmDash's CSRF check). A 401 becomes
 * `{ ok: false, error: "sign-in" }`, other failures `{ ok: false, error }`
 * with EmDash's error code, and a network failure `error: "network"`.
 */
export async function callRoute(
	base: string,
	route: string,
	body: Record<string, unknown> = {},
	fetcher: typeof fetch = fetch,
): Promise<RouteAnswer> {
	let response: Response;
	try {
		response = await fetcher(`${base}/${route}`, {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json", "X-EmDash-Request": "1" },
			body: JSON.stringify(body),
		});
	} catch {
		return { ok: false, error: "network" };
	}
	if (response.status === 401) return { ok: false, error: "sign-in" };
	type Envelope = { data?: RouteAnswer; error?: { code?: string } };
	const json = (await response.json().catch(() => null)) as Envelope | null;
	if (!response.ok) {
		return { ok: false, error: json?.error?.code ?? `http-${response.status}` };
	}
	return json?.data ?? { ok: false, error: "unexpected" };
}

/**
 * Default messages for the error codes every checkout can answer
 * (`checkout/create`, `checkout/product`, `checkout/tip`, `checkout/guest`),
 * shared by `SupportButton`, `BuyButton` and `TipJar`; each adds its own and
 * the site's `errors` replace any of them. `turnstile-failed` means the
 * guest checkout's Turnstile token was missing, used or refused.
 */
export const CHECKOUT_ERRORS: Readonly<Record<string, string>> = Object.freeze({
	"not-configured": "Payments aren't set up on this site yet.",
	"rate-limited": "Too many attempts. Please wait a few minutes and try again.",
	"stripe-error": "The payment provider didn't answer. Please try again.",
	"turnstile-failed": "The security check didn't pass. Please complete it and try again.",
	busy: "Many people are paying right now. Please try again in a few minutes.",
	"guest-checkout-off": "Please sign in first.",
	network: "Network error. Please check your connection and try again.",
});

/** Readable text for a route's error code, from the component's messages. */
export function errorText(
	code: string | undefined,
	messages: Record<string, string>,
	fallback: string,
): string {
	return (code && messages[code]) || fallback;
}

// ---------------------------------------------------------------------------
// Starting a checkout from the browser

export interface CheckoutPlan {
	/** `routeBase(pluginId)`. */
	base: string;
	/** Whether a reader is signed in; null when unknown (a cached page): ask the server. */
	signedIn: boolean | null;
	/** Whether signed-out visitors may pay as guests (`checkout/guest`). */
	guest: boolean;
	/** Where signed-out visitors go when they can't pay as guests. */
	signInHref: string;
}

export type CheckoutStart = { url: string } | { error: string };

/**
 * Starts a checkout: the reader's route (`checkout/create` or
 * `checkout/tip`) when signed in; the billing portal when they already
 * subscribe; `checkout/guest` for signed-out visitors when the site allows
 * it; otherwise the sign-in page. Answers where to go, or an error code.
 */
export async function startCheckout(
	plan: CheckoutPlan,
	reader: { route: string; body: Record<string, unknown> },
	guest: Record<string, unknown>,
	turnstile: () => string | null = () => null,
	fetcher: typeof fetch = fetch,
): Promise<CheckoutStart> {
	if (plan.signedIn !== false) {
		const started = await callRoute(plan.base, reader.route, reader.body, fetcher);
		if (started.ok && typeof started.url === "string") return { url: started.url };
		if (started.error === "already-subscribed") return openPortal(plan, fetcher);
		if (started.error !== "sign-in") return { error: started.error ?? "unexpected" };
	}
	if (!plan.guest) return { url: plan.signInHref };
	const token = turnstile();
	const paid = await callRoute(
		plan.base,
		"checkout/guest",
		{ ...guest, ...(token ? { turnstileToken: token } : {}) },
		fetcher,
	);
	if (paid.ok && typeof paid.url === "string") return { url: paid.url };
	return { error: paid.error ?? "unexpected" };
}

/** Opens the billing portal; signed-out readers go to the sign-in page. */
export async function openPortal(
	plan: Pick<CheckoutPlan, "base" | "signInHref">,
	fetcher: typeof fetch = fetch,
): Promise<CheckoutStart> {
	const portal = await callRoute(plan.base, "portal", {}, fetcher);
	if (portal.ok && typeof portal.url === "string") return { url: portal.url };
	if (portal.error === "sign-in") return { url: plan.signInHref };
	return { error: portal.error ?? "unexpected" };
}
