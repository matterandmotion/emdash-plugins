/**
 * Plugin settings. EmDash doesn't return a settings schema's defaults until the
 * site owner saves the form, so every default lives here too.
 */
import { normalizeEmail } from "./ledger.js";

export interface PaymentsSettings {
	/** Stripe restricted or secret key; null when unset or malformed. */
	stripeSecretKey: string | null;
	/** Stripe webhook signing secret (`whsec_…`); null when unset or malformed. */
	stripeWebhookSecret: string | null;
	/** Where readers land after paying: a site path or an absolute URL. */
	successPath: string;
	/** Where readers land when they leave checkout. */
	cancelPath: string;
	/** Where the billing portal sends readers back to. */
	portalReturnPath: string;
	/** Days of access kept after a failed renewal payment. */
	graceDays: number;
	/** The creator's Patreon access token; null when unset or malformed. */
	patreonAccessToken: string | null;
	/** The creator's Patreon refresh token, to renew the access token; null when unset or malformed. */
	patreonRefreshToken: string | null;
	/** The Patreon API client's ID; null when unset or malformed. */
	patreonClientId: string | null;
	/** The Patreon API client's secret; null when unset or malformed. */
	patreonClientSecret: string | null;
	/** The Patreon webhook's secret; null when unset or malformed. */
	patreonWebhookSecret: string | null;
	/** The creator's Patreon campaign ID (digits); null when unset or malformed. */
	patreonCampaignId: string | null;
	/** The site page that confirms a linked email (it calls `emails/confirm`). */
	linkConfirmPath: string;
	/** Checkout currency for tips (lowercase ISO 4217). */
	currency: string;
	/** Smallest and largest tip, in the currency's smallest unit (cents). */
	tipMin: number;
	tipMax: number;
	/** Suggested tips, in the smallest unit; always accepted, even outside min and max. */
	tipPresets: number[];
	/** Guest checkouts the whole site may start an hour; 0 turns guest checkout off. */
	guestCheckoutsPerHour: number;
	/** Cloudflare Turnstile secret; when set, guest checkouts need a Turnstile token. */
	turnstileSecretKey: string | null;
	/** The Ko-fi webhook's verification token; null when unset or malformed. */
	kofiVerificationToken: string | null;
	/** Whether `supporters/wall` lists public Ko-fi donations (names and messages). */
	supporterWall: boolean;
	/** Whether `supporters/list` may list supporters' emails for site messages. */
	supporterEmails: boolean;
	/** Collections (slugs) where only tier holders and staff may comment; empty turns the rule off. */
	supporterCommentCollections: string[];
	/** The tier (or a higher one) commenters there need; null means any tier. */
	supporterCommentTier: string | null;
	/** The creator's public Patreon page (`https://…`), for support pages; null when unset or malformed. */
	patreonPageUrl: string | null;
	/** The creator's public Ko-fi page (`https://…`), for support pages; null when unset or malformed. */
	kofiPageUrl: string | null;
	/** Where alerts go (a broken Patreon connection); null when unset or not an address. */
	alertEmail: string | null;
}

export const DEFAULT_SETTINGS: Readonly<PaymentsSettings> = Object.freeze({
	stripeSecretKey: null,
	stripeWebhookSecret: null,
	successPath: "/account?support=thanks",
	cancelPath: "/support",
	portalReturnPath: "/account",
	graceDays: 3,
	patreonAccessToken: null,
	patreonRefreshToken: null,
	patreonClientId: null,
	patreonClientSecret: null,
	patreonWebhookSecret: null,
	patreonCampaignId: null,
	linkConfirmPath: "/account/emails/confirm",
	currency: "usd",
	tipMin: 100,
	tipMax: 50_000,
	tipPresets: [300, 500, 1000],
	guestCheckoutsPerHour: 30,
	turnstileSecretKey: null,
	kofiVerificationToken: null,
	supporterWall: false,
	supporterEmails: true,
	supporterCommentCollections: [],
	supporterCommentTier: null,
	patreonPageUrl: null,
	kofiPageUrl: null,
	alertEmail: null,
});

