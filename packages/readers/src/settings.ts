/**
 * Admin settings (the `mm-readers` plugin's settings form) and the sign-up
 * policy they describe. EmDash returns nothing for a setting until the form
 * is saved, so every value falls back to the config passed to `readers()`.
 */
import type { RuntimeConfig, SignUpPolicy } from "./options.js";
import { SIGN_UP_POLICIES } from "./options.js";

export interface ReaderSettings {
	signUp: SignUpPolicy;
	/** Lowercase domains, without a leading `@`. */
	allowedDomains: string[];
	/** Lowercase addresses. */
	invitedEmails: string[];
	/** Set only when both Turnstile keys are saved. */
	turnstileSiteKey: string | null;
}

/** What pages may show (no invite list). */
export interface PublicReaderSettings {
	signUp: SignUpPolicy;
	turnstileSiteKey: string | null;
}

const POLICY_LABELS: Record<SignUpPolicy, string> = {
	open: "Anyone who confirms an email address",
	invite: "Only invited addresses",
	domains: "Only addresses at the allowed domains",
};

/** The settings form. The sign-up default follows `readers({ signUp })`. */
export function settingsSchema(defaults: Pick<RuntimeConfig, "signUp" | "allowedDomains">) {
	return {
		signUp: {
			type: "select" as const,
			label: "Who can create an account",
			description:
				"People who already have an account can always sign in. Staff accounts (Contributor and above) sign in through the admin, not the reader sign-in page.",
			options: SIGN_UP_POLICIES.map((value) => ({ value, label: POLICY_LABELS[value] })),
			default: defaults.signUp,
		},
		allowedDomains: {
			type: "string" as const,
			multiline: true,
			label: "Allowed domains",
			description:
				"One per line or comma-separated, such as example.org. Used when only addresses at the allowed domains can create an account.",
			default: defaults.allowedDomains.join("\n"),
		},
		invitedEmails: {
			type: "string" as const,
			multiline: true,
			label: "Invited addresses",
			description:
				"One per line or comma-separated. Used when only invited addresses can create an account.",
		},
		turnstileSiteKey: {
			type: "string" as const,
			label: "Turnstile site key",
			description:
				"Optional. With both Turnstile keys saved, the sign-in form shows a Cloudflare Turnstile check.",
		},
		turnstileSecretKey: {
			type: "secret" as const,
			label: "Turnstile secret key",
			description: "The secret key of the same Turnstile widget.",
		},
	};
}

/** Splits a list typed into a text area: commas, spaces or new lines. */
export function parseList(value: unknown): string[] {
	if (typeof value !== "string") return [];
	return [
		...new Set(
			value
				.split(/[\s,;]+/)
				.map((item) => item.trim().toLowerCase())
				.filter(Boolean),
		),
	];
}

function parseDomains(value: unknown): string[] {
	return parseList(value)
		.map((domain) => domain.replace(/^@/, ""))
		.filter((domain) => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain));
}

/** Parses `ctx.settings.list()` entries, falling back to the config. */
export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
	defaults: Pick<RuntimeConfig, "signUp" | "allowedDomains">,
): ReaderSettings & { turnstileSecretKey: string | null } {
	const raw = new Map(entries.map((entry) => [entry.key, entry.value]));
	const signUp = raw.get("signUp");
	const siteKey = raw.get("turnstileSiteKey");
	const secretKey = raw.get("turnstileSecretKey");
	const site = typeof siteKey === "string" && siteKey.trim() ? siteKey.trim() : null;
	const secret = typeof secretKey === "string" && secretKey.trim() ? secretKey.trim() : null;
	return {
		signUp: (SIGN_UP_POLICIES as readonly unknown[]).includes(signUp)
			? (signUp as SignUpPolicy)
			: defaults.signUp,
		allowedDomains: raw.has("allowedDomains")
			? parseDomains(raw.get("allowedDomains"))
			: defaults.allowedDomains,
		invitedEmails: parseList(raw.get("invitedEmails")).filter((email) => email.includes("@")),
		turnstileSiteKey: site && secret ? site : null,
		turnstileSecretKey: site && secret ? secret : null,
	};
}

/** Settings when the plugin isn't installed: the config only, no Turnstile. */
export function settingsFromConfig(config: RuntimeConfig): ReaderSettings {
	return {
		signUp: config.signUp,
		allowedDomains: config.allowedDomains,
		invitedEmails: [],
		turnstileSiteKey: null,
	};
}

const EMAIL_RE = /^[^@\s"<>()[\]\\,;:]+@[^@\s"<>()[\]\\,;:]+\.[^@\s"<>()[\]\\,;:]+$/;

/** Lowercased, trimmed address, or null when it isn't one. */
export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const email = value.trim().toLowerCase();
	if (email.length < 3 || email.length > 254 || !EMAIL_RE.test(email)) return null;
	return email;
}

export function emailDomain(email: string): string {
	return email.slice(email.lastIndexOf("@") + 1);
}

/** Whether `email` may create a new account under `settings`. */
export function canSignUp(email: string, settings: ReaderSettings): boolean {
	switch (settings.signUp) {
		case "open":
			return true;
		case "invite":
			return settings.invitedEmails.includes(email);
		case "domains": {
			const domain = emailDomain(email);
			return settings.allowedDomains.includes(domain);
		}
		default:
			return false;
	}
}
