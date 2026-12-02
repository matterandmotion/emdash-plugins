import { TimeBudget } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { navigationIndexSql, serialProfile } from "../profile/index.mjs";
import { isInstallmentCollection, isManaged, selectCollections } from "../src/collections.js";
import { scanCollection, summarizeSeries } from "../src/health.js";
import { type ContentLister, loadNavigation, parseNavQuery } from "../src/navigation.js";
import { counterKey, decideNumbering, readNumber } from "../src/numbering.js";
import { pathFromPattern, readEntry } from "../src/series-index.js";
import { DEFAULT_SETTINGS, parseList, parseSettings } from "../src/settings.js";
import { absoluteUrl, buildStructuredData } from "../src/structured-data.js";

const fields = { seriesField: "series", numberField: "number" };

describe("settings", () => {
	it("defaults everything when nothing is saved", () => {
		expect(parseSettings([])).toEqual(DEFAULT_SETTINGS);
	});

	it("reads saved values, with or without the legacy prefix", () => {
		const settings = parseSettings([
			{ key: "settings:collections", value: "episodes, chapters\nepisodes" },
			{ key: "seriesField", value: "show" },
			{ key: "schemaProfile", value: "podcast" },
			{ key: "reservedSlugs", value: "Archive, feed.xml" },
		]);
		expect(settings.collections).toEqual(["episodes", "chapters"]);
		expect(settings.seriesField).toBe("show");
		expect(settings.schemaProfile).toBe("podcast");
		expect(settings.reservedSlugs).toEqual(["archive", "feed.xml"]);
	});

	it("falls back to defaults for invalid values", () => {
		const settings = parseSettings([
			{ key: "numberField", value: "Not A Slug" },
			{ key: "schemaProfile", value: "novel" },
			{ key: "collections", value: "ok, Bad Slug" },
		]);
		expect(settings.numberField).toBe("number");
		expect(settings.schemaProfile).toBe("creative-work");
		expect(settings.collections).toEqual(["ok"]);
	});

	it("splits lists and ignores non-strings", () => {
		expect(parseList(" a,, b ,a ")).toEqual(["a", "b"]);
		expect(parseList(42)).toEqual([]);
	});
});

describe("collection detection", () => {
	const installments = {
		slug: "episodes",
		fields: [
			{ slug: "series", type: "string", indexed: true },
			{ slug: "number", type: "integer", indexed: true },
		],
	};
	const unindexed = {
		slug: "posts",
		fields: [
			{ slug: "series", type: "string", indexed: false },
			{ slug: "number", type: "integer", indexed: true },
		],
	};
	const wrongType = {
		slug: "notes",
		fields: [
			{ slug: "series", type: "string", indexed: true },
			{ slug: "number", type: "string", indexed: true },
		],
	};

	it("needs both fields, indexed, with suitable types", () => {
		expect(isInstallmentCollection(installments, fields)).toBe(true);
		expect(isInstallmentCollection(unindexed, fields)).toBe(false);
		expect(isInstallmentCollection(wrongType, fields)).toBe(false);
	});

	it("auto-detects, or uses the configured list as is", () => {
		const all = [installments, unindexed, wrongType];
		expect(selectCollections(all, DEFAULT_SETTINGS)).toEqual(["episodes"]);
		expect(selectCollections(all, { ...DEFAULT_SETTINGS, collections: ["posts"] })).toEqual([
			"posts",
		]);
	});

	it("checks a single collection with at most one schema read", async () => {
		let reads = 0;
		const schema = {
			listCollections: async () => [installments],
			getCollection: async (slug: string) => {
				reads++;
				return slug === "episodes" ? installments : null;
			},
		};
		expect(await isManaged("episodes", DEFAULT_SETTINGS, schema)).toBe(true);
		expect(await isManaged("pages", DEFAULT_SETTINGS, schema)).toBe(false);
		expect(await isManaged("series", DEFAULT_SETTINGS, schema)).toBe(false);
		expect(reads).toBe(2);
		const explicit = { ...DEFAULT_SETTINGS, collections: ["pages"] };
		expect(await isManaged("pages", explicit, schema)).toBe(true);
		expect(reads).toBe(2);
	});
});

