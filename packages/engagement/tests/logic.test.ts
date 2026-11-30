import { describe, expect, it } from "vitest";
import { counterId, isoWeek, periodKey } from "../src/counters.js";
import { dailySalt, isBot, utcDay, visitorHash } from "../src/visitors.js";

describe("ISO weeks", () => {
	it("matches ISO 8601, including year boundaries", () => {
		expect(isoWeek(new Date("2026-12-01T12:00:00Z"))).toBe("2026-W49");
		expect(isoWeek(new Date("2021-01-03T00:00:00Z"))).toBe("2020-W53");
		expect(isoWeek(new Date("2024-12-30T00:00:00Z"))).toBe("2025-W01");
		expect(isoWeek(new Date("2026-01-01T00:00:00Z"))).toBe("2026-W01");
	});

	it("keys periods and counters", () => {
		const now = new Date("2026-12-01T00:00:00Z");
		expect(periodKey("all", now)).toBe("all");
		expect(periodKey("week", now)).toBe("2026-W49");
		expect(counterId("all", "episodes", "01ABC")).toBe("all|episodes|01ABC");
		// Weekly keys sort before "all", so pruning by `period < cutoff` never touches totals.
		expect("2026-W49" < "all").toBe(true);
	});
});

describe("visitors", () => {
	it("filters crawlers, previews and scripts", () => {
		expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(true);
		expect(isBot("facebookexternalhit/1.1")).toBe(true);
		expect(isBot("curl/8.4.0")).toBe(true);
		expect(isBot("")).toBe(true);
		expect(isBot(null)).toBe(true);
		expect(
			isBot("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15"),
		).toBe(false);
	});

	it("hashes visitors under a salt that changes daily", async () => {
		const values = new Map<string, { value: unknown; revision: string }>();
		let revision = 0;
		const kv = {
			async getVersioned<T>(key: string) {
				return (values.get(key) as { value: T; revision: string } | undefined) ?? null;
			},
			async compareAndSet(key: string, expected: string | null, value: unknown) {
				const current = values.get(key);
				if ((current?.revision ?? null) !== expected) return { applied: false };
				values.set(key, { value, revision: String(++revision) });
				return { applied: true };
			},
		};
		const monday = new Date("2026-11-30T10:00:00Z");
		const salt = await dailySalt(kv, monday);
		expect(await dailySalt(kv, new Date("2026-11-30T23:59:00Z"))).toBe(salt);
		const tuesday = await dailySalt(kv, new Date("2026-12-01T00:01:00Z"));
		expect(tuesday).not.toBe(salt);
		expect(utcDay(monday)).toBe("2026-11-30");

		const a = await visitorHash(salt, "203.0.113.7", "UA");
		expect(a).toMatch(/^[0-9a-f]{32}$/);
		expect(await visitorHash(salt, "203.0.113.7", "UA")).toBe(a);
		expect(await visitorHash(tuesday, "203.0.113.7", "UA")).not.toBe(a);
		expect(await visitorHash(salt, "203.0.113.8", "UA")).not.toBe(a);
	});
});
