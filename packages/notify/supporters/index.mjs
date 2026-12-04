/**
 * Supporter early-access emails, for `astro.config.mjs`: registers the
 * `mm-supporter-emails` plugin, which runs `sendSupporterEmails()` (from
 * `@matterandmotion/emdash-notify/astro`) on EmDash's own cron, on Node and on
 * Cloudflare. Plain JavaScript, so the site's config can import it without a
 * build step.
 *
 * ```js
 * import { supporterEmails } from "@matterandmotion/emdash-notify/supporters";
 *
 * emdash({ plugins: [releases, payments, notify, supporterEmails({ earlyPath: "/early/{slug}" })] });
 * ```
 */

export const SUPPORTER_EMAILS_PLUGIN_ID = "mm-supporter-emails";

const STRING_OPTIONS = [
	"releases",
	"payments",
	"notify",
	"earlyPath",
	"subject",
	"intro",
	"schedule",
];

/**
 * The plugin descriptor. Options end up in the build as JSON, so they must be
 * plain values: use `earlyPath`, not a `link` function (call
 * `sendSupporterEmails()` yourself for that).
 */
export function supporterEmails(options = {}) {
	if (typeof options !== "object" || options === null) {
		throw new TypeError("supporterEmails() takes an options object");
	}
	if ("link" in options) {
		throw new TypeError(
			"supporterEmails(): `link` can't be passed to a plugin; use `earlyPath` with {collection}, {id}, {slug} and {series}",
		);
	}
	for (const name of STRING_OPTIONS) {
		if (options[name] !== undefined && typeof options[name] !== "string") {
			throw new TypeError(`supporterEmails(): \`${name}\` must be a string`);
		}
	}
	if (
		options.defaultTier !== undefined &&
		options.defaultTier !== null &&
		typeof options.defaultTier !== "string"
	) {
		throw new TypeError("supporterEmails(): `defaultTier` must be a tier slug or null");
	}
	if (
		options.timeBudgetMs !== undefined &&
		(typeof options.timeBudgetMs !== "number" || !(options.timeBudgetMs > 0))
	) {
		throw new TypeError("supporterEmails(): `timeBudgetMs` must be a positive number");
	}
	return {
		id: SUPPORTER_EMAILS_PLUGIN_ID,
		version: "0.1.0",
		format: "native",
		entrypoint: "@matterandmotion/emdash-notify/supporters-plugin",
		displayName: "Supporter emails",
		description:
			"Emails supporters when an entry opens to them early (emdash-releases, emdash-payments and emdash-notify).",
		options: JSON.parse(JSON.stringify(options)),
	};
}

export default supporterEmails;