const STRIPE_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]+$/;
const MAX_GRACE_DAYS = 30;
const PATREON_TOKEN = /^[A-Za-z0-9_\-.~+/=]{10,512}$/;
const PATREON_SECRET = /^\S{8,256}$/;
const PATREON_CLIENT_ID = /^[A-Za-z0-9_\-.~]{8,256}$/;
const PATREON_CLIENT_SECRET = /^[A-Za-z0-9_\-.~+/=]{8,256}$/;
const PATREON_CAMPAIGN = /^\d{1,20}$/;
const CURRENCY = /^[a-z]{3}$/;
/** Stripe's largest amount is 99,999,999 in the smallest unit. */
const MAX_AMOUNT = 99_999_999;
const MAX_PRESETS = 6;
const MAX_GUEST_CHECKOUTS = 10_000;
const TURNSTILE_SECRET = /^[A-Za-z0-9_\-.]{10,256}$/;
const KOFI_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
/** EmDash collection slugs (`validateIdentifier`). */
const COLLECTION_SLUG = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_COMMENT_COLLECTIONS = 20;
const TIER_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Longest page address kept (browsers and Stripe take far longer; nobody needs it). */
const MAX_PAGE_URL = 500;

function matching(value: unknown, pattern: RegExp): string | null {
	const text = typeof value === "number" && Number.isInteger(value) ? String(value) : value;
	if (typeof text !== "string") return null;
	const trimmed = text.trim();
	return pattern.test(trimmed) ? trimmed : null;
}

function stripeKey(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return STRIPE_KEY.test(trimmed) ? trimmed : null;
}

function webhookSecret(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return WEBHOOK_SECRET.test(trimmed) ? trimmed : null;
}

/** A site path (`/…`, not `//…`) or an absolute http(s) URL; otherwise the fallback. */
export function pathSetting(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	if (/^\/(?!\/)\S*$/.test(trimmed)) return trimmed;
	if (/^https?:\/\/\S+$/i.test(trimmed)) {
		try {
			new URL(trimmed);
			return trimmed;
		} catch {
			return fallback;
		}
	}
	return fallback;
}

/** A whole number in [min, max], from a number or a numeric string; otherwise the fallback. */
function intSetting(value: unknown, fallback: number, min: number, max: number): number {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
		return fallback;
	}
	return number;
}

function booleanSetting(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") return value;
	if (value === "true" || value === 1) return true;
	if (value === "false" || value === 0) return false;
	return fallback;
}

/** Tip presets: whole amounts in the smallest unit, from a list or "300, 500, 1000". */
function presetsSetting(value: unknown): number[] {
	const items =
		typeof value === "string" ? value.split(/[\s,]+/) : Array.isArray(value) ? value : null;
	if (!items) return [...DEFAULT_SETTINGS.tipPresets];
	const presets: number[] = [];
	for (const item of items) {
		if (item === "") continue;
		const number = typeof item === "string" ? Number(item) : item;
		if (typeof number !== "number" || !Number.isInteger(number) || number < 1) continue;
		if (number <= MAX_AMOUNT && !presets.includes(number)) presets.push(number);
	}
	return presets.slice(0, MAX_PRESETS).sort((a, b) => a - b);
}

/** Collection slugs from "chapters, posts" (or a list); invalid ones are dropped. */
function collectionsSetting(value: unknown): string[] {
	const items =
		typeof value === "string" ? value.split(/[\s,]+/) : Array.isArray(value) ? value : [];
	const slugs: string[] = [];
	for (const item of items) {
		if (typeof item !== "string") continue;
		const slug = item.trim().toLowerCase();
		if (COLLECTION_SLUG.test(slug) && !slugs.includes(slug)) slugs.push(slug);
	}
	return slugs.slice(0, MAX_COMMENT_COLLECTIONS);
}

/** A tier slug, or null for "any tier" (also when empty or malformed). */
function tierSetting(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const slug = value.trim().toLowerCase();
	return TIER_SLUG.test(slug) ? slug : null;
}

/**
 * A public page's address: `https://` only, with a host and no user name or
 * password, at most 500 characters; null otherwise (also when empty).
 * Support pages link to it, so nothing else (`http:`, `javascript:`, a path)
 * gets through.
 */
export function pageUrlSetting(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length > MAX_PAGE_URL || !/^https:\/\/[^\s/?#]+\S*$/i.test(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
		return trimmed;
	} catch {
		return null;
	}
}

function graceSetting(value: unknown): number {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number < 0) {
		return DEFAULT_SETTINGS.graceDays;
	}
	return Math.min(Math.floor(number), MAX_GRACE_DAYS);
}

