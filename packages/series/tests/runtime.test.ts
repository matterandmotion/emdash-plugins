import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * End-to-end tests through EmDash's runtime: real saves fire the save hooks,
 * real publishes fire the policy and after-publish hooks, and routes go through
 * the host's authorization and the sandbox bridge.
 */

let host: PluginRuntimeTestHost;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Test", url: "https://example.com" } });
	await host.fixtures.collection({
		slug: "series",
		label: "Series",
		urlPattern: "/{slug}",
		fields: [{ slug: "title", label: "Title", type: "string" }],
	});
	await host.fixtures.collection({
		slug: "episodes",
		label: "Episodes",
		urlPattern: "/episodes/{slug}",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "series", label: "Series", type: "string", indexed: true },
			{ slug: "number", label: "Number", type: "integer", indexed: true },
		],
	});
	// Same fields, not indexed: auto-detection must ignore it.
	await host.fixtures.collection({
		slug: "notes",
		label: "Notes",
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "series", label: "Series", type: "string" },
			{ slug: "number", label: "Number", type: "integer" },
		],
	});
});

afterEach(async () => {
	await host.dispose();
});

type Created = {
	success: boolean;
	data?: { item: { id: string; data: Record<string, unknown> } };
	error?: unknown;
};

async function create(collection: string, data: Record<string, unknown>, slug?: string) {
	const result = (await host.actions.content.create(collection, {
		data,
		...(slug === undefined ? {} : { slug }),
	})) as Created;
	if (!result.success || !result.data)
		throw new Error(`create failed: ${JSON.stringify(result.error)}`);
	return result.data.item;
}

async function publish(collection: string, id: string) {
	const result = (await host.actions.content.publish(collection, id)) as {
		success: boolean;
		error?: { code: string; message: string; details?: unknown };
	};
	await host.waitForDeferredTasks();
	return result;
}

describe("automatic numbering", () => {
	it("numbers each series separately, in order", async () => {
		const a1 = await create("episodes", { title: "A1", series: "alpha" });
		const a2 = await create("episodes", { title: "A2", series: "alpha" });
		const b1 = await create("episodes", { title: "B1", series: "beta" });
		expect([a1.data.number, a2.data.number, b1.data.number]).toEqual([1, 2, 1]);
	});

	it("continues after an explicit number", async () => {
		await create("episodes", { title: "A10", series: "alpha", number: 10 });
		const next = await create("episodes", { title: "A11", series: "alpha" });
		expect(next.data.number).toBe(11);
		// A lower explicit number never lowers the counter.
		await create("episodes", { title: "A3", series: "alpha", number: 3 });
		expect((await create("episodes", { title: "A12", series: "alpha" })).data.number).toBe(12);
	});

	it("leaves collections without indexed fields alone", async () => {
		const note = await create("notes", { title: "N", series: "alpha" });
		expect(note.data.number ?? null).toBeNull();
	});

	it("keeps the number when an update leaves it out", async () => {
		const a1 = await create("episodes", { title: "A1", series: "alpha" });
		const updated = (await host.actions.content.update("episodes", a1.id, {
			data: { title: "Renamed" },
		})) as Created;
		expect(updated.success).toBe(true);
		const stored = await host.inspect.content.get("episodes", a1.id);
		expect(stored?.data.number).toBe(1);
	});

	it("uses only the configured collections when set", async () => {
		await host.fixtures.plugin.setting("collections", "notes");
		const note = await create("notes", { title: "N", series: "alpha" });
		const episode = await create("episodes", { title: "E", series: "alpha" });
		expect(note.data.number).toBe(1);
		expect(episode.data.number ?? null).toBeNull();
	});
});

describe("reserved series slugs", () => {
	it("refuses to publish a series with a reserved slug", async () => {
		await host.fixtures.plugin.setting("reservedSlugs", "archive, feed.xml");
		const series = await create("series", { title: "Archive" }, "archive");
		const result = await publish("series", series.id);
		expect(result.success).toBe(false);
		expect(JSON.stringify(result.error)).toContain("reserved");

		const ok = await create("series", { title: "Alpha" }, "alpha");
		expect((await publish("series", ok.id)).success).toBe(true);
	});
});

