/**
 * The schema the releases plugin expects, for setup tools (doctor and migrate
 * commands) and templates. Plain JavaScript so Node scripts can import it
 * without a build step. The definitions match the body of EmDash's schema REST
 * API and `CollectionDefinition` in `@matterandmotion/emdash-plugin-toolkit`.
 * Merge them with other profiles (such as `emdash-series/profile`) using
 * `mergeDefinitions` from the toolkit.
 */

const SLUG = /^[a-z][a-z0-9_]*$/;

function assertSlug(value, what) {
	if (typeof value !== "string" || !SLUG.test(value)) {
		throw new TypeError(
			`${what} must be a lowercase slug (a-z, 0-9, _), got ${JSON.stringify(value)}`,
		);
	}
	return value;
}

function labelFor(slug) {
	const words = slug.replaceAll("_", " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Fields each installment collection gets. */
export const INSTALLMENT_FIELDS = Object.freeze([
	{
		slug: "early_access_at",
		label: "Early access from",
		type: "datetime",
		indexed: true,
	},
	{ slug: "access_tier", label: "Access tier", type: "string" },
	{ slug: "members_only", label: "Members only", type: "boolean" },
]);

/** Fields the series collection gets. */
export const SERIES_FIELDS = Object.freeze([
	{
		slug: "early_access_days",
		label: "Early access (days)",
		type: "integer",
		validation: { min: 0, max: 366 },
	},
	{ slug: "early_access_tier", label: "Early access tier", type: "string" },
	{ slug: "release_schedule", label: "Release schedule", type: "string" },
	{ slug: "on_hiatus", label: "On hiatus", type: "boolean" },
	{ slug: "hiatus_until", label: "Hiatus until", type: "datetime" },
	{ slug: "hiatus_note", label: "Hiatus note", type: "string" },
]);

/**
 * Collections and fields for early access and members-only entries.
 *
 * - Each installment collection gets `early_access_at` (filled in when an
 *   entry is scheduled), `access_tier` and `members_only`.
 * - The series collection gets `early_access_days` and `early_access_tier`,
 *   plus a release schedule ("Mon, Thu 09:00") and hiatus fields.
 *
 * @param {import("./index.d.mts").ReleaseProfileOptions} options
 * @returns {import("./index.d.mts").CollectionDefinition[]}
 */
export function releaseProfile(options) {
	const seriesCollection = assertSlug(options.seriesCollection ?? "series", "seriesCollection");
	if (
		!Array.isArray(options.installmentCollections) ||
		options.installmentCollections.length === 0
	) {
		throw new TypeError("installmentCollections must list at least one collection");
	}
	const definitions = [
		{
			slug: seriesCollection,
			label: "Series",
			labelSingular: "Series",
			fields: SERIES_FIELDS.map((field) => ({ ...field })),
		},
	];
	for (const entry of options.installmentCollections) {
		const { slug, label } = typeof entry === "string" ? { slug: entry } : entry;
		assertSlug(slug, "installment collection");
		definitions.push({
			slug,
			label: label ?? labelFor(slug),
			fields: INSTALLMENT_FIELDS.map((field) => ({ ...field })),
		});
	}
	return definitions;
}