/** "test" or "live" from a Stripe key's prefix. */
export function stripeMode(key: string | null): "test" | "live" | null {
	if (!key) return null;
	return key.includes("_live_") ? "live" : "test";
}

/** "a", "a and b", "a, b and c". */
export function listOf(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Stored settings by key, without the legacy `settings:` prefix. */
function settingsMap(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): Map<string, unknown> {
	const raw = new Map<string, unknown>();
	for (const { key, value } of entries) {
		raw.set(key.startsWith("settings:") ? key.slice("settings:".length) : key, value);
	}
	return raw;
}

/**
 * Builds settings from `ctx.settings.list()` entries. Keys may carry the legacy
 * `settings:` prefix. Invalid values fall back to the defaults.
 */
export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): PaymentsSettings {
	const raw = settingsMap(entries);
	return {
		stripeSecretKey: stripeKey(raw.get("stripeSecretKey")),
		stripeWebhookSecret: webhookSecret(raw.get("stripeWebhookSecret")),
		successPath: pathSetting(raw.get("successPath"), DEFAULT_SETTINGS.successPath),
		cancelPath: pathSetting(raw.get("cancelPath"), DEFAULT_SETTINGS.cancelPath),
		portalReturnPath: pathSetting(raw.get("portalReturnPath"), DEFAULT_SETTINGS.portalReturnPath),
		graceDays: graceSetting(raw.get("graceDays")),
		patreonAccessToken: matching(raw.get("patreonAccessToken"), PATREON_TOKEN),
		patreonRefreshToken: matching(raw.get("patreonRefreshToken"), PATREON_TOKEN),
		patreonClientId: matching(raw.get("patreonClientId"), PATREON_CLIENT_ID),
		patreonClientSecret: matching(raw.get("patreonClientSecret"), PATREON_CLIENT_SECRET),
		patreonWebhookSecret: matching(raw.get("patreonWebhookSecret"), PATREON_SECRET),
		patreonCampaignId: matching(raw.get("patreonCampaignId"), PATREON_CAMPAIGN),
		linkConfirmPath: pathSetting(raw.get("linkConfirmPath"), DEFAULT_SETTINGS.linkConfirmPath),
		...tipSettings(raw),
		guestCheckoutsPerHour: intSetting(
			raw.get("guestCheckoutsPerHour"),
			DEFAULT_SETTINGS.guestCheckoutsPerHour,
			0,
			MAX_GUEST_CHECKOUTS,
		),
		turnstileSecretKey: matching(raw.get("turnstileSecretKey"), TURNSTILE_SECRET),
		kofiVerificationToken: matching(raw.get("kofiVerificationToken"), KOFI_TOKEN),
		supporterWall: booleanSetting(raw.get("supporterWall"), DEFAULT_SETTINGS.supporterWall),
		supporterEmails: booleanSetting(raw.get("supporterEmails"), DEFAULT_SETTINGS.supporterEmails),
		supporterCommentCollections: collectionsSetting(raw.get("supporterCommentCollections")),
		supporterCommentTier: tierSetting(raw.get("supporterCommentTier")),
		patreonPageUrl: pageUrlSetting(raw.get("patreonPageUrl")),
		kofiPageUrl: pageUrlSetting(raw.get("kofiPageUrl")),
		alertEmail: normalizeEmail(raw.get("alertEmail")),
	};
}

/** Currency, tip bounds and presets; bounds that cross fall back to the defaults. */
function tipSettings(raw: Map<string, unknown>) {
	const value = raw.get("currency");
	const currency =
		typeof value === "string" && CURRENCY.test(value.trim().toLowerCase())
			? value.trim().toLowerCase()
			: DEFAULT_SETTINGS.currency;
	let tipMin = intSetting(raw.get("tipMin"), DEFAULT_SETTINGS.tipMin, 1, MAX_AMOUNT);
	let tipMax = intSetting(raw.get("tipMax"), DEFAULT_SETTINGS.tipMax, 1, MAX_AMOUNT);
	if (tipMin > tipMax) {
		tipMin = DEFAULT_SETTINGS.tipMin;
		tipMax = DEFAULT_SETTINGS.tipMax;
	}
	return { currency, tipMin, tipMax, tipPresets: presetsSetting(raw.get("tipPresets")) };
}

