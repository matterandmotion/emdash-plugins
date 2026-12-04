import { describe, expect, it } from "vitest";
import {
	fillPath,
	type OpenedEntry,
	type PluginCaller,
	runSupporterEmails,
	type SupporterEmailOptions,
} from "../astro/supporters.js";
import { type TaskKv, taskRoute } from "../src/supporters.js";

/**
 * The site-side task that joins releases, payments and notify, against fake
 * route handlers: `gated/opened` and `supporters/list` serve in-memory pages,
 * `supporters/queue` records every call (with no dedupe of its own, so a
 * repeated page would show), and `supporters/task` is notify's real lease
 * logic over an in-memory KV.
 */

const MINUTE = 60_000;
const T0 = Date.parse("2030-01-01T00:00:00.000Z");

interface Supporter {
	email: string | null;
	userId: string | null;
	tiers: string[];
}

function fakeSite() {
	let clock = T0;
	const windows: OpenedEntry[] = [];
	const supporters: Supporter[] = [];
	const tiers = ["member", "supporter", "patron"];
	const queued: Array<{
		key: string;
		email: string;
		userId?: string;
		message: Record<string, unknown>;
	}> = [];
	const calls: string[] = [];
	const flags = {
		disabled: false,
		notConfigured: false,
		releasesMissing: false,
		supportersPage: 2,
	};

	const kvStore = new Map<string, { value: unknown; revision: string }>();
	let revision = 0;
	const kv: TaskKv = {
		async getVersioned<T>(key: string) {
			return (kvStore.get(key) as { value: T; revision: string } | undefined) ?? null;
		},
		async compareAndSet(key, expected, value) {
			if ((kvStore.get(key)?.revision ?? null) !== expected) return { applied: false };
			kvStore.set(key, { value, revision: String(++revision) });
			return { applied: true };
		},
	};

	const routes: Record<string, (body: Record<string, unknown>) => Promise<unknown> | unknown> = {
		"mm-releases/gated/opened": (body) => {
			if (flags.releasesMissing) throw Object.assign(new Error("missing"), { code: "NOT_FOUND" });
			const since = String(body.since);
			const until =
				typeof body.until === "string" ? body.until : new Date(clock - MINUTE).toISOString();
			const limit = Number(body.limit ?? 10);
			const all = windows
				.filter((w) => w.openAt > since && w.openAt <= until)
				.sort((a, b) => a.openAt.localeCompare(b.openAt));
			const start = typeof body.cursor === "string" ? Number(body.cursor) : 0;
			const items = all.slice(start, start + limit);
			const more = start + limit < all.length;
			return { ok: true, items, cursor: more ? String(start + limit) : null, since, until };
		},
		"mm-payments/supporters/list": (body) => {
			if (flags.disabled) return { ok: false, error: "disabled" };
			const tier = typeof body.tier === "string" ? body.tier : null;
			if (tier && !tiers.includes(tier)) return { ok: false, error: "unknown-tier" };
			const rank = tier ? tiers.indexOf(tier) : 0;
			const holding = supporters.filter((s) => s.tiers.some((t) => tiers.indexOf(t) >= rank));
			const start = typeof body.cursor === "string" ? Number(body.cursor) : 0;
			const page = holding.slice(start, start + flags.supportersPage);
			const more = start + flags.supportersPage < holding.length;
			return {
				ok: true,
				supporters: page,
				cursor: more ? String(start + flags.supportersPage) : null,
			};
		},
		"mm-notify/supporters/queue": (body) => {
			if (flags.notConfigured) return { ok: false, error: "not-configured" };
			const message = body.message as Record<string, unknown>;
			const recipients = body.recipients as Array<{ email: string; userId?: string }>;
			for (const recipient of recipients)
				queued.push({ key: String(message.key), ...recipient, message });
			return {
				ok: true,
				queued: recipients.length,
				skipped: { duplicate: 0, optedOut: 0, invalid: 0 },
			};
		},
		"mm-notify/supporters/task": (body) => taskRoute(kv, body, clock),
	};

	const caller: PluginCaller = {
		async handlePluginApiRoute(pluginId, _method, path, request) {
			const name = `${pluginId}${path}`;
			calls.push(name);
			clock += 1000;
			const handler = routes[name];
			if (!handler) return { success: false, error: { code: "NOT_FOUND" } };
			try {
				const data = await handler((await request.json()) as Record<string, unknown>);
				return { success: true, data };
			} catch (error) {
				return { success: false, error: { code: (error as { code?: string }).code ?? "ERROR" } };
			}
		},
	};

	return {
		caller,
		windows,
		supporters,
		queued,
		calls,
		flags,
		kv,
		now: () => clock,
		advance: (ms: number) => {
			clock += ms;
		},
		open(n: number, fields: Partial<OpenedEntry> = {}) {
			const entry: OpenedEntry = {
				collection: "episodes",
				id: `e${n}`,
				slug: `part-${n}`,
				series: "alpha",
				title: `Part ${n}`,
				tier: "supporter",
				earlyAccessAt: new Date(clock - 3 * MINUTE).toISOString(),
				releaseAt: new Date(clock + 3 * 86_400_000).toISOString(),
				openAt: new Date(clock).toISOString(),
				...fields,
			};
			windows.push(entry);
			return entry;
		},
	};
}

