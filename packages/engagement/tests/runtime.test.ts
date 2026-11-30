import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
let host: PluginRuntimeTestHost;

beforeEach(async () => {
	host = await createPluginRuntimeTestHost({ site: { name: "Demo", url: "https://example.com" } });
	for (const slug of ["episodes", "pages"]) {
		await host.fixtures.collection({
			slug,
			label: slug,
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
	}
});

afterEach(async () => {
	await host.dispose();
});

async function entry(collection: string, title: string, publish = true) {
	const created = (await host.actions.content.create(collection, { data: { title } })) as {
		data: { item: { id: string } };
	};
	const id = created.data.item.id;
	if (publish) await host.actions.content.publish(collection, id);
	return id;
}

async function post(route: string, body: unknown, userAgent: string | null = BROWSER) {
	const response = await host.actions.routes.request(route, {
		method: "POST",
		body,
		headers: userAgent ? { "user-agent": userAgent } : {},
	});
	return ((await response.json()) as { data: Record<string, unknown> }).data;
}

async function get(route: string, query: Record<string, string>) {
	const response = await host.actions.routes.request(route, {
		method: "GET",
		url: `https://example.com/_emdash/api/plugins/mm-engagement/${route}?${new URLSearchParams(query)}`,
	});
	return {
		cache: response.headers.get("cache-control"),
		body: ((await response.json()) as { data: Record<string, unknown> }).data,
	};
}

describe("views", () => {
	it("counts views of published entries from browsers", async () => {
		const id = await entry("episodes", "One");
		expect(await post("view", { collection: "episodes", id })).toEqual({
			ok: true,
			counted: true,
			views: 1,
		});
		expect(await post("view", { collection: "episodes", id })).toMatchObject({ views: 2 });
	});

	it("ignores bots, drafts and bad input", async () => {
		const id = await entry("episodes", "One");
		expect(await post("view", { collection: "episodes", id }, "Googlebot/2.1")).toEqual({
			ok: true,
			counted: false,
		});
		expect(await post("view", { collection: "episodes", id }, null)).toEqual({
			ok: true,
			counted: false,
		});
		const draft = await entry("episodes", "Draft", false);
		expect(await post("view", { collection: "episodes", id: draft })).toEqual({
			ok: false,
			error: "not-found",
		});
		expect(await post("view", { collection: "Bad Name", id })).toEqual({
			ok: false,
			error: "invalid-input",
		});
		expect((await get("counts", { collection: "episodes", ids: id })).body).toEqual({
			counts: { [id]: { likes: 0, views: 0 } },
		});
	});

	it("only counts configured collections when set", async () => {
		await host.fixtures.plugin.setting("collections", "episodes");
		const page = await entry("pages", "About");
		expect(await post("view", { collection: "pages", id: page })).toEqual({
			ok: false,
			error: "not-counted",
		});
	});
});

describe("likes", () => {
	it("takes one like per visitor and entry per day", async () => {
		const id = await entry("episodes", "One");
		expect(await post("like", { collection: "episodes", id })).toEqual({
			ok: true,
			liked: true,
			likes: 1,
		});
		expect(await post("like", { collection: "episodes", id })).toEqual({
			ok: true,
			liked: false,
			likes: 1,
		});
		// A different browser is a different visitor.
		expect(await post("like", { collection: "episodes", id }, `${BROWSER} Edg/131`)).toMatchObject({
			liked: true,
			likes: 2,
		});
	});
});

describe("counts and top lists", () => {
	it("returns counts and ranks entries, all time and this week", async () => {
		const one = await entry("episodes", "One");
		const two = await entry("episodes", "Two");
		const three = await entry("episodes", "Three");
		for (let i = 0; i < 3; i++) await post("view", { collection: "episodes", id: two });
		await post("view", { collection: "episodes", id: one });
		await post("like", { collection: "episodes", id: three });

		const counts = await get("counts", { collection: "episodes", ids: `${one},${two},missing` });
		expect(counts.cache).toBe("public, max-age=30");
		expect(counts.body.counts).toEqual({
			[one]: { likes: 0, views: 1 },
			[two]: { likes: 0, views: 3 },
			missing: { likes: 0, views: 0 },
		});

		const top = await get("top", { collection: "episodes", by: "views", period: "all" });
		expect(top.cache).toBe("public, max-age=300");
		expect((top.body.entries as Array<{ id: string }>).map((e) => e.id)).toEqual([two, one]);
		const week = await get("top", { collection: "episodes", by: "likes", period: "week" });
		expect(week.body.entries).toEqual([{ id: three, likes: 1, views: 0 }]);
	});

	it("exports totals to administrators only", async () => {
		const one = await entry("episodes", "One");
		await post("view", { collection: "episodes", id: one });
		const denied = await host.actions.routes.request("export", { method: "POST" });
		expect(denied.status).toBeGreaterThanOrEqual(401);
		const admin = await host.fixtures.user({ email: "admin@example.com", role: "admin" });
		const response = await host.actions.routes.request("export", {
			method: "POST",
			headers: { "X-EmDash-Request": "1" },
			user: {
				id: admin.id,
				email: admin.email,
				name: null,
				role: 50,
				createdAt: new Date(0).toISOString(),
			},
		});
		const { data } = (await response.json()) as { data: { items: unknown[] } };
		expect(data.items).toEqual([{ collection: "episodes", id: one, likes: 0, views: 1 }]);
	});

	it("schedules its cleanup task", async () => {
		expect(JSON.stringify(await host.inspect.scheduledTasks())).toContain("cleanup");
	});
});
