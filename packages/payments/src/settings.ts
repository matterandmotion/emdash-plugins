/**
 * Plugin settings. EmDash doesn't return a settings schema's defaults until the
 * site owner saves the form, so every default lives here too.
 */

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
}

export const DEFAULT_SETTINGS: Readonly<PaymentsSettings> = Object.freeze({
	stripeSecretKey: null,
	stripeWebhookSecret: null,
	successPath: "/account?support=thanks",
	cancelPath: "/support",
	portalReturnPath: "/account",
	graceDays: 3,
	patreonAccessToken: null,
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
});

const STRIPE_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]+$/;
const MAX_GRACE_DAYS = 30;
const PATREON_TOKEN = /^[A-Za-z0-9_\-.~+/=]{10,512}$/;
const PATREON_SECRET = /^\S{8,256}$/;
const PATREON_CAMPAIGN = /^\d{1,20}$/;
const CURRENCY = /^[a-z]{3}$/;
/** Stripe's largest amount is 99,999,999 in the smallest unit. */
const MAX_AMOUNT = 99_999_999;
const MAX_PRESETS = 6;
const MAX_GUEST_CHECKOUTS = 10_000;
const TURNSTILE_SECRET = /^[A-Za-z0-9_\-.]{10,256}$/;
const KOFI_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;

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

/** Reads and parses the settings in one bridge call. */
export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<PaymentsSettings> {
	return parseSettings(await settings.list());
}

/**
 * Setup problems for the admin overview, from the stored entries, so a key
 * that is set but malformed is told apart from one that is missing. Stripe's
 * are listed unless only Patreon is set up; Patreon's only once one of its
 * settings is filled in.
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
	const patreonStarted =
		isSet("patreonAccessToken") || isSet("patreonWebhookSecret") || isSet("patreonCampaignId");
	const kofiStarted = isSet("kofiVerificationToken");
	if (stripeStarted || !(patreonStarted || kofiStarted)) {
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
	}
	if (kofiStarted && !settings.kofiVerificationToken) {
		problems.push("The Ko-fi verification token doesn't look like one.");
	}
	if (isSet("turnstileSecretKey") && !settings.turnstileSecretKey) {
		problems.push("The Turnstile secret key doesn't look like one.");
	}
	return problems;
}
