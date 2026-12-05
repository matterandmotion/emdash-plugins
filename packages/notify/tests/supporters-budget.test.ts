import type { PluginContext } from "emdash/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_CALLS, SANDBOX_CALLS } from "../src/budget.js";
import plugin from "../src/plugin.js";
import { SUPPORTERS_SCOPE } from "../src/scopes.js";
import { KEEP_MS } from "../src/supporters.js";
import { subscriptionId } from "../src/tokens.js";
import { countingContext, type Doc, resendRecipients } from "./counting.js";

/**
 * The supporter-email route and cron task against an in-memory context that
 * counts every storage, KV, settings, cron, HTTP, email and log call, and (with
 * `limit`) throws past it as Cloudflare does past 30.
 */

const RESEND = {
	resendApiKey: "re_test_key",
	fromAddress: "Demo <news@example.com>",
};

type Handler = (routeCtx: unknown, ctx: PluginContext) => Promise<unknown>;
const routes = plugin.routes as Record<string, { handler: Handler }>;
const hooks = plugin.hooks as Record<
	string,
	{ handler: (event: unknown, ctx: PluginContext) => Promise<void> }
>;
const queueRoute = (routes["supporters/queue"] as { handler: Handler }).handler;
const cron = (hooks.cron as { handler: (event: unknown, ctx: PluginContext) => Promise<void> })
	.handler;

function queueBody(key: string, from: number, count: number) {
	return {
		input: {
			message: { key, title: "Part One", url: "/early/part-one" },
			recipients: Array.from({ length: count }, (_, i) => ({
				email: `reader${from + i}@example.com`,
				userId: `user-${from + i}`,
			})),
		},
		request: { url: "https://example.com/", method: "POST", headers: {} },
	};
}

async function runSupportersTask(ctx: PluginContext) {
	await cron({ name: "supporters", scheduledAt: new Date().toISOString() }, ctx);
}

/** Opts an address out after it was queued, so the page has a skip to save. */
async function optOut(docs: (name: string) => Map<string, Doc>, email: string) {
	const id = await subscriptionId(email, SUPPORTERS_SCOPE);
	const record = docs("subscriptions").get(id) as Doc;
	docs("subscriptions").set(id, { ...record, status: "unsubscribed" });
}

afterEach(() => {
	vi.useRealTimers();
});

