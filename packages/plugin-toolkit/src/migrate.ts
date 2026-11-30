import {
	type CollectionInfo,
	type FieldType,
	RESERVED_COLLECTION_SLUGS,
	RESERVED_FIELD_SLUGS,
} from "./schema.js";

/**
 * Schema migration planning. Packages declare the collections and fields they
 * need; the planner compares them with a live site's schema and returns the
 * steps to apply through the schema REST API. It only ever adds: nothing is
 * deleted or renamed, and type mismatches are reported for a person to resolve.
 */

/** Matches the body of `POST /_emdash/api/schema/collections/:slug/fields`. */
export interface FieldDefinition {
	slug: string;
	label: string;
	type: FieldType;
	required?: boolean;
	unique?: boolean;
	defaultValue?: unknown;
	validation?: Record<string, unknown> | null;
	widget?: string;
	options?: Record<string, unknown>;
	searchable?: boolean;
	indexed?: boolean;
	translatable?: boolean;
}

/** Matches the body of `POST /_emdash/api/schema/collections`, plus the fields to create. */
export interface CollectionDefinition {
	slug: string;
	label: string;
	labelSingular?: string;
	description?: string;
	supports?: string[];
	fields: FieldDefinition[];
}

export type MigrationStep =
	| { kind: "create-collection"; collection: CollectionDefinition }
	| { kind: "add-field"; collection: string; field: FieldDefinition }
	| {
			kind: "update-field";
			collection: string;
			field: string;
			changes: { indexed?: true; searchable?: true };
	  }
	| { kind: "conflict"; collection: string; field: string; reason: string };

/**
 * Plans the steps that bring `live` up to `desired`. Collections listed in
 * `desired` more than once (several packages extending one collection) are merged.
 */
export function planMigration(
	desired: readonly CollectionDefinition[],
	live: readonly CollectionInfo[],
): MigrationStep[] {
	const steps: MigrationStep[] = [];
	const liveBySlug = new Map(live.map((c) => [c.slug, c]));

	for (const want of mergeDefinitions(desired)) {
		const have = liveBySlug.get(want.slug);
		if (!have) {
			steps.push({ kind: "create-collection", collection: want });
			continue;
		}
		for (const field of want.fields) {
			const existing = have.fields.find((f) => f.slug === field.slug);
			if (!existing) {
				steps.push({ kind: "add-field", collection: want.slug, field });
				continue;
			}
			if (existing.type !== field.type) {
				steps.push({
					kind: "conflict",
					collection: want.slug,
					field: field.slug,
					reason: `is ${existing.type} on the site but ${field.type} is required`,
				});
				continue;
			}
			const changes: { indexed?: true; searchable?: true } = {};
			if (field.indexed && !existing.indexed) changes.indexed = true;
			if (field.searchable && !existing.searchable) changes.searchable = true;
			if (Object.keys(changes).length > 0) {
				steps.push({ kind: "update-field", collection: want.slug, field: field.slug, changes });
			}
		}
	}
	return steps;
}

/** Merges definitions of the same collection; later definitions add fields but never replace earlier ones. */
export function mergeDefinitions(
	definitions: readonly CollectionDefinition[],
): CollectionDefinition[] {
	const reserved = findReservedSlugs(definitions);
	if (reserved.length > 0) {
		throw new Error(`mergeDefinitions: EmDash reserves ${reserved.join(", ")}`);
	}
	const merged = new Map<string, CollectionDefinition>();
	for (const definition of definitions) {
		const current = merged.get(definition.slug);
		if (!current) {
			merged.set(definition.slug, { ...definition, fields: [...definition.fields] });
			continue;
		}
		for (const field of definition.fields) {
			const existing = current.fields.find((f) => f.slug === field.slug);
			if (!existing) {
				current.fields.push(field);
			} else if (existing.type !== field.type) {
				throw new Error(
					`mergeDefinitions: ${definition.slug}.${field.slug} is declared as both ${existing.type} and ${field.type}`,
				);
			} else {
				if (field.indexed) existing.indexed = true;
				if (field.searchable) existing.searchable = true;
			}
		}
	}
	return [...merged.values()];
}

/** Lists every collection or field slug in `definitions` that EmDash reserves. */
export function findReservedSlugs(definitions: readonly CollectionDefinition[]): string[] {
	const found: string[] = [];
	for (const definition of definitions) {
		if (RESERVED_COLLECTION_SLUGS.has(definition.slug))
			found.push(`collection "${definition.slug}"`);
		for (const field of definition.fields) {
			if (RESERVED_FIELD_SLUGS.has(field.slug))
				found.push(`field "${definition.slug}.${field.slug}"`);
		}
	}
	return found;
}
