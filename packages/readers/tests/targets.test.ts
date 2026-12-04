import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	callTarget,
	collectExports,
	MAX_PURGE_ATTEMPTS,
	type PluginCaller,
	purgeTarget,
	readPurgeAnswer,
	runPurges,
} from "../src/targets.js";
import { type FakeSite, fakeSite } from "./fake-site.js";

const account = { userId: "user-1", email: "reader@example.test" };
let site: FakeSite;

beforeEach(async () => {
	site = await fakeSite();
});
afterEach(async () => {
	await site.dispose();
});

describe("purging targets", () => {
	it("calls each target's account/purge in order with { userId, email }", async () => {
		site.plugins.a = { "account/purge": () => ({ ok: true, deleted: { bookmarks: 2 } }) };
		site.plugins.b = {
			"account/purge": () => ({ ok: true, cancelled: 1, deleted: { grants: 1, customers: 1 } }),
		};
		const run = await runPurges(site.runtime, ["a", "b"], account);
		expect(run.ok).toBe(true);
		expect(run.failed).toBeNull();
		expect(site.calls).toEqual([
			{ pluginId: "a", route: "account/purge", input: account },
			{ pluginId: "b", route: "account/purge", input: account },
		]);
		expect(run.steps).toEqual([
			{ pluginId: "a", ok: true, deleted: { bookmarks: 2 }, extra: {}, attempts: 1 },
			{
				pluginId: "b",
				ok: true,
				deleted: { grants: 1, customers: 1 },
				extra: { cancelled: 1 },
				attempts: 1,
			},
		]);
	});

	it("stops at the first { ok: false } and skips the rest", async () => {
		site.plugins.a = { "account/purge": () => ({ ok: true, deleted: {} }) };
		site.plugins.pay = {
			"account/purge": () => ({ ok: false, error: "stripe-error", cancelled: 0 }),
		};
		site.plugins.c = { "account/purge": () => ({ ok: true, deleted: {} }) };
		const run = await runPurges(site.runtime, ["a", "pay", "c"], account);
		expect(run.ok).toBe(false);
		expect(run.failed).toEqual({ pluginId: "pay", ok: false, error: "stripe-error", attempts: 1 });
		expect(run.skipped).toEqual(["c"]);
		expect(site.calls.map((c) => c.pluginId)).toEqual(["a", "pay"]);
	});

	it("calls a target again while it answers incomplete, adding up what it deleted", async () => {
		let calls = 0;
		site.plugins.big = {
			"account/purge": () => {
				calls++;
				return calls < 3
					? { ok: false, error: "incomplete", deleted: { bookmarks: 100 } }
					: { ok: true, deleted: { bookmarks: 40 } };
			},
		};
		const step = await purgeTarget(site.runtime, "big", account);
		expect(step).toEqual({
			pluginId: "big",
			ok: true,
			deleted: { bookmarks: 240 },
			extra: {},
			attempts: 3,
		});
	});

	it("gives up on a target that never finishes, after a bounded number of calls", async () => {
		site.plugins.stuck = { "account/purge": () => ({ ok: false, error: "incomplete" }) };
		const step = await purgeTarget(site.runtime, "stuck", account, 4);
		expect(step).toEqual({ pluginId: "stuck", ok: false, error: "incomplete", attempts: 4 });
		expect(site.calls).toHaveLength(4);
		expect(MAX_PURGE_ATTEMPTS).toBeGreaterThan(4);
	});

	it("accepts the old notify answer { deleted: n } (no ok) as success", async () => {
		site.plugins.notify = { "account/purge": () => ({ deleted: 3 }) };
		const step = await purgeTarget(site.runtime, "notify", account);
		expect(step).toMatchObject({ ok: true, deleted: { items: 3 } });
	});

	it("treats a thrown error, a missing route, a missing plugin or an odd answer as a failure", async () => {
		site.plugins.throws = {
			"account/purge": () => {
				throw new Error("boom");
			},
		};
		site.plugins.noRoute = { "account/export": () => ({ ok: true, data: {} }) };
		site.plugins.odd = { "account/purge": () => "done" };
		expect(await purgeTarget(site.runtime, "throws", account)).toMatchObject({
			ok: false,
			error: "INTERNAL_ERROR",
		});
		expect(await purgeTarget(site.runtime, "noRoute", account)).toMatchObject({
			ok: false,
			error: "missing-route",
		});
		expect(await purgeTarget(site.runtime, "absent", account)).toMatchObject({
			ok: false,
			error: "missing-route",
		});
		expect(await purgeTarget(site.runtime, "odd", account)).toMatchObject({
			ok: false,
			error: "unexpected-answer",
		});
	});

	it("never throws, even when the runtime does", async () => {
		const broken: PluginCaller = {
			handlePluginApiRoute: async () => {
				throw new Error("runtime down");
			},
		};
		expect(await callTarget(broken, "a", "account/purge", {})).toEqual({
			kind: "error",
			code: "EXCEPTION",
		});
		// A sandboxed plugin without the route throws "Route not found".
		const sandboxed: PluginCaller = {
			handlePluginApiRoute: async () => ({
				success: false,
				error: { code: "ROUTE_ERROR", message: "Route not found: account/export" },
			}),
		};
		expect(await callTarget(sandboxed, "a", "account/export", {})).toEqual({
			kind: "missing",
			code: "ROUTE_ERROR",
		});
		// Storage indexes still being created (EmDash 1.7 on Cloudflare): an error, not missing.
		const busy: PluginCaller = {
			handlePluginApiRoute: async () => ({
				success: false,
				status: 503,
				error: { code: "STORAGE_INDEXES_NOT_READY" },
			}),
		};
		expect(await callTarget(busy, "a", "account/purge", {})).toEqual({
			kind: "error",
			code: "STORAGE_INDEXES_NOT_READY",
			status: 503,
		});
	});

	it("reads answers strictly", () => {
		expect(readPurgeAnswer({ ok: true })).toEqual({ ok: true, deleted: {}, extra: {} });
		expect(readPurgeAnswer({ ok: false })).toEqual({ ok: false, error: "failed" });
		expect(readPurgeAnswer({ ok: "yes" })).toEqual({ ok: false, error: "unexpected-answer" });
		expect(readPurgeAnswer({ deleted: { a: 1 } })).toEqual({
			ok: false,
			error: "unexpected-answer",
		});
		expect(readPurgeAnswer(null)).toEqual({ ok: false, error: "unexpected-answer" });
	});
});

describe("collecting exports", () => {
	it("lists every target, whatever it answers, and never stops early", async () => {
		site.plugins.a = { "account/export": () => ({ ok: true, data: { bookmarks: [1, 2] } }) };
		site.plugins.b = { "account/export": () => ({ ok: false, error: "no-user" }) };
		site.plugins.c = { "account/purge": () => ({ ok: true, deleted: {} }) };
		site.plugins.d = {
			"account/export": () => {
				throw new Error("boom");
			},
		};
		site.plugins.e = { "account/export": () => ({ deleted: 1 }) };
		const sections = await collectExports(
			site.runtime,
			["a", "b", "c", "d", "missing", "e"],
			account,
		);
		expect(sections).toEqual({
			a: { status: "ok", data: { bookmarks: [1, 2] } },
			b: { status: "error", error: "no-user" },
			c: { status: "unavailable", reason: "no-export-route" },
			d: { status: "error", error: "INTERNAL_ERROR" },
			missing: { status: "unavailable", reason: "no-export-route" },
			e: { status: "error", error: "unexpected-answer" },
		});
		expect(Object.keys(sections)).toEqual(["a", "b", "c", "d", "missing", "e"]);
		expect(site.calls.every((c) => c.route === "account/export")).toBe(true);
	});
});