/** The tip amounts the settings allow: within min and max, or one of the presets. */
export function tipAllowed(settings: PaymentsSettings, amount: unknown): amount is number {
	if (typeof amount !== "number" || !Number.isInteger(amount)) return false;
	if (settings.tipPresets.includes(amount)) return true;
	return amount >= settings.tipMin && amount <= settings.tipMax;
}

/** True when Patreon webhooks can be checked and members read. */
export function patreonReady(settings: PaymentsSettings): boolean {
	return Boolean(
		settings.patreonAccessToken && settings.patreonWebhookSecret && settings.patreonCampaignId,
	);
}

/** The four values the plugin needs to renew the Patreon access token itself. */
export interface PatreonRenewalValues {
	clientId: string;
	clientSecret: string;
	accessToken: string;
	refreshToken: string;
}

/** The pasted values when all four are there (the plugin then renews the token); null otherwise. */
export function patreonRenewal(settings: PaymentsSettings): PatreonRenewalValues | null {
	const { patreonClientId, patreonClientSecret, patreonAccessToken, patreonRefreshToken } =
		settings;
	if (!patreonClientId || !patreonClientSecret || !patreonAccessToken || !patreonRefreshToken) {
		return null;
	}
	return {
		clientId: patreonClientId,
		clientSecret: patreonClientSecret,
		accessToken: patreonAccessToken,
		refreshToken: patreonRefreshToken,
	};
}

/** The renewal values still missing (or malformed), by their names on the settings page. */
export function missingRenewalValues(settings: PaymentsSettings): string[] {
	return [
		[settings.patreonClientId, "the client ID"],
		[settings.patreonClientSecret, "the client secret"],
		[settings.patreonAccessToken, "the Creator's Access Token"],
		[settings.patreonRefreshToken, "the Creator's Refresh Token"],
	]
		.filter(([value]) => !value)
		.map(([, name]) => name as string);
}

type SettingsReader = { list(): Promise<Array<{ key: string; value: unknown }>> };

/** Reads and parses the settings in one bridge call (and refreshes the comment rule's cache). */
export async function loadSettings(settings: SettingsReader): Promise<PaymentsSettings> {
	const parsed = parseSettings(await settings.list());
	rememberCommentRule(parsed, Date.now());
	return parsed;
}

// ---------------------------------------------------------------------------
// The supporter-only comment rule, cached in memory

/** Where only supporters may comment, and the tier they need (null: any tier). */
export interface CommentRule {
	collections: string[];
	tier: string | null;
}

/**
 * How long the comment rule is kept in memory. The comment hook runs on every
 * comment the site gets, so it reads the settings at most this often per
 * isolate (or process): a comment on a collection the rule doesn't list then
 * costs no bridge calls at all. A changed setting applies within this time.
 */
export const COMMENT_RULE_TTL_MS = 30_000;

let cachedRule: { rule: CommentRule; at: number } | null = null;

function rememberCommentRule(settings: PaymentsSettings, now: number): CommentRule {
	const rule = {
		collections: settings.supporterCommentCollections,
		tier: settings.supporterCommentTier,
	};
	cachedRule = { rule, at: now };
	return rule;
}

/**
 * The comment rule: from memory when read in the last
 * `COMMENT_RULE_TTL_MS` (any route that reads the settings refreshes it),
 * otherwise from the settings (one bridge call). Only the rule is kept, never
 * the secrets.
 */
export async function commentRule(
	settings: SettingsReader,
	now = Date.now(),
): Promise<CommentRule> {
	const age = cachedRule ? now - cachedRule.at : -1;
	if (cachedRule && age >= 0 && age < COMMENT_RULE_TTL_MS) return cachedRule.rule;
	return rememberCommentRule(parseSettings(await settings.list()), now);
}

/** Forgets the cached comment rule (tests). */
export function forgetCommentRule(): void {
	cachedRule = null;
}

/**
 * Setup problems for the admin overview, from the stored entries, so a key
 * that is set but malformed is told apart from one that is missing. Each
 * provider's problems are listed only once one of its settings is filled in,
 * so a site that uses only Patreon or Ko-fi is never asked for Stripe keys;
 * a site with none set up gets one problem naming all three.
 */
