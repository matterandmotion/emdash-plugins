import { describe, expect, it } from "vitest";
import { isReaderRole, normalizePath, protectedArea, readerGuard } from "../src/guard.js";

describe("protected paths", () => {
	it.each([
		["/_emdash/api/media", "media"],
		["/_emdash/api/media/", "media"],
		["/_emdash/api/media/01ABC", "media"],
		["/_emdash/api/media/01ABC/usage", "media"],
		["/_emdash/api/media/providers/x/y", "media"],
		["/_emdash/api/mcp", "mcp"],
		["/_emdash/api/mcp/anything", "mcp"],
		["/_emdash/admin", "admin"],
		["/_emdash/admin/", "admin"],
		["/_emdash/admin/content/posts", "admin"],
		["/blog/_emdash/admin", "admin"],
		["/_EmDash/API/Media", "media"],
		["/_emdash//api/media", "media"],
		["/_emdash/api/%6Dedia", "media"],
		["/_emdash/api/%256Dedia", "media"],
	])("%s → %s", (path, area) => {
		expect(protectedArea(path)).toBe(area);
	});

	it.each([
		"/_emdash/api/media/file/01ABC.png",
		"/_emdash/api/mediafile",
		"/_emdash/api/content/posts",
		"/_emdash/api/auth/me",
		"/_emdash/api/search",
		"/_emdash/api/comments/posts/1",
		"/_emdash/api/plugins/mm-payments/access/me",
		"/_emdash/administrator",
		"/admin",
		"/media",
		"/",
	])("%s is open", (path) => {
		expect(protectedArea(path)).toBeNull();
	});

	it("can block extra paths", () => {
		expect(protectedArea("/_emdash/api/comments/export", ["/_emdash/api/comments/export"])).toBe(
			"extra",
		);
		expect(protectedArea("/_emdash/api/comments", ["/_emdash/api/comments/export"])).toBeNull();
	});

	it("normalises case, encoding and slashes", () => {
		expect(normalizePath("/_EmDash//API\\media")).toBe("/_emdash/api/media");
		expect(normalizePath("/%E0%A4%A")).toBe("/%e0%a4%a");
	});
});

describe("roles", () => {
	it("count anything below Contributor as a reader", () => {
		expect(isReaderRole(10)).toBe(true);
		expect(isReaderRole(0)).toBe(true);
		expect(isReaderRole(undefined)).toBe(true);
		expect(isReaderRole("50")).toBe(true);
		expect(isReaderRole(20)).toBe(false);
		expect(isReaderRole(50)).toBe(false);
		expect(isReaderRole(30, 40)).toBe(true);
	});
});

describe("readerGuard()", () => {
	const run = async (path: string, user: unknown, options = {}) => {
		const guard = readerGuard(options);
		let reached = false;
		const context = { url: new URL(`http://site.test${path}`), locals: { user } };
		const response = await guard(context as never, async () => {
			reached = true;
			return new Response("next");
		});
		return { reached, response: response as Response };
	};
	const subscriber = { id: "u1", role: 10 };
	const contributor = { id: "u2", role: 20 };

	it("blocks readers from the media API, MCP and the admin", async () => {
		for (const path of ["/_emdash/api/media", "/_emdash/api/mcp"]) {
			const { reached, response } = await run(path, subscriber);
			expect(reached).toBe(false);
			expect(response.status).toBe(403);
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			expect(response.headers.get("x-reader-guard")).toBe("blocked");
			expect(await response.json()).toMatchObject({ error: { code: "READER_FORBIDDEN" } });
		}
		const admin = await run("/_emdash/admin/content/posts", subscriber);
		expect(admin.response.status).toBe(403);
		expect(admin.response.headers.get("content-type")).toContain("text/plain");
	});

	it("blocks callers with no usable role", async () => {
		expect((await run("/_emdash/admin", { id: "u3" })).response.status).toBe(403);
	});

	it("lets staff, anonymous visitors and open paths through", async () => {
		expect((await run("/_emdash/api/media", contributor)).reached).toBe(true);
		expect((await run("/_emdash/admin", { role: 50 })).reached).toBe(true);
		// Anonymous callers get EmDash's own 401/redirect.
		expect((await run("/_emdash/api/media", null)).reached).toBe(true);
		expect((await run("/_emdash/api/media/file/x.png", subscriber)).reached).toBe(true);
		expect((await run("/_emdash/api/content/posts", subscriber)).reached).toBe(true);
		expect((await run("/account", subscriber)).reached).toBe(true);
	});

	it("takes a different minimum role and extra paths", async () => {
		expect((await run("/_emdash/admin", contributor, { minRole: 30 })).response.status).toBe(403);
		expect(
			(await run("/members/export", subscriber, { extraPaths: ["/members/export"] })).response
				.status,
		).toBe(403);
	});
});
