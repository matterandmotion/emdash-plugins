import type {
	CollectionInfo,
	CollectionRequirement,
	FieldType,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { SeriesSettings } from "./settings.js";

/** Field types that can hold a series slug. */
export const SERIES_FIELD_TYPES: readonly FieldType[] = ["string", "select", "slug"];
/** Field types that can hold an installment number. */
export const NUMBER_FIELD_TYPES: readonly FieldType[] = ["integer", "number"];

type FieldNames = Pick<SeriesSettings, "seriesField" | "numberField">;

/**
 * True when a collection can hold installments: it has an indexed series field
 * and an indexed number field. Plugins can only filter and sort on indexed fields.
 */
export function isInstallmentCollection(collection: CollectionInfo, fields: FieldNames): boolean {
	const series = collection.fields.find((field) => field.slug === fields.seriesField);
	const number = collection.fields.find((field) => field.slug === fields.numberField);
	return Boolean(
		series?.indexed &&
			number?.indexed &&
			SERIES_FIELD_TYPES.includes(series.type as FieldType) &&
			NUMBER_FIELD_TYPES.includes(number.type as FieldType),
	);
}

/**
 * The collections the plugin manages: the configured list, or every installment
 * collection except the series collection itself.
 */
export function selectCollections(
	collections: readonly CollectionInfo[],
	settings: SeriesSettings,
): string[] {
	if (settings.collections.length > 0) return [...settings.collections];
	return collections
		.filter(
			(collection) =>
				collection.slug !== settings.seriesCollection &&
				isInstallmentCollection(collection, settings),
		)
		.map((collection) => collection.slug);
}

/** What each managed collection must provide, for `checkContract`. */
export function requirementsFor(
	collections: readonly string[],
	settings: SeriesSettings,
): CollectionRequirement[] {
	return collections.map((collection) => ({
		collection,
		purpose: "Holds numbered installments of a series.",
		fields: [
			{
				field: settings.seriesField,
				type: SERIES_FIELD_TYPES,
				indexed: true,
				purpose: "The series slug each installment belongs to.",
			},
			{
				field: settings.numberField,
				type: NUMBER_FIELD_TYPES,
				indexed: true,
				purpose: "The installment's position in its series.",
			},
		],
	}));
}

/** Minimal schema access: `ctx.schema` satisfies it. */
export interface SchemaLookup {
	listCollections(): Promise<CollectionInfo[]>;
	getCollection(slug: string): Promise<CollectionInfo | null>;
}

/**
 * Whether `collection` is managed, in at most one bridge call. With an explicit
 * list no call is made; with auto-detection the collection's schema is read.
 */
export async function isManaged(
	collection: string,
	settings: SeriesSettings,
	schema: SchemaLookup | undefined,
): Promise<boolean> {
	if (settings.collections.length > 0) return settings.collections.includes(collection);
	if (!schema || collection === settings.seriesCollection) return false;
	const info = await schema.getCollection(collection);
	return info ? isInstallmentCollection(info, settings) : false;
}
