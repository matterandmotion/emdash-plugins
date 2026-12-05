/**
 * Admin settings (the `mm-readers` plugin's settings form) and the sign-up
 * policy they describe. EmDash returns nothing for a setting until the form
 * is saved, so the policy and allowed domains fall back to the config passed
 * to `readers()`, and the hourly cap to its default.
 *
 * The sign-in routes read them from the plugin in-process (`loadSettings()`
 * in `server.ts`); when the plugin can't answer, they refuse rather than
 * fall back to the config.
 */
import type { RuntimeConfig, SignUpPolicy } from "./options.js";
import { DEFAULT_SIGN_IN_EMAILS_PER_HOUR, SIGN_UP_POLICIES } from "./options.js";

export interface ReaderSettings {
	signUp: SignUpPolicy;
	/** Lowercase domains, without a leading `@`. */
	allowedDomains: string[];
	/** Lowercase addresses. */
	invitedEmails: string[];
	/** Set only when both Turnstile keys are saved. */
	turnstileSiteKey: string | null;
	/** The most sign-in emails the whole site sends in an hour. */
	signInEmailsPerHour: number;
}

/** The highest hourly cap the form accepts. */
export const MAX_SIGN_IN_EMAILS_PER_HOUR = 100_000;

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
		signInEmailsPerHour: {
			type: "number" as const,
			label: "Sign-in emails per hour (whole site)",
			description: `The most sign-in links the site emails in an hour, to everyone together. Past it, the sign-in form asks people to try again later. It stops a script from making the site send endless email, which matters most on sites that can't tell visitors apart by IP address. Default ${DEFAULT_SIGN_IN_EMAILS_PER_HOUR}.`,
			default: DEFAULT_SIGN_IN_EMAILS_PER_HOUR,
			min: 1,
			max: MAX_SIGN_IN_EMAILS_PER_HOUR,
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

/** A whole number from 1 to the form's maximum, or the default. */
function hourlyCap(value: unknown): number {
	const n = typeof value === "string" && value.trim() ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n >= 1
		? Math.min(Math.floor(n), MAX_SIGN_IN_EMAILS_PER_HOUR)
		: DEFAULT_SIGN_IN_EMAILS_PER_HOUR;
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
		signInEmailsPerHour: hourlyCap(raw.get("signInEmailsPerHour")),
	};
}

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The settings plugin's answer, checked, or null when it isn't one (then the
 * routes refuse rather than guess).
 */
export function readSettingsAnswer(data: unknown): ReaderSettings | null {
	if (!data || typeof data !== "object") return null;
	const d = data as Record<string, unknown>;
	if (!(SIGN_UP_POLICIES as readonly unknown[]).includes(d.signUp)) return null;
	if (!isStringList(d.allowedDomains) || !isStringList(d.invitedEmails)) return null;
	if (d.turnstileSiteKey !== null && typeof d.turnstileSiteKey !== "string") return null;
	return {
		signUp: d.signUp as SignUpPolicy,
		allowedDomains: d.allowedDomains,
		invitedEmails: d.invitedEmails,
		turnstileSiteKey: d.turnstileSiteKey || null,
		signInEmailsPerHour: hourlyCap(d.signInEmailsPerHour),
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
