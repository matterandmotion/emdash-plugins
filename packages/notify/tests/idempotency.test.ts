import type { PluginContext } from "emdash/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newNotice } from "../src/notices.js";
import plugin from "../src/plugin.js";
import { SUPPORTERS_SCOPE } from "../src/scopes.js";
import { subscriptionId } from "../src/tokens.js";
import { countingContext, type Doc } from "./counting.js";

/**
 * Retries of Resend batches against a fake that keeps idempotency keys for
 * 24 hours as Resend documents (resend.com/docs/dashboard/emails/idempotency-keys):
 * the same key and body answers as before without sending; the same key with
 * another body answers 409 `invalid_idempotent_request`.
 */

type Handler = (routeCtx: unknown, ctx: PluginContext) => Promise<unknown>;
const routes = plugin.routes as Record<string, { handler: Handler }>;
const hooks = plugin.hooks as Record<
	string,
	{ handler: (event: unknown, ctx: PluginContext) => Promise<void> }
>;
const cron = (hooks.cron as { handler: (event: unknown, ctx: PluginContext) => Promise<void> })
	.handler;
const route = (name: string) => (routes[name] as { handler: Handler }).handler;

function routeCtx(input: unknown) {
	return { input, request: { url: "https://example.com/", method: "POST", headers: {} } };
}

async function runTask(ctx: PluginContext, name: string) {
	await cron({ name, scheduledAt: new Date().toISOString() }, ctx);
}