function run(site: ReturnType<typeof fakeSite>, options: SupporterEmailOptions = {}) {
	// The fake clock moves a second per call, so give runs room unless a test limits them.
	return runSupporterEmails(site.caller, { now: site.now, timeBudgetMs: 3_600_000, ...options });
}

/** Opens entries after the first run, then lets the minute of lag pass. */
async function started(site: ReturnType<typeof fakeSite>) {
	expect(await run(site)).toMatchObject({ state: "started" });
	site.advance(MINUTE);
}

describe("runSupporterEmails", () => {
	it("starts by recording the time, without emailing what opened before", async () => {
		const site = fakeSite();
		site.open(1);
		site.supporters.push({ email: "a@example.com", userId: null, tiers: ["supporter"] });
		site.advance(2 * MINUTE);
		const first = await run(site);
		expect(first).toMatchObject({ state: "started" });
		// A minute behind, like gated/opened, so nothing being written is skipped.
		const since = Date.parse((first as { since: string }).since);
		expect(since).toBeLessThanOrEqual(site.now() - MINUTE);
		expect(since).toBeGreaterThan(site.now() - 2 * MINUTE);
		site.advance(2 * MINUTE);
		expect(await run(site)).toMatchObject({ state: "done", entries: 0, queued: 0 });
		expect(site.queued).toEqual([]);
	});

	it("emails each opened entry to holders of its tier, once per address and per reader", async () => {
		const site = fakeSite();
		await started(site);
		site.supporters.push(
			{ email: "member@example.com", userId: "u-member", tiers: ["member"] },
			{ email: "a@example.com", userId: "u-a", tiers: ["supporter"] },
			// The same reader paying twice, at two addresses: one email.
			{ email: "a-paypal@example.com", userId: "u-a", tiers: ["patron"] },
			// The same address on two memberships: one email.
			{ email: "B@example.com", userId: null, tiers: ["supporter"] },
			{ email: "b@example.com", userId: null, tiers: ["patron"] },
			{ email: null, userId: "u-no-email", tiers: ["patron"] },
			{ email: "p@example.com", userId: "u-p", tiers: ["patron"] },
		);
		site.open(1);
		site.open(2, { tier: "patron" });
		site.open(3, { tier: null });
		site.advance(2 * MINUTE);

		const result = await run(site);
		expect(result).toMatchObject({ state: "done", entries: 3, queued: 10 });
		const byKey = (key: string) =>
			site.queued.filter((item) => item.key === key).map((item) => item.email);
		expect(byKey("early:episodes:e1")).toEqual(["a@example.com", "b@example.com", "p@example.com"]);
		expect(byKey("early:episodes:e2")).toEqual([
			"a-paypal@example.com",
			"b@example.com",
			"p@example.com",
		]);
		// No tier named anywhere: every supporter.
		expect(byKey("early:episodes:e3")).toEqual([
			"member@example.com",
			"a@example.com",
			"b@example.com",
			"p@example.com",
		]);
		const message = site.queued.find((item) => item.key === "early:episodes:e1")?.message;
		expect(message).toEqual({
			key: "early:episodes:e1",
			title: "Part 1",
			url: "/early/part-1",
			subject: "Early access: {title}",
			intro: "Supporters can read this before everyone else:",
			expiresAt: site.windows[0]?.releaseAt,
		});
		expect(site.queued.find((item) => item.email === "a@example.com")).toMatchObject({
			userId: "u-a",
		});

		// Nothing new: the next run queues nothing.
		site.advance(5 * MINUTE);
		expect(await run(site)).toMatchObject({ state: "done", entries: 0, queued: 0 });
	});

	it("uses the site's default tier and link pattern, and skips entries the pattern can't fill", async () => {
		const site = fakeSite();
		await started(site);
		site.supporters.push(
			{ email: "member@example.com", userId: null, tiers: ["member"] },
			{ email: "s@example.com", userId: null, tiers: ["supporter"] },
		);
		site.open(1, { tier: null });
		site.open(2, { tier: null, series: null });
		site.advance(2 * MINUTE);
		expect(
			await run(site, { defaultTier: "supporter", earlyPath: "/early/{series}/{slug}" }),
		).toMatchObject({ state: "done", entries: 2, queued: 1 });
		expect(site.queued).toEqual([
			expect.objectContaining({
				email: "s@example.com",
				message: expect.objectContaining({ url: "/early/alpha/part-1" }),
			}),
		]);
		expect(fillPath("/early/{collection}/{id}", site.windows[0] as OpenedEntry)).toBe(
			"/early/episodes/e1",
		);
	});

	it("carries on where a run stopped, without queueing any page twice", async () => {
		const site = fakeSite();
		await started(site);
		for (let i = 0; i < 9; i++) {
			site.supporters.push({ email: `s${i}@example.com`, userId: `u${i}`, tiers: ["supporter"] });
		}
		for (let n = 1; n <= 12; n++) site.open(n);
		site.advance(2 * MINUTE);

		let result = await run(site, { timeBudgetMs: 9_000 });
		let runs = 1;
		while (result.state === "partial" && runs < 100) {
			result = await run(site, { timeBudgetMs: 9_000 });
			runs++;
		}
		expect(result).toMatchObject({ state: "done" });
		expect(runs).toBeGreaterThan(3);
		const pairs = site.queued.map((item) => `${item.key} ${item.email}`);
		expect(pairs).toHaveLength(12 * 9);
		expect(new Set(pairs).size).toBe(pairs.length);
	});

	it("never runs twice at once", async () => {
		const site = fakeSite();
		await started(site);
		const lease = await taskRoute(site.kv, { action: "take" }, site.now());
		expect(lease.ok).toBe(true);
		expect(await run(site)).toEqual({ state: "busy" });
		expect(site.calls.filter((name) => name.includes("gated/opened"))).toEqual([]);
	});

	it("keeps entries for later while email isn't set up, and moves on when supporter emails are off", async () => {
		const site = fakeSite();
		await started(site);
		site.supporters.push({ email: "a@example.com", userId: null, tiers: ["supporter"] });
		site.open(1);
		site.advance(2 * MINUTE);

		site.flags.notConfigured = true;
		expect(await run(site)).toEqual({ state: "not-configured" });
		site.flags.notConfigured = false;
		expect(await run(site)).toMatchObject({ state: "done", entries: 1, queued: 1 });

		site.open(2);
		site.advance(2 * MINUTE);
		site.flags.disabled = true;
		expect(await run(site)).toMatchObject({ state: "disabled" });
		site.flags.disabled = false;
		site.advance(2 * MINUTE);
		expect(await run(site)).toMatchObject({ state: "done", entries: 0 });
		expect(site.queued.map((item) => item.key)).toEqual(["early:episodes:e1"]);
	});

	it("reports a missing plugin and hands the task back", async () => {
		const site = fakeSite();
		await started(site);
		site.flags.releasesMissing = true;
		expect(await run(site)).toEqual({
			state: "unavailable",
			plugin: "mm-releases",
			route: "gated/opened",
			code: "NOT_FOUND",
		});
		site.flags.releasesMissing = false;
		expect(await run(site)).toMatchObject({ state: "done" });
	});

	it("skips an entry whose tier payments doesn't know", async () => {
		const site = fakeSite();
		await started(site);
		site.supporters.push({ email: "a@example.com", userId: null, tiers: ["supporter"] });
		site.open(1, { tier: "gold" });
		site.open(2);
		site.advance(2 * MINUTE);
		expect(await run(site)).toMatchObject({ state: "done", entries: 2, queued: 1 });
	});
});
