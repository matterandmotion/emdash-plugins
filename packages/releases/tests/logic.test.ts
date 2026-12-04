import { describe, expect, it } from "vitest";
import { INSTALLMENT_FIELDS, releaseProfile, SERIES_FIELDS } from "../profile/index.mjs";
import { readDays, readTimestamp, selectCollections } from "../src/fields.js";
import { seriesReleaseFrom } from "../src/series-cache.js";
import { DEFAULT_SETTINGS, parseSettings, parseTier } from "../src/settings.js";
import { decideWindow, type EntryState, isOpen, type Window } from "../src/windows.js";

const DAY = 86_400_000;
const NOW = new Date("2027-01-10T12:00:00.000Z");
const RELEASE = "2027-01-12T09:00:00.000Z";

function entry(overrides: Partial<EntryState> = {}): EntryState {
	return {
		collection: "episodes",
		id: "e1",
		slug: "part-one",
		status: "scheduled",
		scheduledAt: RELEASE,
		data: { title: "Part One" },
		series: "alpha",
		...overrides,
	};
}

const options = { defaultTier: null, now: NOW, recompute: true };

describe("settings", () => {
	it("defaults and validates", () => {
		expect(parseSettings([])).toEqual(DEFAULT_SETTINGS);
		expect(
			parseSettings([
				{ key: "collections", value: "chapters, Bad Name" },
				{ key: "settings:seriesField", value: "story" },
				{ key: "defaultTier", value: " Supporter " },
			]),
		).toMatchObject({ collections: ["chapters"], seriesField: "story", defaultTier: "supporter" });
		expect(parseTier("no spaces allowed")).toBeNull();
	});
});

describe("fields", () => {
	it("reads days and timestamps defensively", () => {
		expect(readDays(3)).toBe(3);
		expect(readDays("2.7")).toBe(2);
		expect(readDays(-1)).toBe(0);
		expect(readDays(9999)).toBe(366);
		expect(readTimestamp("2027-01-01T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
		expect(readTimestamp("soon")).toBeNull();
	});

	it("finds collections with the early-access field", () => {
		const schema = [
			{ slug: "chapters", fields: [{ slug: "early_access_at", type: "datetime" }] },
			{ slug: "pages", fields: [{ slug: "early_access_at", type: "string" }] },
			{ slug: "series", fields: [{ slug: "early_access_at", type: "datetime" }] },
		] as never;
		expect(selectCollections(schema, DEFAULT_SETTINGS)).toEqual(["chapters"]);
	});
});

describe("decideWindow", () => {
	const series = { earlyAccessDays: 3, tier: "supporter" };

	it("computes early access from the series and writes it", () => {
		const decision = decideWindow(entry(), series, null, options);
		const expected = new Date(Date.parse(RELEASE) - 3 * DAY).toISOString();
		expect(decision.write).toBe(expected);
		expect(decision.window).toMatchObject({
			kind: "early",
			earlyAccessAt: expected,
			releaseAt: RELEASE,
			tier: "supporter",
			computed: expected,
		});
	});

	it("keeps an editor's date", () => {
		const typed = "2027-01-11T00:00:00.000Z";
		const decision = decideWindow(
			entry({ data: { early_access_at: typed } }),
			series,
			null,
			options,
		);
		expect(decision.write).toBeUndefined();
		expect(decision.window).toMatchObject({ earlyAccessAt: typed, computed: null });
	});

	it("recomputes its own date after a reschedule", () => {
		const old = "2027-01-08T09:00:00.000Z";
		const previous = { computed: old } as Window;
		const decision = decideWindow(
			entry({ data: { early_access_at: old } }),
			series,
			previous,
			options,
		);
		expect(decision.write).toBe(new Date(Date.parse(RELEASE) - 3 * DAY).toISOString());
	});

	it("clears its own date when the series drops early access", () => {
		const old = "2027-01-08T09:00:00.000Z";
		const decision = decideWindow(
			entry({ data: { early_access_at: old } }),
			{ earlyAccessDays: 0, tier: null },
			{ computed: old } as Window,
			options,
		);
		expect(decision).toEqual({ window: null, write: null });
	});

	it("doesn't write when only an edit happened", () => {
		const decision = decideWindow(entry(), series, null, { ...options, recompute: false });
		expect(decision).toEqual({ window: null });
	});

	it("ignores an early-access date at or after release", () => {
		const decision = decideWindow(
			entry({ data: { early_access_at: RELEASE } }),
			series,
			null,
			options,
		);
		expect(decision.window).toBeNull();
	});

	it("gates only drafts marked members_only", () => {
		expect(decideWindow(entry({ status: "draft" }), series, null, options).window).toBeNull();
		expect(
			decideWindow(
				entry({ status: "draft", data: { members_only: true, access_tier: "gold" } }),
				series,
				null,
				options,
			).window,
		).toMatchObject({ kind: "members", tier: "gold", earlyAccessAt: null, releaseAt: null });
	});

	it("remembers its own date on an unscheduled draft, for the next schedule", () => {
		const ours = "2027-01-08T09:00:00.000Z";
		const decision = decideWindow(
			entry({ status: "draft", scheduledAt: null, data: { early_access_at: ours } }),
			series,
			{ computed: ours } as Window,
			options,
		);
		expect(decision.window).toMatchObject({ kind: "none", computed: ours, tier: null });
		expect(isOpen(decision.window as Window, NOW)).toBe(false);
	});

	it("has no window once published", () => {
		expect(decideWindow(entry({ status: "published" }), series, null, options)).toEqual({
			window: null,
		});
	});

	it("falls back to the default tier", () => {
		const decision = decideWindow(entry(), { earlyAccessDays: 3, tier: null }, null, {
			...options,
			defaultTier: "patron",
		});
		expect(decision.window?.tier).toBe("patron");
	});
});

describe("isOpen", () => {
	it("opens early access at its time, members-only always", () => {
		expect(isOpen({ kind: "early", earlyAccessAt: "2027-01-10T11:00:00.000Z" }, NOW)).toBe(true);
		expect(isOpen({ kind: "early", earlyAccessAt: "2027-01-10T13:00:00.000Z" }, NOW)).toBe(false);
		expect(isOpen({ kind: "members", earlyAccessAt: null }, NOW)).toBe(true);
	});
});

describe("series cache", () => {
	it("reads cached series settings", () => {
		const cache = { alpha: { earlyAccessDays: 2, tier: "supporter" } };
		expect(seriesReleaseFrom(cache, "alpha")).toEqual({ earlyAccessDays: 2, tier: "supporter" });
		expect(seriesReleaseFrom(cache, "beta")).toEqual({ earlyAccessDays: 0, tier: null });
		expect(seriesReleaseFrom(null, "alpha")).toEqual({ earlyAccessDays: 0, tier: null });
	});
});

describe("profile", () => {
	it("adds release fields to the series and installment collections", () => {
		const definitions = releaseProfile({ installmentCollections: ["chapters"] });
		expect(definitions.map((d) => d.slug)).toEqual(["series", "chapters"]);
		expect(definitions[0]?.fields.map((f) => f.slug)).toEqual(SERIES_FIELDS.map((f) => f.slug));
		expect(definitions[1]?.fields.map((f) => f.slug)).toEqual(
			INSTALLMENT_FIELDS.map((f) => f.slug),
		);
		expect(() => releaseProfile({ installmentCollections: [] })).toThrow();
	});
});