export function settingsProblems(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): string[] {
	const settings = parseSettings(entries);
	const raw = settingsMap(entries);
	const problems: string[] = [];
	const isSet = (key: string) => {
		const value = raw.get(key);
		return (typeof value === "string" && value.trim() !== "") || typeof value === "number";
	};
	const stripeStarted = isSet("stripeSecretKey") || isSet("stripeWebhookSecret");
	const patreonStarted = [
		"patreonAccessToken",
		"patreonRefreshToken",
		"patreonClientId",
		"patreonClientSecret",
		"patreonWebhookSecret",
		"patreonCampaignId",
	].some(isSet);
	const kofiStarted = isSet("kofiVerificationToken");
	if (!(stripeStarted || patreonStarted || kofiStarted)) {
		problems.push(
			"Set up a payment provider to take payments: Stripe (an API key and a webhook signing secret), Patreon or Ko-fi.",
		);
	}
	if (stripeStarted) {
		if (!settings.stripeSecretKey) {
			problems.push(
				isSet("stripeSecretKey")
					? "The Stripe API key doesn't look like a Stripe key (rk_… or sk_…)."
					: "Add a Stripe API key to take payments.",
			);
		}
		if (!settings.stripeWebhookSecret) {
			problems.push(
				isSet("stripeWebhookSecret")
					? "The Stripe webhook signing secret doesn't look like one (whsec_…)."
					: "Add the Stripe webhook signing secret, or payments won't unlock anything.",
			);
		}
	}
	if (patreonStarted) {
		if (!settings.patreonAccessToken) {
			problems.push(
				isSet("patreonAccessToken")
					? "The Patreon access token doesn't look like one."
					: "Add the Patreon creator access token, so members can be read.",
			);
		}
		if (!settings.patreonWebhookSecret) {
			problems.push(
				isSet("patreonWebhookSecret")
					? "The Patreon webhook secret doesn't look like one."
					: "Add the Patreon webhook secret, or Patreon memberships won't unlock anything.",
			);
		}
		if (!settings.patreonCampaignId) {
			problems.push(
				isSet("patreonCampaignId")
					? "The Patreon campaign ID should be a number."
					: "Add the Patreon campaign ID, so the nightly check can list its members.",
			);
		}
		const malformed: Array<[string, string | null, string]> = [
			["patreonRefreshToken", settings.patreonRefreshToken, "Creator's Refresh Token"],
			["patreonClientId", settings.patreonClientId, "client ID"],
			["patreonClientSecret", settings.patreonClientSecret, "client secret"],
		];
		for (const [key, value, name] of malformed) {
			if (isSet(key) && !value) problems.push(`The Patreon ${name} doesn't look like one.`);
		}
		const missing = missingRenewalValues(settings);
		if (settings.patreonAccessToken && missing.length > 0) {
			problems.push(
				`Add ${listOf(missing)} from Patreon's client page, so the plugin renews the Patreon access token by itself. Until then it uses the access token as pasted, and Patreon stops answering when it expires.`,
			);
		}
	}
	if (kofiStarted && !settings.kofiVerificationToken) {
		problems.push("The Ko-fi verification token doesn't look like one.");
	}
	if (isSet("alertEmail") && !settings.alertEmail) {
		problems.push("The alert email isn't an email address, so no alerts are sent until it is.");
	}
	if (isSet("turnstileSecretKey") && !settings.turnstileSecretKey) {
		problems.push("The Turnstile secret key doesn't look like one.");
	}
	const listed = raw.get("supporterCommentCollections");
	const invalid =
		typeof listed === "string"
			? listed.split(/[\s,]+/).filter((item) => item && !COLLECTION_SLUG.test(item.toLowerCase()))
			: [];
	if (invalid.length > 0) {
		problems.push(
			`These supporter-only comment collections aren't collection slugs, so they're left out: ${invalid.slice(0, 5).join(", ")}.`,
		);
	}
	if (isSet("supporterCommentTier") && !settings.supporterCommentTier) {
		problems.push(
			"The supporter comment tier should be a tier's slug; any tier counts until it is.",
		);
	}
	if (isSet("patreonPageUrl") && !settings.patreonPageUrl) {
		problems.push(
			"Your Patreon page should be an https:// address, such as https://www.patreon.com/yourname; it isn't shown until it is.",
		);
	}
	if (isSet("kofiPageUrl") && !settings.kofiPageUrl) {
		problems.push(
			"Your Ko-fi page should be an https:// address, such as https://ko-fi.com/yourname; it isn't shown until it is.",
		);
	}
	return problems;
}
