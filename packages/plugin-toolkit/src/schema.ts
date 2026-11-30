/**
 * Structural views of EmDash's schema types. `ctx.schema` (with `schema:read`)
 * satisfies `SchemaReader`, and the schema REST API returns compatible shapes.
 */

/** Field types in EmDash 1.6. */
export type FieldType =
	| "string"
	| "text"
	| "url"
	| "number"
	| "integer"
	| "boolean"
	| "datetime"
	| "select"
	| "multiSelect"
	| "portableText"
	| "image"
	| "file"
	| "reference"
	| "json"
	| "slug"
	| "repeater"
	| "blocks";

/** Field types EmDash can index for content-list queries. */
export const INDEXABLE_FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
	"string",
	"url",
	"number",
	"integer",
	"boolean",
	"datetime",
	"select",
	"reference",
	"slug",
]);

export interface FieldInfo {
	slug: string;
	type: string;
	label?: string;
	indexed?: boolean;
	searchable?: boolean;
	required?: boolean;
}

export interface CollectionInfo {
	slug: string;
	fields: FieldInfo[];
}

export interface SchemaReader {
	getCollection(slug: string): Promise<CollectionInfo | null>;
}

/** Field slugs EmDash reserves (1.6). A seed or schema call using one is rejected. */
export const RESERVED_FIELD_SLUGS: ReadonlySet<string> = new Set([
	"id",
	"slug",
	"status",
	"author_id",
	"primary_byline_id",
	"created_at",
	"updated_at",
	"published_at",
	"scheduled_at",
	"deleted_at",
	"version",
	"live_revision_id",
	"draft_revision_id",
	"terms",
	"bylines",
	"byline",
]);

/** Collection slugs EmDash reserves (1.6). */
export const RESERVED_COLLECTION_SLUGS: ReadonlySet<string> = new Set([
	"content",
	"media",
	"users",
	"revisions",
	"taxonomies",
	"options",
	"audit_logs",
	"reorder",
	"relations",
]);
