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

export interface ReleaseProfileOptions {
	/** Collections holding installments, as slugs or `{ slug, label }`. */
	installmentCollections: ReadonlyArray<string | { slug: string; label?: string }>;
	/** Default "series". */
	seriesCollection?: string;
}

export declare const INSTALLMENT_FIELDS: readonly FieldDefinition[];
export declare const SERIES_FIELDS: readonly FieldDefinition[];

export declare function releaseProfile(options: ReleaseProfileOptions): CollectionDefinition[];
