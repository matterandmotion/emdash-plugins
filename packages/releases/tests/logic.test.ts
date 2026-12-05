import { describe, expect, it } from "vitest";
import { INSTALLMENT_FIELDS, releaseProfile, SERIES_FIELDS } from "../profile/index.mjs";
import { bufferAlert, bufferReports } from "../src/buffers.js";
import { onHiatus, readDays, readTimestamp, selectCollections } from "../src/fields.js";
import { describeSchedule, nextSlots, parseSchedule, zonedTime } from "../src/schedule.js";
import { seriesReleaseFrom } from "../src/series-cache.js";
import { DEFAULT_SETTINGS, parseSettings, parseTier } from "../src/settings.js";
import { decideWindow, type EntryState, isOpen, openTime, type Window } from "../src/windows.js";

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

	it("gives a window stored before open times existed one, as `rebuild` does", () => {
		const earlyAccessAt = new Date(Date.parse(RELEASE) - 3 * DAY).toISOString();
		const stored = "2027-01-09T18:00:00.000Z";
		const old = decideWindow(entry(), series, null, options).window as Window;
		const { openAt: _openAt, ...previous } = { ...old, updatedAt: stored };
		const current = entry({ data: { title: "Part One", early_access_at: earlyAccessAt } });
		// Rebuild recomputes; a save doesn't. Both keep the time it opened.
		for (const recompute of [true, false]) {
			const decision = decideWindow(current, series, previous, { ...options, recompute });
			expect(decision.window).toMatchObject({ kind: "early", earlyAccessAt, openAt: stored });
		}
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
		const noDays = { earlyAccessDays: 0, tier: null };
		const decision = decideWindow(
			entry({ data: { early_access_at: old } }),
			noDays,
			{ computed: old } as Window,
			options,
		);
		expect(decision.write).toBeNull();
		// No access, but a record of the value being cleared until the clear is seen.
		expect(decision.window).toMatchObject({ kind: "none", computed: null, replaced: old });
		const cleared = decideWindow(entry(), noDays, decision.window, options);
		expect(cleared).toEqual({ window: null });
	});

	it("still owns its date when a write over it never landed (R-8)", () => {
		const old = "2027-01-08T09:00:00.000Z";
		const fresh = new Date(Date.parse(RELEASE) - 3 * DAY).toISOString();
		const first = decideWindow(
			entry({ data: { early_access_at: old } }),
			series,
			{ computed: old } as Window,
			options,
		);
		expect(first.write).toBe(fresh);
		expect(first.window).toMatchObject({ computed: fresh, replaced: old });
		// The window was stored, the entry write wasn't: the entry still says `old`.
		for (const recompute of [true, false]) {
			const retry = decideWindow(entry({ data: { early_access_at: old } }), series, first.window, {
				...options,
				recompute,
			});
			// Still ours: a rebuild or reschedule recomputes it, a save keeps it as ours.
			expect(retry.window?.computed).toBe(recompute ? fresh : old);
			expect(retry.write).toBe(recompute ? fresh : undefined);
		}
		// Once the write is seen, the old value is forgotten.
		const landed = decideWindow(entry({ data: { early_access_at: fresh } }), series, first.window, {
			...options,
			recompute: false,
		});
		expect(landed.window).toMatchObject({ computed: fresh, replaced: null });
		expect(landed.write).toBeUndefined();
	});

	it("gives members-only drafts an open time that edits keep", () => {
		const members = entry({ status: "draft", data: { members_only: true } });
		const first = decideWindow(members, series, null, options).window as Window;
		expect(first).toMatchObject({ kind: "members", openAt: NOW.toISOString() });
		const later = { ...options, now: new Date(NOW.getTime() + DAY) };
		expect(decideWindow(members, series, first, later).window?.openAt).toBe(NOW.toISOString());
		// Stored before open times existed: when it was last stored.
		const legacy = { ...first, openAt: null, updatedAt: "2027-01-01T00:00:00.000Z" };
		expect(decideWindow(members, series, legacy, later).window?.openAt).toBe(
			"2027-01-01T00:00:00.000Z",
		);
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
		expect(seriesReleaseFrom(cache, "alpha")).toMatchObject({
			earlyAccessDays: 2,
			tier: "supporter",
		});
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

const iso = (instant: number) => new Date(instant).toISOString();

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected a value");
	return value;
}

describe("schedules", () => {
	it("reads days, a time and a time zone", () => {
		expect(parseSchedule("Mon, Thu 09:00 America/New_York", "UTC")).toEqual({
			days: [1, 4],
			hour: 9,
			minute: 0,
			timeZone: "America/New_York",
		});
		expect(parseSchedule("weekdays at 7.30", "Europe/London")).toMatchObject({
			days: [1, 2, 3, 4, 5],
			hour: 7,
			minute: 30,
			timeZone: "Europe/London",
		});
		expect(parseSchedule("daily", "UTC")).toMatchObject({ days: [0, 1, 2, 3, 4, 5, 6], hour: 9 });
		expect(describeSchedule(must(parseSchedule("thursday & monday 18:05 utc", "Asia/Tokyo")))).toBe(
			"Mon, Thu 18:05 UTC",
		);
	});

	it("rejects what it can't read", () => {
		expect(parseSchedule("09:00", "UTC")).toBeNull();
		expect(parseSchedule("Mon 25:00", "UTC")).toBeNull();
		expect(parseSchedule("Fri 18:00 Mars/Olympus", "UTC")).toBeNull();
		expect(parseSchedule("every other Tuesday", "UTC")).toBeNull();
		expect(parseSchedule("", "UTC")).toBeNull();
	});

	it("converts wall-clock times, including daylight-saving changes", () => {
		const ny = "America/New_York";
		expect(iso(zonedTime({ year: 2027, month: 1, day: 4 }, 9, 0, ny))).toBe(
			"2027-01-04T14:00:00.000Z",
		);
		expect(iso(zonedTime({ year: 2027, month: 7, day: 5 }, 9, 0, ny))).toBe(
			"2027-07-05T13:00:00.000Z",
		);
		// Clocks go forward at 02:00: 02:30 doesn't exist and becomes 03:30.
		expect(iso(zonedTime({ year: 2027, month: 3, day: 14 }, 2, 30, ny))).toBe(
			"2027-03-14T07:30:00.000Z",
		);
		// Clocks go back at 02:00: 01:30 happens twice; the first one counts.
		expect(iso(zonedTime({ year: 2027, month: 11, day: 7 }, 1, 30, ny))).toBe(
			"2027-11-07T05:30:00.000Z",
		);
		expect(iso(zonedTime({ year: 2027, month: 1, day: 4 }, 23, 45, "Asia/Kolkata"))).toBe(
			"2027-01-04T18:15:00.000Z",
		);
	});

	it("finds the next free slots, across a daylight-saving change", () => {
		const schedule = must(parseSchedule("Mon, Thu 09:00 America/New_York", "UTC"));
		const after = Date.parse("2027-03-10T00:00:00Z");
		expect(nextSlots(schedule, after, 3, new Set()).map(iso)).toEqual([
			"2027-03-11T14:00:00.000Z",
			"2027-03-15T13:00:00.000Z",
			"2027-03-18T13:00:00.000Z",
		]);
		const taken = new Set([Date.parse("2027-03-15T13:00:00Z")]);
		expect(nextSlots(schedule, after, 2, taken).map(iso)).toEqual([
			"2027-03-11T14:00:00.000Z",
			"2027-03-18T13:00:00.000Z",
		]);
		// A slot at exactly `after` is in the past.
		expect(nextSlots(schedule, Date.parse("2027-03-11T14:00:00Z"), 1, new Set()).map(iso)).toEqual([
			"2027-03-15T13:00:00.000Z",
		]);
	});
});

describe("hiatus and buffers", () => {
	const now = new Date("2027-01-10T12:00:00Z");

	it("ends a dated hiatus by itself", () => {
		const base = { earlyAccessDays: 0, tier: null };
		expect(onHiatus({ ...base, onHiatus: true }, now)).toBe(true);
		expect(onHiatus({ ...base, onHiatus: true, hiatusUntil: "2027-02-01T00:00:00Z" }, now)).toBe(
			true,
		);
		expect(onHiatus({ ...base, onHiatus: true, hiatusUntil: "2027-01-01T00:00:00Z" }, now)).toBe(
			false,
		);
		expect(onHiatus({ ...base, onHiatus: false }, now)).toBe(false);
	});

	it("flags scheduled series running low, unless paused", () => {
		const series = {
			alpha: { earlyAccessDays: 0, tier: null, title: "Alpha", schedule: "Mon 09:00" },
			beta: { earlyAccessDays: 0, tier: null, schedule: "Tue 09:00", onHiatus: true },
			gamma: { earlyAccessDays: 0, tier: null, schedule: "sometimes" },
			delta: { earlyAccessDays: 3, tier: null },
		};
		const reports = bufferReports(series, new Map([["alpha", 1]]), {
			timeZone: "UTC",
			threshold: 2,
			now,
		});
		expect(reports.map((r) => [r.series, r.low, r.scheduled])).toEqual([
			["alpha", true, 1],
			["beta", false, 0],
			["gamma", false, 0],
		]);
		expect(reports[2]?.unreadable).toBe("sometimes");
		expect(
			bufferReports(series, new Map(), { timeZone: "UTC", threshold: 0, now }).some((r) => r.low),
		).toBe(false);
		const alert = bufferAlert(must(reports[0]), "Demo");
		expect(alert.subject).toBe("Alpha has 1 entry scheduled");
		expect(alert.text).toContain("Mon 09:00 UTC");
	});

	it("reads the schedule settings", () => {
		expect(
			parseSettings([
				{ key: "timeZone", value: "Asia/Dhaka" },
				{ key: "bufferThreshold", value: "3" },
				{ key: "alertEmail", value: " owner@example.com " },
			]),
		).toMatchObject({
			timeZone: "Asia/Dhaka",
			bufferThreshold: 3,
			alertEmail: "owner@example.com",
		});
		expect(
			parseSettings([
				{ key: "timeZone", value: "Nowhere/Land" },
				{ key: "bufferThreshold", value: "-1" },
				{ key: "alertEmail", value: "not an email" },
			]),
		).toMatchObject({ timeZone: "UTC", bufferThreshold: 2, alertEmail: null });
	});
});

describe("openTime", () => {
	const now = new Date("2030-06-10T12:00:00.000Z");
	const early = (fields: Partial<Window>): Window => ({
		kind: "early",
		collection: "episodes",
		id: "e1",
		slug: "e1",
		series: null,
		title: null,
		earlyAccessAt: "2030-06-01T00:00:00.000Z",
		releaseAt: "2030-06-20T00:00:00.000Z",
		tier: null,
		computed: null,
		updatedAt: "2030-06-05T00:00:00.000Z",
		...fields,
	});

	it("is the early-access time, or now when that has already passed", () => {
		expect(openTime("2030-06-15T00:00:00.000Z", null, now)).toBe("2030-06-15T00:00:00.000Z");
		expect(openTime("2030-06-01T00:00:00.000Z", null, now)).toBe(now.toISOString());
	});

	it("keeps the stored time while the early-access time is unchanged", () => {
		const previous = early({ openAt: "2030-06-05T00:00:00.000Z" });
		expect(openTime("2030-06-01T00:00:00.000Z", previous, now)).toBe("2030-06-05T00:00:00.000Z");
	});

	it("keeps the time an open entry opened when it is rescheduled and stays open", () => {
		const previous = early({ openAt: "2030-06-05T00:00:00.000Z" });
		// A new early-access time that has passed too: still the time it first opened.
		expect(openTime("2030-06-02T00:00:00.000Z", previous, now)).toBe("2030-06-05T00:00:00.000Z");
		// Moved into the future it closes, and opens again then.
		expect(openTime("2030-06-12T00:00:00.000Z", previous, now)).toBe("2030-06-12T00:00:00.000Z");
		// Not open yet before: it opens at its new time, or now if that has passed.
		const waiting = early({
			earlyAccessAt: "2030-06-15T00:00:00.000Z",
			openAt: "2030-06-15T00:00:00.000Z",
		});
		expect(openTime("2030-06-09T00:00:00.000Z", waiting, now)).toBe(now.toISOString());
		expect(openTime("2030-06-11T00:00:00.000Z", waiting, now)).toBe("2030-06-11T00:00:00.000Z");
	});

	it("uses the last store time for windows saved before open times existed", () => {
		expect(openTime("2030-06-01T00:00:00.000Z", early({}), now)).toBe("2030-06-05T00:00:00.000Z");
		const notYet = early({ earlyAccessAt: "2030-06-15T00:00:00.000Z" });
		expect(openTime("2030-06-15T00:00:00.000Z", notYet, now)).toBe("2030-06-15T00:00:00.000Z");
	});
});
