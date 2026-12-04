import { describe, expect, it } from "vitest";
import {
	bookmarkKey,
	followKey,
	MERGE_BATCH,
	mergeSize,
	parseCollection,
	parseEntryId,
	parseLimit,
	parseMergeInput,
	parsePosition,
	parseSeries,
	parseTimestamp,
	progressKey,
} from "../src/model.js";
import {
	CAP_CEILINGS,
	collectionAllowed,
	DEFAULT_SETTINGS,
	parseSettings,
} from "../src/settings.js";

const NOW = new Date("2027-01-10T12:00:00.000Z");

describe("settings", () => {
	it("defaults everything EmDash doesn't return", () => {
		expect(parseSettings([])).toEqual(DEFAULT_SETTINGS);
	});

	it("parses saved values, with the legacy prefix", () => {
		const settings = parseSettings([
			{ key: "settings:collections", value: "episodes, notes,Bad Slug,episodes" },
			{ key: "seriesField", value: " story " },
			{ key: "maxBookmarks", value: "25" },
			{ key: "maxProgress", value: 12.9 },
			{ key: "maxFollows", value: 0 },
		]);
		expect(settings).toEqual({
			collections: ["episodes", "notes"],
			seriesField: "story",
			maxBookmarks: 25,
			maxProgress: 12,
			maxFollows: DEFAULT_SETTINGS.maxFollows,
		});
	});

	it("keeps caps under their ceilings and falls back on bad values", () => {
		const settings = parseSettings([
			{ key: "maxBookmarks", value: 1e9 },
			{ key: "maxProgress", value: "lots" },
			{ key: "maxFollows", value: -3 },
			{ key: "seriesField", value: "not a slug" },
		]);
		expect(settings.maxBookmarks).toBe(CAP_CEILINGS.maxBookmarks);
		expect(settings.maxProgress).toBe(DEFAULT_SETTINGS.maxProgress);
		expect(settings.maxFollows).toBe(DEFAULT_SETTINGS.maxFollows);
		expect(settings.seriesField).toBe("series");
	});

	it("allows every collection unless a list is set", () => {
		expect(collectionAllowed(DEFAULT_SETTINGS, "anything")).toBe(true);
		const limited = { ...DEFAULT_SETTINGS, collections: ["episodes"] };
		expect(collectionAllowed(limited, "episodes")).toBe(true);
		expect(collectionAllowed(limited, "pages")).toBe(false);
	});
});

describe("parsing reader input", () => {
	it("accepts collection slugs and entry IDs only", () => {
		expect(parseCollection(" episodes ")).toBe("episodes");
		expect(parseCollection("Episodes")).toBeNull();
		expect(parseCollection("ec_x; drop")).toBeNull();
		expect(parseCollection(42)).toBeNull();
		expect(parseEntryId("01JD4Z0000000000000000000A")).toBe("01JD4Z0000000000000000000A");
		expect(parseEntryId("seed-entry_1")).toBe("seed-entry_1");
		expect(parseEntryId("a:b")).toBeNull();
		expect(parseEntryId("x".repeat(65))).toBeNull();
		expect(parseEntryId("")).toBeNull();
	});

	it("accepts printable series values up to 200 characters", () => {
		expect(parseSeries(" the-long-road ")).toBe("the-long-road");
		expect(parseSeries("café")).toBe("café");
		expect(parseSeries("")).toBeNull();
		expect(parseSeries("a\nb")).toBeNull();
		expect(parseSeries("x".repeat(201))).toBeNull();
		expect(parseSeries(7)).toBeNull();
	});

	it("reads positions as none, a number in range, or invalid", () => {
		expect(parsePosition(undefined)).toBeNull();
		expect(parsePosition(null)).toBeNull();
		expect(parsePosition(0)).toBe(0);
		expect(parsePosition(12)).toBe(12);
		expect(parsePosition(0.1234567891)).toBe(0.123457);
		expect(parsePosition(-1)).toBeUndefined();
		expect(parsePosition(Number.NaN)).toBeUndefined();
		expect(parsePosition(2e9)).toBeUndefined();
		expect(parsePosition("0.5")).toBeUndefined();
	});

	it("clamps list limits", () => {
		expect(parseLimit(undefined, 20, 50)).toBe(20);
		expect(parseLimit("5", 20, 50)).toBe(5);
		expect(parseLimit(500, 20, 50)).toBe(50);
		expect(parseLimit(0, 20, 50)).toBe(20);
	});

	it("clamps client timestamps to now and refuses nonsense", () => {
		expect(parseTimestamp("2026-12-01T10:00:00Z", NOW)).toBe("2026-12-01T10:00:00.000Z");
		expect(parseTimestamp(Date.parse("2026-12-01T10:00:00Z"), NOW)).toBe(
			"2026-12-01T10:00:00.000Z",
		);
		expect(parseTimestamp("2099-01-01T00:00:00Z", NOW)).toBe(NOW.toISOString());
		expect(parseTimestamp("1970-01-01T00:00:00Z", NOW)).toBe(NOW.toISOString());
		expect(parseTimestamp("yesterday", NOW)).toBe(NOW.toISOString());
		expect(parseTimestamp(undefined, NOW)).toBe(NOW.toISOString());
	});
});

