import type { PluginContext } from "emdash/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_CALLS, SANDBOX_CALLS } from "../src/budget.js";
import { newNotice } from "../src/notices.js";
import plugin from "../src/plugin.js";
import { countingContext, type Doc, resendRecipients } from "./counting.js";

/**
 * The public announcement drain (`drain` cron task) against the counting
 * context, limited to 30 bridge calls as on Cloudflare.
 */

const hooks = plugin.hooks as Record<
	string,
	{ handler: (event: unknown, ctx: PluginContext) => Promise<void> }
>;
const cron = (hooks.cron as { handler: (event: unknown, ctx: PluginContext) => Promise<void> })
	.handler;

async function drain(ctx: PluginContext) {
	await cron({ name: "drain", scheduledAt: new Date().toISOString() }, ctx);
}

function reader(i: number): string {
	return `reader${String(i).padStart(3, "0")}@example.com`;
}

function seed(docs: (name: string) => Map<string, Doc>, readers: number, at: Date) {
	for (let i = 0; i < readers; i++) {
		docs("subscriptions").set(`sub-${String(i).padStart(4, "0")}`, {
			email: reader(i),
			scope: "all",
			status: "active",
			createdAt: at.toISOString(),
			updatedAt: at.toISOString(),
			confirmedAt: at.toISOString(),
			confirmationSentAt: null,
		});
	}
	docs("notices").set(
		"episodes:e1",
		newNotice({
			collection: "episodes",
			entryId: "e1",
			title: "Part One",
			url: "https://example.com/episodes/part-one",
			series: null,
			scopes: ["all", "collection:episodes"],
			now: at,
		}) as unknown as Doc,
	);
}

function counts(addresses: string[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const address of addresses) out.set(address, (out.get(address) ?? 0) + 1);
	return out;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("public notice drain through the site's email", () => {
	it("sends ten emails a run within the limit, every minute, each reader once", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// From minute 14 on, so a run at :15 (when idle runs prune) is included.
		let minute = new Date("2030-01-01T10:14:00.000Z").getTime();
		vi.setSystemTime(minute);
		const site = countingContext(
			{ collections: "episodes" },
			{ siteEmail: true, limit: SANDBOX_CALLS },
		);
		seed(site.docs, 40, new Date());
		const perRun: number[] = [];
		for (let run = 0; run < 6; run++) {
			site.counter.calls = 0;
			const before = site.sent.length;
			await drain(site.ctx);
			expect(site.counter.calls).toBeLessThanOrEqual(RUN_CALLS);
			perRun.push(site.sent.length - before);
			minute += 60_000;
			vi.setSystemTime(minute);
		}
		expect(site.logged.join("\n")).not.toMatch(/failed|Too many/);
		// Each run ends by releasing the notice, so the next minute carries on.
		expect(perRun).toEqual([10, 10, 10, 10, 0, 0]);
		expect(Math.max(...counts(site.sent.map((email) => email.to)).values())).toBe(1);
		expect(site.sent).toHaveLength(40);
		expect(site.docs("notices").get("episodes:e1")).toMatchObject({ status: "sent", sent: 40 });
	});

	it("stays within the limit when the run also creates the link key", async () => {
		const site = countingContext(
			{ collections: "episodes" },
			{ siteEmail: true, limit: SANDBOX_CALLS },
		);
		seed(site.docs, 40, new Date());
		site.forgetLinkKey();
		await drain(site.ctx);
		expect(site.counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(site.logged.join("\n")).not.toMatch(/failed|Too many/);
		expect(site.sent).toHaveLength(9);
	});

	it("doesn't prune in a run that sends", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T10:15:00.000Z"));
		const site = countingContext({ collections: "episodes" }, { siteEmail: true });
		seed(site.docs, 5, new Date());
		site.docs("limits").set("ip:old", { count: 1, expiresAt: 0 });
		await drain(site.ctx);
		expect(site.sent).toHaveLength(5);
		expect(site.docs("limits").size).toBe(1);
		// The next run at a quarter hour with nothing to send prunes.
		vi.setSystemTime(new Date("2030-01-01T10:30:00.000Z"));
		site.counter.calls = 0;
		await drain(site.ctx);
		expect(site.docs("limits").size).toBe(0);
		expect(site.counter.calls).toBeLessThanOrEqual(4);
	});

	it("never emails a reader twice when runs are cut off mid-send", async () => {
		// The case the review found: the call limit hit the save right after a
		// send, and the next run emailed that reader again. Tighter limits than
		// the plan make runs die during a send or the save before it.
		vi.useFakeTimers({ toFake: ["Date"] });
		let now = new Date("2030-01-01T10:15:00.000Z").getTime();
		vi.setSystemTime(now);
		const site = countingContext({ collections: "episodes" }, { siteEmail: true });
		seed(site.docs, 40, new Date());
		for (let run = 0; run < 40; run++) {
			site.counter.calls = 0;
			site.counter.limit = 10 + (run % 5);
			await drain(site.ctx);
			// The next run comes after a cut-off run's lease (two minutes) lapses.
			now += 3 * 60_000;
			vi.setSystemTime(now);
		}
		expect(Math.max(...counts(site.sent.map((email) => email.to)).values())).toBe(1);
		expect(site.sent.length).toBeGreaterThan(30);
	});
});

describe("public notice drain through Resend", () => {
	it("sends six batches of 100 within the limit, then the rest", async () => {
		const site = countingContext(
			{ collections: "episodes", resendApiKey: "re_test_key", fromAddress: "Demo <n@example.com>" },
			{ limit: SANDBOX_CALLS },
		);
		seed(site.docs, 700, new Date());
		site.forgetLinkKey();
		await drain(site.ctx);
		expect(site.counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(site.logged.join("\n")).not.toMatch(/failed|Too many/);
		expect(resendRecipients(site.requests)).toHaveLength(600);
		site.counter.calls = 0;
		await drain(site.ctx);
		expect(site.counter.calls).toBeLessThanOrEqual(RUN_CALLS);
		expect(resendRecipients(site.requests)).toHaveLength(700);
		expect(new Set(resendRecipients(site.requests)).size).toBe(700);
		expect(site.docs("notices").get("episodes:e1")).toMatchObject({ status: "sent", sent: 700 });
	});
});