describe("supporter email call budget", () => {
	it("queues 50 supporters (with their user IDs) in a handful of calls", async () => {
		// Worst case: the call creates the link key and schedules the task.
		const { ctx, counter, docs } = countingContext(RESEND, { noLinkKey: true });
		const result = (await queueRoute(queueBody("early:episodes:e1", 0, 50), ctx)) as {
			queued: number;
		};
		expect(result.queued).toBe(50);
		expect(counter.calls).toBeLessThanOrEqual(14);
		// 50 deliveries and 50 user aliases.
		expect(docs("deliveries").size).toBe(100);
	});

	it("sends two Resend batches of 100 in one run, within the limit in the worst case", async () => {
		const { ctx, counter, docs, requests, logged, forgetLinkKey } = countingContext(RESEND, {
			limit: SANDBOX_CALLS,
		});
		for (let page = 0; page < 5; page++) {
			counter.calls = 0;
			await queueRoute(queueBody("early:episodes:e1", page * 50, 50), ctx);
		}
		// Worst case: the run creates the link key, and both pages have a skip.
		await optOut(docs, "reader0@example.com");
		await optOut(docs, "reader150@example.com");
		forgetLinkKey();
		counter.calls = 0;
		await runSupportersTask(ctx);
		expect(logged.join("\n")).not.toMatch(/failed|Too many/);
		expect(counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(resendRecipients(requests)).toHaveLength(198);

		counter.calls = 0;
		await runSupportersTask(ctx);
		expect(counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(resendRecipients(requests)).toHaveLength(248);
		expect(new Set(resendRecipients(requests)).size).toBe(248);
	});

	it("sends up to ten emails a run through the site's email, within the limit in the worst case", async () => {
		const { ctx, counter, docs, sent, logged, forgetLinkKey } = countingContext(
			{},
			{ siteEmail: true, limit: SANDBOX_CALLS },
		);
		await queueRoute(queueBody("early:episodes:e1", 0, 25), ctx);
		await optOut(docs, "reader0@example.com");
		forgetLinkKey();
		const perRun: number[] = [];
		for (let run = 0; run < 4; run++) {
			counter.calls = 0;
			await runSupportersTask(ctx);
			expect(counter.calls).toBeLessThanOrEqual(RUN_CALLS);
			perRun.push(sent.length);
		}
		expect(logged.join("\n")).not.toMatch(/failed|Too many/);
		// Ten a run at most; the first also creates the link key, and a page with a skip saves it.
		const perRunSent = perRun.map((total, run) => total - (perRun[run - 1] ?? 0));
		expect(perRunSent[0]).toBeGreaterThanOrEqual(8);
		expect(Math.max(...perRunSent)).toBeLessThanOrEqual(10);
		expect(sent).toHaveLength(24);
		expect(new Set(sent.map((email) => email.to)).size).toBe(24);
	});

	it("never emails anyone twice through the site's email when runs are cut off", async () => {
		// Tighter limits than the plan, so runs die during a send or the save before it.
		const { ctx, counter, sent } = countingContext({}, { siteEmail: true });
		await queueRoute(queueBody("early:episodes:e1", 0, 30), ctx);
		for (let run = 0; run < 30; run++) {
			counter.calls = 0;
			counter.limit = 9 + (run % 4);
			await runSupportersTask(ctx);
		}
		const counts = new Map<string, number>();
		for (const email of sent) counts.set(email.to, (counts.get(email.to) ?? 0) + 1);
		expect(Math.max(...counts.values())).toBe(1);
		// A cut during a send loses that one email at most; most still go out.
		expect(sent.length).toBeGreaterThan(20);
	});

	it("costs two calls a minute when there's nothing to send or delete, three once an hour", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { ctx, counter } = countingContext(RESEND);
		vi.setSystemTime(new Date("2030-01-01T10:06:00.000Z"));
		await runSupportersTask(ctx);
		expect(counter.calls).toBe(2);
		// Minute 7 of each hour also looks for old messages.
		counter.calls = 0;
		vi.setSystemTime(new Date("2030-01-01T10:07:00.000Z"));
		await runSupportersTask(ctx);
		expect(counter.calls).toBe(3);
	});

	it("deletes old deliveries on every idle run, up to 400 a run", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const now = new Date("2030-06-01T10:05:00.000Z");
		vi.setSystemTime(now);
		const { ctx, counter, docs } = countingContext(RESEND, { limit: SANDBOX_CALLS });
		const delivery = (at: string) => ({
			message: "m",
			email: null,
			status: "sent",
			queuedAt: at,
			finishedAt: at,
			attempts: 0,
			lastError: null,
		});
		const old = new Date(now.getTime() - KEEP_MS - 60_000).toISOString();
		for (let i = 0; i < 1000; i++) docs("deliveries").set(`old-${i}`, delivery(old));
		docs("deliveries").set("recent", delivery(new Date(now.getTime() - 60_000).toISOString()));
		docs("messages").set("old-message", { key: "k", createdAt: old });

		await runSupportersTask(ctx);
		expect(counter.calls).toBeLessThanOrEqual(10);
		expect(docs("deliveries").size).toBe(601);
		// Not only at minute 7: the next minute deletes 400 more.
		vi.setSystemTime(new Date(now.getTime() + 60_000));
		await runSupportersTask(ctx);
		expect(docs("deliveries").size).toBe(201);
		expect(docs("messages").size).toBe(1);
		vi.setSystemTime(new Date("2030-06-01T11:07:00.000Z"));
		await runSupportersTask(ctx);
		expect([...docs("deliveries").keys()]).toEqual(["recent"]);
		expect(docs("messages").size).toBe(0);
	});
});
