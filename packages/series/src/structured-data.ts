import type { SchemaProfile } from "./settings.js";

/** schema.org types and properties for each profile. */
export interface ProfileTypes {
	series: string;
	installment: string;
	/** Property holding the installment's number. */
	numberProperty: string;
	/** Property linking the installment to its series. */
	partOfProperty: string;
}

export const PROFILE_TYPES: Readonly<Record<SchemaProfile, ProfileTypes>> = {
	"creative-work": {
		series: "CreativeWorkSeries",
		installment: "CreativeWork",
		numberProperty: "position",
		partOfProperty: "isPartOf",
	},
	book: {
		series: "Book",
		installment: "Chapter",
		numberProperty: "position",
		partOfProperty: "isPartOf",
	},
	podcast: {
		series: "PodcastSeries",
		installment: "PodcastEpisode",
		numberProperty: "episodeNumber",
		partOfProperty: "partOfSeries",
	},
	"periodical-art": {
		series: "ComicSeries",
		installment: "ComicIssue",
		numberProperty: "issueNumber",
		partOfProperty: "isPartOf",
	},
};

export interface InstallmentFacts {
	profile: SchemaProfile;
	url: string;
	number: number;
	title?: string | null | undefined;
	datePublished?: string | null | undefined;
	series: {
		slug: string;
		title?: string | null | undefined;
		url?: string | null | undefined;
	};
}

/** Builds the JSON-LD graph for one installment page. */
export function buildStructuredData(facts: InstallmentFacts): Record<string, unknown> {
	const types = PROFILE_TYPES[facts.profile];
	const series: Record<string, unknown> = {
		"@type": types.series,
		identifier: facts.series.slug,
	};
	if (facts.series.title) series.name = facts.series.title;
	if (facts.series.url) series.url = facts.series.url;

	const graph: Record<string, unknown> = {
		"@context": "https://schema.org",
		"@type": types.installment,
		url: facts.url,
		[types.numberProperty]: facts.number,
		[types.partOfProperty]: series,
	};
	if (facts.title) graph.name = facts.title;
	if (facts.datePublished) graph.datePublished = facts.datePublished;
	return graph;
}