/** A fake Resend; `lose()` makes the next request go through but lose its response. */
function fakeResend() {
	const keys = new Map<string, string>();
	const delivered: string[] = [];
	let loseNext = false;
	const fetch = (_url: string, init?: RequestInit) => {
		const key = ((init?.headers ?? {}) as Record<string, string>)["Idempotency-Key"] as string;
		const body = String(init?.body);
		const seen = keys.get(key);
		if (seen !== undefined && seen !== body) {
			return new Response(
				JSON.stringify({ name: "invalid_idempotent_request", message: "Same key, other body" }),
				{ status: 409 },
			);
		}
		if (seen === undefined) {
			keys.set(key, body);
			const emails = JSON.parse(body) as Array<{ to: string[] }> | { to: string[] };
			for (const email of Array.isArray(emails) ? emails : [emails]) delivered.push(...email.to);
		}
		if (loseNext) {
			loseNext = false;
			throw new TypeError("network connection lost");
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};
	return {
		fetch,
		delivered,
		lose: () => {
			loseNext = true;
		},
	};
}

const SETTINGS = {
	collections: "episodes",
	resendApiKey: "re_test_key",
	fromAddress: "Demo <news@example.com>",
};

function counts(addresses: string[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const address of addresses) out.set(address, (out.get(address) ?? 0) + 1);
	return out;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("supporter emails: a Resend batch whose response was lost", () => {
	async function queue(ctx: PluginContext, key: string, recipients: string[]) {
		await route("supporters/queue")(
			routeCtx({ message: { key, title: key, url: "/early/x" }, recipients }),
			ctx,
		);
	}

	function statuses(docs: (name: string) => Map<string, Doc>) {
		return [...docs("deliveries").values()].map((delivery) => delivery.status);
	}

	it("sends deliveries queued before the retry in their own batch", async () => {
		// The review's case: a retry that took 40 newer deliveries into the
		// batch marked them sent without sending them.
		const resend = fakeResend();
		const site = countingContext(SETTINGS, { fetch: resend.fetch });
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T10:00:00.000Z"));
		await queue(site.ctx, "early:episodes:e1", [
			"a1@example.com",
			"a2@example.com",
			"a3@example.com",
		]);
		resend.lose();
		await runTask(site.ctx, "supporters");
		expect(resend.delivered).toHaveLength(3);
		expect(statuses(site.docs).filter((status) => status === "queued")).toHaveLength(3);

		vi.setSystemTime(new Date("2030-01-01T10:00:30.000Z"));
		const others = Array.from({ length: 40 }, (_, i) => `b${i}@example.com`);
		await queue(site.ctx, "early:episodes:e2", others);
		vi.setSystemTime(new Date("2030-01-01T10:01:00.000Z"));
		await runTask(site.ctx, "supporters");

		expect(statuses(site.docs).filter((status) => status === "sent")).toHaveLength(43);
		expect(resend.delivered).toHaveLength(43);
		expect(Math.max(...counts(resend.delivered).values())).toBe(1);
		// The retry went under the first attempt's key, with the same three.
		const batchRequests = site.requests.filter((request) => request.url.endsWith("/emails/batch"));
		expect(batchRequests[1]?.key).toBe(batchRequests[0]?.key);
		expect(batchRequests[2]?.key).not.toBe(batchRequests[0]?.key);
	});

	it("counts a retry that lost a reader who opted out meanwhile as sent, and sends nothing twice", async () => {
		const resend = fakeResend();
		const site = countingContext(SETTINGS, { fetch: resend.fetch });
		await queue(site.ctx, "early:episodes:e1", [
			"a1@example.com",
			"a2@example.com",
			"a3@example.com",
		]);
		resend.lose();
		await runTask(site.ctx, "supporters");
		const id = await subscriptionId("a2@example.com", SUPPORTERS_SCOPE);
		site.docs("subscriptions").set(id, {
			...(site.docs("subscriptions").get(id) as Doc),
			status: "unsubscribed",
		});
		await runTask(site.ctx, "supporters");
		// Resend answered 409: the first attempt (all three) went out.
		expect(resend.delivered.sort()).toEqual(["a1@example.com", "a2@example.com", "a3@example.com"]);
		expect(statuses(site.docs).sort()).toEqual(["sent", "sent", "skipped"]);
	});

	it("sends a batch again under its key when a run was cut off after the request", async () => {
		const resend = fakeResend();
		const site = countingContext(SETTINGS, { fetch: resend.fetch });
		await queue(site.ctx, "early:episodes:e1", ["a1@example.com", "a2@example.com"]);
		// The call limit hits the save of the results, right after the request.
		site.counter.calls = 0;
		site.counter.limit = 8;
		await runTask(site.ctx, "supporters");
		expect(resend.delivered).toHaveLength(2);
		expect(statuses(site.docs).filter((status) => status === "queued")).toHaveLength(2);
		site.counter.limit = Number.POSITIVE_INFINITY;
		await queue(site.ctx, "early:episodes:e2", ["c1@example.com"]);
		await runTask(site.ctx, "supporters");
		expect(resend.delivered.sort()).toEqual(["a1@example.com", "a2@example.com", "c1@example.com"]);
		expect(statuses(site.docs).filter((status) => status === "sent")).toHaveLength(3);
	});
});

describe("public notices: a Resend batch whose response was lost", () => {
	function subscription(email: string, at: Date): Doc {
		return {
			email,
			scope: "all",
			status: "active",
			createdAt: at.toISOString(),
			updatedAt: at.toISOString(),
			confirmedAt: at.toISOString(),
			confirmationSentAt: null,
		};
	}

	function seed(docs: (name: string) => Map<string, Doc>, readers: string[]) {
		const now = new Date();
		for (const email of readers)
			docs("subscriptions").set(`sub-${email}`, subscription(email, now));
		docs("notices").set(
			"episodes:e1",
			newNotice({
				collection: "episodes",
				entryId: "e1",
				title: "Part One",
				url: "https://example.com/episodes/part-one",
				series: null,
				scopes: ["all"],
				now,
			}) as unknown as Doc,
		);
	}

	const READERS = Array.from(
		{ length: 150 },
		(_, i) => `r${String(i).padStart(3, "0")}@example.com`,
	);

	async function retryAfterLoss(change: (docs: (name: string) => Map<string, Doc>) => void) {
		vi.useFakeTimers({ toFake: ["Date"] });
		let now = new Date("2030-01-01T10:00:00.000Z").getTime();
		vi.setSystemTime(now);
		const resend = fakeResend();
		const site = countingContext(SETTINGS, { fetch: resend.fetch });
		seed(site.docs, READERS);
		resend.lose();
		await runTask(site.ctx, "drain");
		expect(resend.delivered).toHaveLength(100);
		change(site.docs);
		for (let run = 0; run < 3; run++) {
			now += 60_000;
			vi.setSystemTime(now);
			await runTask(site.ctx, "drain");
		}
		return { resend, site };
	}

	it("retries exactly the first batch when a reader subscribes before its end", async () => {
		// Inserted inside the first batch: the page shifts by one, and the
		// first batch's last reader would have been emailed again.
		const { resend, site } = await retryAfterLoss((docs) => {
			docs("subscriptions").set("sub-new", subscription("r050a@example.com", new Date()));
		});
		const sent = counts(resend.delivered);
		expect(Math.max(...sent.values())).toBe(1);
		for (const email of READERS) expect(sent.get(email)).toBe(1);
		expect(site.docs("notices").get("episodes:e1")).toMatchObject({ status: "sent" });
	});

	it("retries exactly the first batch when a reader in it unsubscribes", async () => {
		// One reader fewer: the page would have taken the next page's first
		// reader into the batch and marked them sent without sending.
		const { resend, site } = await retryAfterLoss((docs) => {
			(docs("subscriptions").get("sub-r010@example.com") as Doc).status = "unsubscribed";
		});
		const sent = counts(resend.delivered);
		expect(Math.max(...sent.values())).toBe(1);
		for (const email of READERS) expect(sent.get(email)).toBe(1);
		expect(site.docs("notices").get("episodes:e1")).toMatchObject({ status: "sent", sent: 149 });
	});
});
