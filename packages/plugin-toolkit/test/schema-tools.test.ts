import { describe, expect, it, vi } from "vitest";
import { checkContract, describeProblem } from "../src/contract.js";
import { guardAfterHook, rejectSave, TimeBudget } from "../src/hooks.js";
import {
	type CollectionDefinition,
	findReservedSlugs,
	mergeDefinitions,
	planMigration,
} from "../src/migrate.js";
import type { CollectionInfo, SchemaReader } from "../src/schema.js";

const live: CollectionInfo[] = [
	{
		slug: "stories",
		fields: [
			{ slug: "title", type: "string" },
			{ slug: "series", type: "string", indexed: true },
			{ slug: "number", type: "integer" },
			{ slug: "summary", type: "text" },
		],
	},
];
const reader: SchemaReader = {
	getCollection: async (slug) => live.find((c) => c.slug === slug) ?? null,
};

describe("checkContract", () => {
	it("passes when everything is present", async () => {
		const report = await checkContract(reader, [
			{ collection: "stories", fields: [{ field: "series", type: "string", indexed: true }] },
		]);
		expect(report).toEqual({ ok: true, problems: [] });
	});

	it("reports missing collections, fields, wrong types and missing flags", async () => {
		const report = await checkContract(reader, [
			{
				collection: "stories",
				fields: [
					{ field: "number", type: "integer", indexed: true },
					{ field: "summary", type: ["string", "url"] },
					{ field: "early_access_at", type: "datetime", purpose: "early access" },
					{ field: "title", type: "string", searchable: true },
				],
			},
			{ collection: "chapters", fields: [] },
		]);
		expect(report.ok).toBe(false);
		expect(report.problems.map((p) => p.kind)).toEqual([
			"not-indexed",
			"wrong-type",
			"missing-field",
			"not-searchable",
			"missing-collection",
		]);
		expect(report.problems.map(describeProblem)).toEqual([
			'Field "stories.number" must be indexed.',
			'Field "stories.summary" is text, expected string or url.',
			'Field "stories.early_access_at" doesn\'t exist (expected datetime).',
			'Field "stories.title" must be searchable.',
			'Collection "chapters" doesn\'t exist.',
		]);
	});
});

describe("planMigration", () => {
	const desired: CollectionDefinition[] = [
		{
			slug: "stories",
			label: "Stories",
			fields: [
				{ slug: "series", label: "Series", type: "string", indexed: true },
				{ slug: "number", label: "Number", type: "integer", indexed: true },
				{ slug: "summary", label: "Summary", type: "string" },
				{ slug: "early_access_at", label: "Early access", type: "datetime", indexed: true },
			],
		},
		{
			slug: "chapters",
			label: "Chapters",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		},
	];

	it("adds, updates flags and reports conflicts, but never removes", () => {
		expect(planMigration(desired, live)).toEqual([
			{ kind: "update-field", collection: "stories", field: "number", changes: { indexed: true } },
			{
				kind: "conflict",
				collection: "stories",
				field: "summary",
				reason: "is text on the site but string is required",
			},
			{ kind: "add-field", collection: "stories", field: desired[0]?.fields[3] },
			{ kind: "create-collection", collection: desired[1] },
		]);
	});

	it("merges definitions from several packages", () => {
		const merged = mergeDefinitions([
			{
				slug: "stories",
				label: "Stories",
				fields: [{ slug: "series", label: "Series", type: "string" }],
			},
			{
				slug: "stories",
				label: "Stories",
				fields: [
					{ slug: "series", label: "Series", type: "string", indexed: true },
					{ slug: "pages", label: "Pages", type: "repeater" },
				],
			},
		]);
		expect(merged).toHaveLength(1);
		expect(merged[0]?.fields.map((f) => [f.slug, f.indexed])).toEqual([
			["series", true],
			["pages", undefined],
		]);
		expect(() =>
			mergeDefinitions([
				{ slug: "s", label: "S", fields: [{ slug: "x", label: "X", type: "string" }] },
				{ slug: "s", label: "S", fields: [{ slug: "x", label: "X", type: "integer" }] },
			]),
		).toThrow(/both string and integer/);
	});
});

describe("hooks", () => {
	it("guardAfterHook logs instead of throwing", async () => {
		const log = { warn: vi.fn(), error: vi.fn() };
		const hook = guardAfterHook("notify:afterPublish", async () => {
			throw new Error("provider down");
		});
		await expect(hook({}, { log })).resolves.toBeUndefined();
		expect(log.error).toHaveBeenCalledWith("notify:afterPublish failed", {
			error: "provider down",
		});
	});

	it("TimeBudget counts down", () => {
		let now = 1000;
		const budget = new TimeBudget(500, () => now);
		expect(budget.remaining()).toBe(500);
		now = 1400;
		expect(budget.exhausted(50)).toBe(false);
		expect(budget.exhausted(150)).toBe(true);
		now = 2000;
		expect(budget.remaining()).toBe(0);
	});
});

describe("reserved slugs", () => {
	it("finds and rejects names EmDash reserves", () => {
		const definitions: CollectionDefinition[] = [
			{
				slug: "series",
				label: "Series",
				fields: [
					{ slug: "status", label: "Status", type: "select" },
					{ slug: "series_status", label: "Series status", type: "select" },
				],
			},
			{ slug: "media", label: "Media", fields: [] },
		];
		expect(findReservedSlugs(definitions)).toEqual(['field "series.status"', 'collection "media"']);
		expect(() => planMigration(definitions, [])).toThrow(/reserves field "series.status"/);
	});
});

describe("rejectSave", () => {
	it("builds EmDash's save-rejection envelope", () => {
		expect(rejectSave("  Slug is reserved  ")).toEqual({
			__emdashSandboxHookResult: true,
			version: 1,
			error: { code: "SAVE_REJECTED", reason: "Slug is reserved" },
		});
		expect(() => rejectSave("   ")).toThrow();
		expect(rejectSave("x".repeat(600)).error.reason).toHaveLength(500);
	});
});