describe("keys", () => {
	it("scopes every key to the reader", () => {
		expect(bookmarkKey("u1", "episodes", "e1")).toBe("u1:episodes:e1");
		expect(progressKey("u1", "episodes", { series: "alpha", entryId: "e1" })).toBe(
			"u1:episodes:s:alpha",
		);
		expect(progressKey("u1", "notes", { series: null, entryId: "n1" })).toBe("u1:notes:e:n1");
		expect(followKey("u1", "episodes", "alpha")).toBe("u1:s:episodes:alpha");
		expect(followKey("u1", "episodes", null)).toBe("u1:c:episodes");
	});

	it("keeps series and entry progress apart", () => {
		expect(progressKey("u", "c", { series: "x", entryId: "x" })).not.toBe(
			progressKey("u", "c", { series: null, entryId: "x" }),
		);
	});
});

describe("guest merge input", () => {
	it("validates each item and reports the bad ones by kind and index", () => {
		const parsed = parseMergeInput(
			{
				bookmarks: [
					{ collection: "episodes", id: "e1", at: "2026-12-01T00:00:00Z" },
					{ collection: "Episodes", id: "e2" },
					"junk",
					{ collection: "episodes", id: "e1" },
				],
				progress: [
					{ collection: "episodes", id: "e2", position: 3, at: "2026-12-03T00:00:00Z" },
					{ collection: "episodes", id: "e1", position: 0.5, at: "2026-12-02T00:00:00Z" },
					{ collection: "episodes", id: "e3", position: -1 },
				],
				follows: [
					{ collection: "episodes", series: "alpha" },
					{ collection: "notes" },
					{ collection: "notes", series: "" },
					{ collection: "episodes", series: "a\u0000b" },
				],
			},
			NOW,
		);
		expect(parsed.bookmarks).toEqual([
			{ index: 0, collection: "episodes", id: "e1", at: "2026-12-01T00:00:00.000Z" },
		]);
		// Oldest first, so the newest write for a series lands last.
		expect(parsed.progress.map((item) => item.id)).toEqual(["e1", "e2"]);
		expect(parsed.follows).toEqual([
			{ index: 0, collection: "episodes", series: "alpha", at: NOW.toISOString() },
			{ index: 1, collection: "notes", series: null, at: NOW.toISOString() },
		]);
		expect(parsed.skipped).toEqual([
			{ kind: "bookmarks", index: 1, reason: "invalid" },
			{ kind: "bookmarks", index: 2, reason: "invalid" },
			{ kind: "progress", index: 2, reason: "invalid" },
			{ kind: "follows", index: 3, reason: "invalid" },
		]);
		// The repeated bookmark and the second collection follow.
		expect(parsed.repeats).toBe(2);
	});

	it("counts items before parsing, so oversized requests are refused whole", () => {
		const many = Array.from({ length: MERGE_BATCH + 1 }, (_, i) => ({
			collection: "episodes",
			id: `e${i}`,
		}));
		expect(mergeSize({ bookmarks: many })).toBe(MERGE_BATCH + 1);
		expect(mergeSize({ bookmarks: "nope", progress: [{}], follows: null })).toBe(1);
	});
});