describe("numbering decisions", () => {
	it("assigns a number to a new installment without one", () => {
		expect(decideNumbering({ content: { series: "alpha" }, isNew: true }, fields)).toEqual({
			kind: "assign",
			series: "alpha",
		});
		expect(
			decideNumbering({ content: { series: "alpha", number: null }, isNew: true }, fields),
		).toEqual({ kind: "assign", series: "alpha" });
	});

	it("raises the counter for an explicit number", () => {
		expect(
			decideNumbering({ content: { series: "alpha", number: 7 }, isNew: true }, fields),
		).toEqual({ kind: "raise", series: "alpha", number: 7 });
		expect(
			decideNumbering({ content: { series: "alpha", number: "12" }, isNew: false }, fields),
		).toEqual({ kind: "raise", series: "alpha", number: 12 });
	});

	it("leaves partial updates and translations alone", () => {
		expect(decideNumbering({ content: { series: "alpha" }, isNew: false }, fields)).toEqual({
			kind: "skip",
			reason: "not-in-update",
		});
		expect(
			decideNumbering(
				{ content: { series: "alpha" }, isNew: true, translationOf: "01ABC" },
				fields,
			),
		).toEqual({ kind: "skip", reason: "translation" });
	});

	it("numbers an update that clears the field", () => {
		expect(
			decideNumbering({ content: { series: "alpha", number: "" }, isNew: false }, fields),
		).toEqual({ kind: "assign", series: "alpha" });
	});

	it("skips entries without a series or with a bad number", () => {
		expect(decideNumbering({ content: { number: 1 }, isNew: true }, fields)).toEqual({
			kind: "skip",
			reason: "no-series",
		});
		expect(
			decideNumbering({ content: { series: "alpha", number: 1.5 }, isNew: true }, fields),
		).toEqual({ kind: "skip", reason: "not-a-whole-number" });
	});

	it("reads whole numbers only", () => {
		expect(readNumber(3)).toBe(3);
		expect(readNumber(" 4 ")).toBe(4);
		expect(readNumber(-1)).toBeUndefined();
		expect(readNumber("1e3")).toBeUndefined();
		expect(readNumber(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
	});

	it("keys counters by collection and series", () => {
		expect(counterKey("episodes", "alpha")).toBe("episodes::alpha");
	});
});

describe("structured data", () => {
	const base = {
		url: "https://example.com/alpha/one",
		number: 3,
		title: "One",
		datePublished: "2026-12-01T00:00:00.000Z",
		series: { slug: "alpha", title: "Alpha", url: "https://example.com/alpha" },
	};

	it("uses CreativeWork types by default", () => {
		expect(buildStructuredData({ ...base, profile: "creative-work" })).toEqual({
			"@context": "https://schema.org",
			"@type": "CreativeWork",
			url: base.url,
			name: "One",
			position: 3,
			datePublished: base.datePublished,
			isPartOf: {
				"@type": "CreativeWorkSeries",
				identifier: "alpha",
				name: "Alpha",
				url: "https://example.com/alpha",
			},
		});
	});

	it("uses each profile's types and properties", () => {
		const podcast = buildStructuredData({ ...base, profile: "podcast" });
		expect(podcast["@type"]).toBe("PodcastEpisode");
		expect(podcast.episodeNumber).toBe(3);
		expect(podcast.partOfSeries).toMatchObject({ "@type": "PodcastSeries" });

		const art = buildStructuredData({ ...base, profile: "periodical-art" });
		expect(art["@type"]).toBe("ComicIssue");
		expect(art.issueNumber).toBe(3);

		const book = buildStructuredData({ ...base, profile: "book" });
		expect(book["@type"]).toBe("Chapter");
		expect(book.isPartOf).toMatchObject({ "@type": "Book" });
	});

	it("makes the series and page URLs absolute", () => {
		const graph = buildStructuredData({
			...base,
			profile: "creative-work",
			url: "https://example.com/alpha/one",
			series: { slug: "alpha", url: "/alpha" },
		});
		expect(graph.isPartOf).toMatchObject({ url: "https://example.com/alpha" });
		expect(absoluteUrl("/alpha/one", "https://example.com/x/y")).toBe(
			"https://example.com/alpha/one",
		);
		expect(absoluteUrl("https://cdn.example/a", "https://example.com/")).toBe(
			"https://cdn.example/a",
		);
		expect(absoluteUrl("/alpha", "not a url")).toBe("/alpha");
	});

	it("leaves out unknown series details", () => {
		const graph = buildStructuredData({
			profile: "creative-work",
			url: base.url,
			number: 1,
			series: { slug: "alpha" },
		});
		expect(graph.isPartOf).toEqual({ "@type": "CreativeWorkSeries", identifier: "alpha" });
		expect(graph).not.toHaveProperty("name");
	});
});

describe("series index helpers", () => {
	it("builds paths from slug and id patterns only", () => {
		expect(pathFromPattern("/{slug}", { id: "1", slug: "alpha" })).toBe("/alpha");
		expect(pathFromPattern("/s/{id}", { id: "01X", slug: "alpha" })).toBe("/s/01X");
		expect(pathFromPattern("/{year}/{slug}", { id: "1", slug: "alpha" })).toBeNull();
		expect(pathFromPattern(null, { id: "1", slug: "alpha" })).toBeNull();
	});

	it("reads nested and flat entries", () => {
		expect(readEntry({ id: "1", slug: "alpha", data: { title: " Alpha " } })).toEqual({
			id: "1",
			slug: "alpha",
			title: "Alpha",
		});
		expect(readEntry({ id: "1", slug: "alpha", title: "Flat" }).title).toBe("Flat");
	});
});

describe("navigation", () => {
	it("validates the query", () => {
		expect(parseNavQuery({ collection: "episodes", series: "alpha", number: "2" })).toEqual({
			collection: "episodes",
			series: "alpha",
			number: 2,
		});
		expect(parseNavQuery({ collection: ["episodes"], series: "alpha" })).toEqual({
			collection: "episodes",
			series: "alpha",
		});
		expect(parseNavQuery({ series: "alpha" })).toEqual({ error: "collection is required" });
		expect(parseNavQuery({ collection: "episodes" })).toEqual({ error: "series is required" });
		expect(parseNavQuery({ collection: "episodes", series: "a", number: "x" })).toEqual({
			error: "number must be a whole number",
		});
	});

	function fakeContent(numbers: number[]): ContentLister & { calls: unknown[] } {
		const calls: unknown[] = [];
		return {
			calls,
			async list(_collection, options) {
				calls.push(options);
				const range = options.where?.fieldFilters?.number as
					| { lt?: number; gt?: number }
					| undefined;
				let matching = [...numbers];
				if (range?.lt !== undefined) matching = matching.filter((n) => n < (range.lt as number));
				if (range?.gt !== undefined) matching = matching.filter((n) => n > (range.gt as number));
				matching.sort((a, b) => (options.orderBy?.number === "desc" ? b - a : a - b));
				const n = matching[0];
				return {
					items:
						n === undefined
							? []
							: [{ id: `id-${n}`, slug: `s-${n}`, data: { title: `#${n}`, number: n } }],
					hasMore: false,
				};
			},
		};
	}

	it("finds first, previous, next and latest among published installments", async () => {
		const content = fakeContent([1, 2, 4, 5]);
		const nav = await loadNavigation(
			content,
			{ collection: "episodes", series: "alpha", number: 4 },
			fields,
		);
		expect(nav.first?.number).toBe(1);
		expect(nav.previous?.number).toBe(2);
		expect(nav.next?.number).toBe(5);
		expect(nav.latest?.number).toBe(5);
		expect(content.calls).toHaveLength(4);
		expect(content.calls[0]).toMatchObject({
			limit: 1,
			where: { status: "published", fieldFilters: { series: "alpha" } },
		});
	});

	it("returns only first and latest without a number", async () => {
		const content = fakeContent([1, 2]);
		const nav = await loadNavigation(content, { collection: "episodes", series: "alpha" }, fields);
		expect(nav).toMatchObject({ previous: null, next: null });
		expect(content.calls).toHaveLength(2);
	});
});

describe("health", () => {
	it("reports counts, gaps, duplicates and a lagging counter", () => {
		const reports = summarizeSeries(
			[
				{ series: "b", number: 1 },
				{ series: "a", number: 1 },
				{ series: "a", number: 2 },
				{ series: "a", number: 2 },
				{ series: "a", number: 5 },
				{ series: "a", number: undefined },
				{ series: undefined, number: 9 },
			],
			new Map([
				["a", 3],
				["b", 1],
			]),
		);
		expect(reports.map((r) => r.series)).toEqual(["a", "b"]);
		expect(reports[0]).toEqual({
			series: "a",
			count: 5,
			unnumbered: 1,
			min: 1,
			max: 5,
			duplicates: [2],
			missing: [3, 4],
			missingCount: 2,
			counter: 3,
			counterBehind: true,
		});
		expect(reports[1]?.counterBehind).toBe(false);
	});

	it("stops scanning at the page limit", async () => {
		let page = 0;
		const content: ContentLister = {
			async list() {
				page++;
				return {
					items: [{ id: `${page}`, slug: null, data: { series: "a", number: page } }],
					cursor: `c${page}`,
					hasMore: true,
				};
			},
		};
		const scan = await scanCollection(content, "episodes", fields, new TimeBudget(10_000), 3);
		expect(scan).toMatchObject({ complete: false, calls: 3 });
		expect(scan.entries).toHaveLength(3);
	});
});

describe("schema profile", () => {
	it("describes the series, installment and chapter collections", () => {
		const profile = serialProfile({
			installmentCollections: ["episodes", { slug: "issues", label: "Issues" }],
			chaptersCollection: "chapters",
		});
		expect(profile.map((c) => c.slug)).toEqual(["series", "episodes", "issues", "chapters"]);
		expect(profile[1]).toMatchObject({
			label: "Episodes",
			fields: [
				{ slug: "series", type: "string", indexed: true },
				{ slug: "number", type: "integer", indexed: true },
			],
		});
		expect(profile[2]?.label).toBe("Issues");
	});

	it("refuses unsafe names", () => {
		expect(() => serialProfile({ installmentCollections: [] })).toThrow();
		expect(() => serialProfile({ installmentCollections: ["Bad Name"] })).toThrow();
		expect(() => navigationIndexSql("x; DROP TABLE users")).toThrow();
	});

	it("builds the composite navigation index", () => {
		expect(navigationIndexSql("episodes")).toBe(
			"CREATE INDEX IF NOT EXISTS mm_series_nav_episodes ON ec_episodes (series, number, id) WHERE deleted_at IS NULL",
		);
		expect(navigationIndexSql("issues", { seriesField: "show", numberField: "issue" })).toContain(
			"ON ec_issues (show, issue, id)",
		);
	});
});