describe("series index and structured data", () => {
	it("indexes published series and describes installments", async () => {
		const series = await create("series", { title: "Alpha Story" }, "alpha");
		expect((await publish("series", series.id)).success).toBe(true);
		expect(await host.inspect.kv.get("state:series-index")).toEqual({
			alpha: { title: "Alpha Story", path: "/alpha" },
		});

		const episode = await create("episodes", { title: "Pilot", series: "alpha" }, "pilot");
		expect((await publish("episodes", episode.id)).success).toBe(true);

		const contributions = await host.transport.invokeHook("page:metadata", {
			page: {
				url: "https://example.com/episodes/pilot",
				path: "/episodes/pilot",
				locale: null,
				kind: "content",
				pageType: "article",
				title: "Pilot",
				description: null,
				canonical: null,
				image: null,
				content: { collection: "episodes", id: episode.id, slug: "pilot" },
			},
		});
		expect(contributions).toMatchObject({
			kind: "jsonld",
			id: "mm-series",
			graph: {
				"@type": "CreativeWork",
				name: "Pilot",
				position: 1,
				isPartOf: {
					"@type": "CreativeWorkSeries",
					identifier: "alpha",
					name: "Alpha Story",
					url: "https://example.com/alpha",
				},
			},
		});

		await host.actions.content.unpublish("series", series.id);
		await host.waitForDeferredTasks();
		expect(await host.inspect.kv.get("state:series-index")).toEqual({});
	});

	it("fills the index on first use when series were added without hooks", async () => {
		// Fixtures write directly, like a seed: no publish hooks run.
		await host.fixtures.content("series", {
			slug: "gamma",
			status: "published",
			data: { title: "Gamma Story" },
		});
		const episode = await create("episodes", { title: "G1", series: "gamma" }, "g1");
		await publish("episodes", episode.id);
		const before = await host.inspect.kv.get<Record<string, unknown>>("state:series-index");
		expect(before?.gamma).toBeUndefined();

		const contributions = (await host.transport.invokeHook("page:metadata", {
			page: {
				url: "https://example.com/episodes/g1",
				path: "/episodes/g1",
				locale: null,
				kind: "content",
				pageType: "article",
				title: "G1",
				description: null,
				canonical: null,
				image: null,
				content: { collection: "episodes", id: episode.id, slug: "g1" },
			},
		})) as { graph: { isPartOf: Record<string, unknown> } };
		expect(contributions.graph.isPartOf).toMatchObject({ name: "Gamma Story" });
		expect(await host.inspect.kv.get("state:series-index")).toMatchObject({
			gamma: { title: "Gamma Story", path: "/gamma" },
		});
	});

	it("says nothing about unpublished or unrelated pages", async () => {
		const draft = await create("episodes", { title: "Draft", series: "alpha" });
		const page = (collection: string, id: string) => ({
			page: {
				url: "https://example.com/x",
				path: "/x",
				locale: null,
				kind: "content",
				pageType: "article",
				title: null,
				description: null,
				canonical: null,
				image: null,
				content: { collection, id, slug: "x" },
			},
		});
		expect(await host.transport.invokeHook("page:metadata", page("episodes", draft.id))).toBeNull();
		const note = await create("notes", { title: "N", series: "alpha", number: 1 });
		await publish("notes", note.id);
		expect(await host.transport.invokeHook("page:metadata", page("notes", note.id))).toBeNull();
	});
});

describe("nav route", () => {
	async function nav(query: string) {
		const response = await host.actions.routes.request("nav", {
			method: "GET",
			url: `https://example.com/_emdash/api/plugins/mm-series/nav?${query}`,
		});
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	}

	it("links published installments only", async () => {
		const ids: string[] = [];
		for (const title of ["One", "Two", "Three", "Four"]) {
			ids.push((await create("episodes", { title, series: "alpha" }, title.toLowerCase())).id);
		}
		// Publish 1, 2 and 4; 3 stays a draft and must be skipped.
		for (const index of [0, 1, 3]) await publish("episodes", ids[index] as string);

		const { status, body } = await nav("collection=episodes&series=alpha&number=2");
		expect(status).toBe(200);
		expect(body).toMatchObject({
			first: { slug: "one", number: 1, title: "One" },
			previous: { slug: "one", number: 1 },
			next: { slug: "four", number: 4 },
			latest: { slug: "four", number: 4 },
		});
	});

	it("orders numbers numerically past 9", async () => {
		for (const number of [2, 9, 10, 11]) {
			const entry = await create("episodes", { title: `N${number}`, series: "alpha", number });
			await publish("episodes", entry.id);
		}
		const { body } = await nav("collection=episodes&series=alpha&number=9");
		expect(body).toMatchObject({
			first: { number: 2 },
			previous: { number: 2 },
			next: { number: 10 },
			latest: { number: 11 },
		});
	});

	it("rejects bad input and unmanaged collections", async () => {
		expect((await nav("series=alpha")).status).toBe(400);
		expect((await nav("collection=notes&series=alpha")).status).toBe(404);
		expect((await nav("collection=series&series=alpha")).status).toBe(404);
	});
});

describe("health route", () => {
	it("requires an administrator", async () => {
		const response = await host.actions.routes.request("health", { method: "POST" });
		expect(response.status).toBeGreaterThanOrEqual(401);
	});

	it("reports series problems", async () => {
		await create("episodes", { title: "A1", series: "alpha" });
		await create("episodes", { title: "A1 again", series: "alpha", number: 1 });
		await create("episodes", { title: "A4", series: "alpha", number: 4 });
		const admin = await host.fixtures.user({ email: "admin@example.com", role: "admin" });
		const response = await host.actions.routes.request("health", {
			method: "POST",
			// The admin UI sends this header; private routes refuse requests without it (CSRF).
			headers: { "X-EmDash-Request": "1" },
			user: {
				id: admin.id,
				email: admin.email,
				name: admin.name ?? null,
				role: 50,
				createdAt: new Date().toISOString(),
			},
		});
		expect(response.status).toBe(200);
		const { data } = (await response.json()) as { data: Record<string, unknown> };
		expect(data).toMatchObject({
			ok: true,
			collections: ["episodes"],
			problems: [],
			complete: true,
			reports: [
				{
					collection: "episodes",
					series: [
						{
							series: "alpha",
							count: 3,
							duplicates: [1],
							missing: [2, 3],
							counter: 4,
							counterBehind: false,
						},
					],
				},
			],
		});
	});
});
