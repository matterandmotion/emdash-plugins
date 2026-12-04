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
}

export const DEFAULT_SETTINGS: Readonly<PaymentsSettings> = Object.freeze({
	stripeSecretKey: null,
	stripeWebhookSecret: null,
	successPath: "/account?support=thanks",
	cancelPath: "/support",
	portalReturnPath: "/account",
	graceDays: 3,
});

const STRIPE_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]+$/;
const MAX_GRACE_DAYS = 30;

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
	};
}

/** Reads and parses the settings in one bridge call. */
export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<PaymentsSettings> {
	return parseSettings(await settings.list());
}

/**
 * Setup problems for the admin overview, from the stored entries, so a key
 * that is set but malformed is told apart from one that is missing.
 */
export function settingsProblems(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): string[] {
	const settings = parseSettings(entries);
	const raw = settingsMap(entries);
	const problems: string[] = [];
	const isSet = (key: string) => {
		const value = raw.get(key);
		return typeof value === "string" && value.trim() !== "";
	};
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
	return problems;
}
