import { TimeBudget, type TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import type { Mailer } from "../src/mailer.js";
import {
	compareEmails,
	type DrainDeps,
	type DrainResult,
	drainOnce,
	type Notice,
	newNotice,
} from "../src/notices.js";
import type { OutgoingEmail, SendResult } from "../src/resend.js";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import type { Subscription } from "../src/subscriptions.js";

/**
 * The send loop against in-memory storage, so tests can make sends fail or
 * runs run out of time partway through a page.
 */

type Doc = Record<string, unknown>;

function matches(data: Doc, where: Record<string, unknown> = {}): boolean {
	return Object.entries(where).every(([field, condition]) => {
		const value = data[field] as string | number;
		if (condition !== null && typeof condition === "object") {
			const range = condition as { in?: unknown[]; lt?: number | string };
			if (range.in) return range.in.includes(value);
			if (range.lt !== undefined) return value < range.lt;
		}
		return value === condition;
	});
}

/** Only what the send loop uses; cursors are offsets. */
function memoryStore<T extends object>(): TypedStore<T> & { docs: Map<string, T> } {
	const docs = new Map<string, T>();
	const unused = () => {
		throw new Error("not used by the send loop");
	};
	return {
		docs,
		get: async (id) => structuredClone(docs.get(id) ?? null),
		put: async (id, data) => {
			docs.set(id, structuredClone(data));
		},
		updateIf: async (id, { where, set }) => {
			const current = docs.get(id);
			if (!current || !matches(current as Doc, where)) return { applied: false };
			const next = { ...current, ...set } as T;
			docs.set(id, next);
			return { applied: true, data: structuredClone(next) };
		},
		query: async ({ where, orderBy, limit = 50, cursor } = {}) => {
			const [field, direction] = Object.entries(orderBy ?? {})[0] ?? [];
			const items = [...docs]
				.filter(([, data]) => matches(data as Doc, where))
				.map(([id, data]) => ({ id, data: structuredClone(data) }))
				.sort((a, b) => {
					if (!field) return 0;
					const left = String((a.data as Doc)[field]);
					const right = String((b.data as Doc)[field]);
					const order = left < right ? -1 : left > right ? 1 : a.id < b.id ? -1 : 1;
					return direction === "desc" ? -order : order;
				});
			const start = cursor ? Number(cursor) : 0;
			const hasMore = start + limit < items.length;
			return {
				items: items.slice(start, start + limit),
				hasMore,
				...(hasMore ? { cursor: String(start + limit) } : {}),
			};
		},
		getMany: unused,
		putMany: unused,
		compareAndSet: unused,
		deleteMany: unused,
		count: unused,
	};
}

/** The site's email, recording who got what; `fail(n)` makes the nth send fail. */
function siteMailer(fail: (call: number) => boolean = () => false) {
	const sent: string[] = [];
	let calls = 0;
	const mailer: Mailer = {
		method: "site",
		sendOne: async (email: OutgoingEmail): Promise<SendResult> => {
			calls += 1;
			if (fail(calls)) {
				return {
					ok: false,
					retry: true,
					status: 0,
					name: "site_email_error",
					error: "421 try later",
				};
			}
			sent.push(email.to);
			return { ok: true, ids: [] };
		},
	};
	return { mailer, sent };
}

function setup(mailer: Mailer, readers: Array<[email: string, scope: string]>) {
	const notices = memoryStore<Notice>();
	const subscriptions = memoryStore<Subscription>();
	const now = new Date();
	readers.forEach(([email, scope], index) => {
		subscriptions.docs.set(`sub-${index}`, {
			email,
			scope,
			status: "active",
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
			confirmedAt: now.toISOString(),
			confirmationSentAt: null,
		});
	});
	notices.docs.set(
		"episodes:e1",
		newNotice({
			collection: "episodes",
			entryId: "e1",
			title: "Part One",
			url: "https://example.com/episodes/part-one",
			series: "alpha",
			scopes: ["all", "collection:episodes", "series:episodes:alpha"],
			now,
		}),
	);
	const deps: DrainDeps = {
		notices,
		subscriptions,
		content: { get: async () => ({ status: "published" }) },
		mailer,
		settings: { ...DEFAULT_SETTINGS, collections: ["episodes"] },
		linkKey: async () => "test-link-key-0123456789abcdef",
		siteName: "Demo",
		pageUrl: (path, token) => `https://example.com${path}?token=${token}`,
		unsubscribeUrl: (token) => `https://example.com/unsubscribe?token=${token}`,
		now: () => new Date(),
	};
	return { deps, notices };
}

/** Runs the cron task until the notice is done, at most `runs` times. */
async function drainUntilDone(
	deps: DrainDeps,
	notices: { docs: Map<string, Notice> },
	budget: () => TimeBudget,
	runs = 30,
): Promise<DrainResult[]> {
	const results: DrainResult[] = [];
	for (let run = 0; run < runs; run++) {
		const result = await drainOnce(deps, budget(), 6);
		results.push(result);
		if (result.state === "sent" || result.state === "failed") break;
		// The next cron run comes after the lease has lapsed.
		const notice = notices.docs.get("episodes:e1");
		if (notice) notice.leaseUntil = 0;
	}
	return results;
}

const READERS: Array<[string, string]> = Array.from({ length: 45 }, (_, i) => [
	`reader${String(i).padStart(2, "0")}@example.com`,
	i % 3 === 0 ? "all" : i % 3 === 1 ? "collection:episodes" : "series:episodes:alpha",
]);
// Two readers who follow the entry through two scopes each.
READERS.push(["reader05@example.com", "all"], ["reader30@example.com", "series:episodes:alpha"]);
const EVERYONE = [...new Set(READERS.map(([email]) => email))].sort();

describe("sending through the site's email", () => {
	it("emails every reader once, across pages and scopes", async () => {
		const { mailer, sent } = siteMailer();
		const { deps, notices } = setup(mailer, READERS);
		const results = await drainUntilDone(deps, notices, () => new TimeBudget(60_000));
		expect(results.at(-1)).toMatchObject({ state: "sent", sent: EVERYONE.length });
		expect(sent).toEqual(EVERYONE);
		// A finished notice keeps no address (account deletion can't reach it).
		expect(notices.docs.get("episodes:e1")).toMatchObject({
			status: "sent",
			failures: 0,
			lastEmail: null,
			cursor: null,
		});
	});

	it("carries on after a failed send without emailing anyone twice", async () => {
		const { mailer, sent } = siteMailer((call) => call === 7 || call === 31);
		const { deps, notices } = setup(mailer, READERS);
		const results = await drainUntilDone(deps, notices, () => new TimeBudget(60_000));
		expect(results.map((result) => result.state)).toEqual(["retrying", "retrying", "sent"]);
		expect(sent).toEqual(EVERYONE);
	});

	it("stops when the run's time runs low and carries on in the next run", async () => {
		const { mailer, sent } = siteMailer();
		const { deps, notices } = setup(mailer, READERS);
		// Each email "takes" two seconds of a 15-second run.
		let clock = 0;
		const slow: Mailer = {
			...mailer,
			sendOne: async (email, key) => {
				clock += 2000;
				return mailer.sendOne(email, key);
			},
		};
		deps.mailer = slow;
		const results = await drainUntilDone(deps, notices, () => new TimeBudget(15_000, () => clock));
		expect(results.filter((result) => result.state === "partial").length).toBeGreaterThan(3);
		expect(results.at(-1)?.state).toBe("sent");
		expect(sent).toEqual(EVERYONE);
	});

	it("gives up on a notice that keeps failing", async () => {
		const { mailer, sent } = siteMailer((call) => call > 3);
		const { deps, notices } = setup(mailer, READERS);
		const results = await drainUntilDone(deps, notices, () => new TimeBudget(60_000));
		expect(results.at(-1)).toMatchObject({ state: "failed", sent: 3 });
		expect(sent).toEqual(EVERYONE.slice(0, 3));
		expect(notices.docs.get("episodes:e1")).toMatchObject({
			status: "failed",
			lastError: "421 try later",
			lastEmail: null,
		});
	});
});

describe("sending through Resend", () => {
	it("still sends batches of up to 100, each reader once", async () => {
		const batches: string[][] = [];
		const mailer: Mailer = {
			method: "resend",
			sendOne: async () => ({ ok: true, ids: [] }),
			sendBatch: async (emails) => {
				batches.push(emails.map((email) => email.to));
				return { ok: true, ids: [] };
			},
		};
		const many: Array<[string, string]> = Array.from({ length: 230 }, (_, i) => [
			`r${String(i).padStart(3, "0")}@example.com`,
			"all",
		]);
		const { deps, notices } = setup(mailer, many);
		const results = await drainUntilDone(deps, notices, () => new TimeBudget(60_000));
		expect(results.at(-1)).toMatchObject({ state: "sent", sent: 230 });
		expect(batches.map((batch) => batch.length)).toEqual([100, 100, 30]);
		expect(batches.flat()).toEqual(many.map(([email]) => email));
	});
});

describe("compareEmails", () => {
	it("orders by UTF-8 bytes, as SQLite does", () => {
		expect(compareEmails("a@example.com", "b@example.com")).toBeLessThan(0);
		expect(compareEmails("same@example.com", "same@example.com")).toBe(0);
		// UTF-8 puts U+FF5E (EF ...) before U+1F600 (F0 ...); JavaScript compares
		// UTF-16 code units, which put them the other way round (0xFF5E > 0xD83D).
		expect(compareEmails("\uFF5E@x", "\u{1F600}@x")).toBeLessThan(0);
		expect("\uFF5E@x" < "\u{1F600}@x").toBe(false);
	});
});
