/**
 * The schema the series plugin expects, for setup tools (doctor and migrate
 * commands) and templates. Plain JavaScript so Node scripts can import it
 * without a build step. The definitions match the body of EmDash's schema REST
 * API and `CollectionDefinition` in `@matterandmotion/emdash-plugin-toolkit`.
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

function seriesFields(seriesField, numberField) {
	return [
		{
			slug: seriesField,
			label: "Series",
			type: "string",
			required: true,
			indexed: true,
		},
		{
			slug: numberField,
			label: "Number",
			type: "integer",
			indexed: true,
			validation: { min: 0 },
		},
	];
}

/**
 * Collections and fields for numbered series.
 *
 * - Each installment collection gets an indexed `series` string and an indexed
 *   `number` integer (left empty, the plugin numbers new installments).
 * - The series collection gets a `title` (used in structured data).
 * - The optional chapters collection is itself a series collection: each chapter
 *   has a series and a number.
 *
 * Other packages' profiles can add fields to the same collections; merge them
 * with `mergeDefinitions` from the toolkit.
 *
 * @param {import("./index.d.mts").SerialProfileOptions} options
 * @returns {import("./index.d.mts").CollectionDefinition[]}
 */
export function serialProfile(options) {
	const seriesField = assertSlug(options.seriesField ?? "series", "seriesField");
	const numberField = assertSlug(options.numberField ?? "number", "numberField");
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
			fields: [{ slug: "title", label: "Title", type: "string", required: true }],
		},
	];

	for (const entry of options.installmentCollections) {
		const { slug, label } = typeof entry === "string" ? { slug: entry } : entry;
		assertSlug(slug, "installment collection");
		definitions.push({
			slug,
			label: label ?? labelFor(slug),
			fields: seriesFields(seriesField, numberField),
		});
	}

	if (options.chaptersCollection) {
		const slug = assertSlug(options.chaptersCollection, "chaptersCollection");
		definitions.push({
			slug,
			label: "Chapters",
			labelSingular: "Chapter",
			fields: [
				{ slug: "title", label: "Title", type: "string", required: true },
				...seriesFields(seriesField, numberField),
			],
		});
	}

	return definitions;
}

/**
 * SQL for the composite index that makes navigation fast on large series.
 * EmDash indexes each field separately, which can't serve "next installment in
 * this series" without scanning; this index answers it in one row. Apply it
 * once per installment collection (SQLite, D1 and PostgreSQL all accept it).
 *
 * @param {string} collection
 * @param {{ seriesField?: string, numberField?: string }} [fields]
 * @returns {string}
 */
export function navigationIndexSql(collection, fields = {}) {
	const table = assertSlug(collection, "collection");
	const seriesField = assertSlug(fields.seriesField ?? "series", "seriesField");
	const numberField = assertSlug(fields.numberField ?? "number", "numberField");
	return `CREATE INDEX IF NOT EXISTS mm_series_nav_${table} ON ec_${table} (${seriesField}, ${numberField}, id) WHERE deleted_at IS NULL`;
}
