/**
 * Plugin settings, with every default in code: EmDash returns nothing for a
 * setting until the site owner saves the form.
 */

export interface NotifySettings {
	/** Collections whose new entries are announced. Empty: nothing is sent. */
	collections: string[];
	seriesField: string;
	recencyHours: number;
	fromAddress: string;
	replyTo: string;
	resendApiKey: string;
	resendWebhookSecret: string;
	confirmPath: string;
	managePath: string;
	subjectTemplate: string;
}

export const DEFAULT_SETTINGS: Readonly<NotifySettings> = Object.freeze({
	collections: [],
	seriesField: "series",
	recencyHours: 48,
	fromAddress: "",
	replyTo: "",
	resendApiKey: "",
	resendWebhookSecret: "",
	confirmPath: "/subscribe/confirm",
	managePath: "/subscribe/manage",
	subjectTemplate: "{title} — {site}",
});

const SLUG = /^[a-z][a-z0-9_]*$/;
const MAX_RECENCY_HOURS = 24 * 365;

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** A site path (`/subscribe/manage`) or an absolute http(s) URL. */
function pageSetting(value: unknown, fallback: string): string {
	const candidate = text(value);
	if (candidate.startsWith("/") && !candidate.startsWith("//")) return candidate;
	if (/^https?:\/\//i.test(candidate)) return candidate;
	return fallback;
}

function recency(value: unknown): number {
	const hours = typeof value === "number" ? value : Number(text(value));
	if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_SETTINGS.recencyHours;
	return Math.min(hours, MAX_RECENCY_HOURS);
}

export function parseSettings(
	entries: ReadonlyArray<{ key: string; value: unknown }>,
): NotifySettings {
	const raw = new Map<string, unknown>();
	for (const { key, value } of entries) {
		raw.set(key.startsWith("settings:") ? key.slice("settings:".length) : key, value);
	}
	const seriesField = text(raw.get("seriesField"));
	return {
		collections: [
			...new Set(
				text(raw.get("collections"))
					.split(/[,\n]/)
					.map((slug) => slug.trim())
					.filter((slug) => SLUG.test(slug)),
			),
		],
		seriesField: SLUG.test(seriesField) ? seriesField : DEFAULT_SETTINGS.seriesField,
		recencyHours: recency(raw.get("recencyHours")),
		fromAddress: text(raw.get("fromAddress")),
		replyTo: text(raw.get("replyTo")),
		resendApiKey: text(raw.get("resendApiKey")),
		resendWebhookSecret: text(raw.get("resendWebhookSecret")),
		confirmPath: pageSetting(raw.get("confirmPath"), DEFAULT_SETTINGS.confirmPath),
		managePath: pageSetting(raw.get("managePath"), DEFAULT_SETTINGS.managePath),
		subjectTemplate: text(raw.get("subjectTemplate")) || DEFAULT_SETTINGS.subjectTemplate,
	};
}

export async function loadSettings(settings: {
	list(): Promise<Array<{ key: string; value: unknown }>>;
}): Promise<NotifySettings> {
	return parseSettings(await settings.list());
}

/**
 * What's missing before email can be sent, as messages for the site owner.
 * `siteEmail`: the site can send email itself (EmDash's email settings, such
 * as SMTP), which notify uses when no Resend key is set.
 */
export function sendingProblems(settings: NotifySettings, siteEmail = false): string[] {
	const problems = deliveryProblems(settings, siteEmail);
	if (settings.collections.length === 0) problems.push("Choose the collections to announce.");
	return problems;
}

/**
 * What's missing before any email can go out, whatever it announces: the
 * supporter emails need only this, not the announced collections.
 */
export function deliveryProblems(settings: NotifySettings, siteEmail = false): string[] {
	if (settings.resendApiKey) {
		return settings.fromAddress ? [] : ["Add a from address on a domain verified in Resend."];
	}
	return siteEmail
		? []
		: [
				"Add a Resend API key, or set up the site's own email (EmDash's email settings, such as SMTP).",
			];
}
