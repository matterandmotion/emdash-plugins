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
});

const STRIPE_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]+$/;
const MAX_GRACE_DAYS = 30;
const PATREON_TOKEN = /^[A-Za-z0-9_\-.~+/=]{10,512}$/;
const PATREON_SECRET = /^\S{8,256}$/;
const PATREON_CAMPAIGN = /^\d{1,20}$/;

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
	};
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
	if (stripeStarted || !patreonStarted) {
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
	return problems;
}
