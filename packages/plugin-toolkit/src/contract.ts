import type { CollectionInfo, FieldType, SchemaReader } from "./schema.js";

/**
 * Contract checks: a plugin describes the collections and fields it needs (from
 * its settings), and the toolkit reports what's missing on the live site.
 * Plugins run this on `plugin:activate` and on their setup page.
 */

export interface FieldRequirement {
	field: string;
	/** Accepted type, or any of several. */
	type: FieldType | readonly FieldType[];
	/** The field must be indexed (plugins can only filter and sort on indexed fields). */
	indexed?: boolean;
	/** The field must be included in search. */
	searchable?: boolean;
	/** Why the plugin needs it, shown to the site owner. */
	purpose?: string;
}

export interface CollectionRequirement {
	collection: string;
	fields: readonly FieldRequirement[];
	purpose?: string;
}

export type ContractProblem =
	| { kind: "missing-collection"; collection: string; purpose?: string }
	| {
			kind: "missing-field";
			collection: string;
			field: string;
			expected: readonly FieldType[];
			purpose?: string;
	  }
	| {
			kind: "wrong-type";
			collection: string;
			field: string;
			expected: readonly FieldType[];
			actual: string;
	  }
	| { kind: "not-indexed"; collection: string; field: string }
	| { kind: "not-searchable"; collection: string; field: string };

export interface ContractReport {
	ok: boolean;
	problems: ContractProblem[];
}

function asList(type: FieldType | readonly FieldType[]): readonly FieldType[] {
	return typeof type === "string" ? [type] : type;
}

function withPurpose<T extends object>(
	problem: T,
	purpose: string | undefined,
): T & { purpose?: string } {
	return purpose === undefined ? problem : { ...problem, purpose };
}

/** Checks one collection's schema against a requirement. */
export function checkCollection(
	collection: CollectionInfo | null,
	requirement: CollectionRequirement,
): ContractProblem[] {
	if (!collection) {
		return [
			withPurpose(
				{ kind: "missing-collection", collection: requirement.collection },
				requirement.purpose,
			),
		];
	}
	const problems: ContractProblem[] = [];
	for (const need of requirement.fields) {
		const expected = asList(need.type);
		const field = collection.fields.find((f) => f.slug === need.field);
		if (!field) {
			problems.push(
				withPurpose(
					{ kind: "missing-field", collection: collection.slug, field: need.field, expected },
					need.purpose,
				),
			);
			continue;
		}
		if (!expected.includes(field.type as FieldType)) {
			problems.push({
				kind: "wrong-type",
				collection: collection.slug,
				field: need.field,
				expected,
				actual: field.type,
			});
			continue;
		}
		if (need.indexed && !field.indexed) {
			problems.push({ kind: "not-indexed", collection: collection.slug, field: need.field });
		}
		if (need.searchable && !field.searchable) {
			problems.push({ kind: "not-searchable", collection: collection.slug, field: need.field });
		}
	}
	return problems;
}

/** Checks every requirement against the live schema. */
export async function checkContract(
	schema: SchemaReader,
	requirements: readonly CollectionRequirement[],
): Promise<ContractReport> {
	const problems: ContractProblem[] = [];
	for (const requirement of requirements) {
		problems.push(
			...checkCollection(await schema.getCollection(requirement.collection), requirement),
		);
	}
	return { ok: problems.length === 0, problems };
}

/** A one-line, human-readable description of a problem, for setup pages and logs. */
export function describeProblem(problem: ContractProblem): string {
	const where = "field" in problem ? `${problem.collection}.${problem.field}` : problem.collection;
	switch (problem.kind) {
		case "missing-collection":
			return `Collection "${where}" doesn't exist.`;
		case "missing-field":
			return `Field "${where}" doesn't exist (expected ${problem.expected.join(" or ")}).`;
		case "wrong-type":
			return `Field "${where}" is ${problem.actual}, expected ${problem.expected.join(" or ")}.`;
		case "not-indexed":
			return `Field "${where}" must be indexed.`;
		case "not-searchable":
			return `Field "${where}" must be searchable.`;
	}
}
