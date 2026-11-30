/** Matches the body of `POST /_emdash/api/schema/collections/:slug/fields`. */
export interface FieldDefinition {
	slug: string;
	label: string;
	type: string;
	required?: boolean;
	indexed?: boolean;
	searchable?: boolean;
	validation?: Record<string, unknown> | null;
}

/** Matches the body of `POST /_emdash/api/schema/collections`, plus the fields to create. */
export interface CollectionDefinition {
	slug: string;
	label: string;
	labelSingular?: string;
	fields: FieldDefinition[];
}

export interface SerialProfileOptions {
	/** Collections holding installments, as slugs or `{ slug, label }`. */
	installmentCollections: ReadonlyArray<string | { slug: string; label?: string }>;
	/** Default "series". */
	seriesCollection?: string;
	/** Adds a chapters collection with this slug. */
	chaptersCollection?: string;
	/** Default "series". */
	seriesField?: string;
	/** Default "number". */
	numberField?: string;
}

export declare function serialProfile(options: SerialProfileOptions): CollectionDefinition[];

export declare function navigationIndexSql(
	collection: string,
	fields?: { seriesField?: string; numberField?: string },
): string;
