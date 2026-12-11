import type { PluginContext } from "emdash/plugin";
import { beforeEach, describe, expect, it } from "vitest";
import { pastedFingerprint, sealPair } from "../src/patreon-auth.js";
import {
	blankConnection,
	CONNECTION_KEY,
	CONNECTION_TASK,
	forgetHold,
	type PatreonConnection,
} from "../src/patreon-record.js";
import { runReconcile } from "../src/patreon-sync.js";
import {
	campaignMembersUrl,
	PATREON_TOKEN_URL,
	webhooksUrl,
	webhookUrl,
} from "../src/providers/patreon.js";
import { type Answer, countingContext as counting, hook, worst } from "./counting.js";
import {
	CAMPAIGN_ID,
	type MemberShape,
	membersPage,
	patreonError,
	RENEWAL,
	RENEWAL_SETTINGS,
	renewedPair,
	tokenAnswer,
	webhooksList,
} from "./patreon-samples.js";

/**
 * Sandboxed plugins get 30 bridge calls per invocation (P4), and the plugin
 * test host doesn't enforce that limit, so the reconcile's calls are counted
 * here against an in-memory context: every storage, KV, settings, cron, HTTP
 * and log call counts as one.
 */

type Doc = Record<string, unknown>;

function matches(doc: Doc, where: Record<string, unknown>): boolean {
	return Object.entries(where).every(([field, condition]) => {
		const value = doc[field] as number | string;
		if (condition && typeof condition === "object" && "lt" in condition) {
			return value < (condition as { lt: number | string }).lt;
		}
		return value === condition;
	});
}

function countingContext(responses: Map<string, unknown>) {
	const counter = { calls: 0 };
	/** Wraps a bridge method so each call counts. */
	const counted =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		async (...args: A): Promise<Awaited<R>> => {
			counter.calls++;
			return await fn(...args);
		};
	const collections = new Map<string, Map<string, Doc>>();
	function collection(name: string) {
		let docs = collections.get(name);
		if (!docs) {
			docs = new Map();
			collections.set(name, docs);
		}
		const store = docs;
		return {
			get: counted((id: string) => store.get(id) ?? null),
			getMany: counted(
				(ids: string[]) =>
					new Map(ids.flatMap((id) => (store.has(id) ? [[id, store.get(id)]] : []))),
			),
			put: counted((id: string, data: Doc) => {
				store.set(id, data);
			}),
			putMany: counted((items: Array<{ id: string; data: Doc }>) => {
				for (const item of items) store.set(item.id, item.data);
			}),
			compareAndSet: counted((id: string, revision: string | null, data: Doc) => {
				if (revision !== null || store.has(id)) return { applied: false };
				store.set(id, data);
				return { applied: true };
			}),
			updateIf: counted((id: string, args: { where: Record<string, unknown>; set?: Doc }) => {
				const doc = store.get(id);
				if (!doc || !matches(doc, args.where)) return { applied: false };
				const next = { ...doc, ...args.set };
				store.set(id, next);
				return { applied: true, data: next };
			}),
			query: counted(() => ({ items: [], hasMore: false })),
			count: counted(() => 0),
			deleteMany: counted(() => 0),
		};
	}
	const kv = new Map<string, unknown>();
	const settings = [
		{ key: "patreonAccessToken", value: "creatorToken_budget123" },
		{ key: "patreonWebhookSecret", value: "pw_budgetSecret1" },
		{ key: "patreonCampaignId", value: CAMPAIGN_ID },
	];
	const log = counted(() => undefined);
	const ctx = {
		plugin: { id: "mm-payments", version: "0.0.0" },
		storage: new Proxy({}, { get: (_target, name) => collection(String(name)) }),
		kv: {
			get: counted((key: string) => kv.get(key) ?? null),
			set: counted((key: string, value: unknown) => {
				kv.set(key, value);
			}),
		},
		settings: { list: counted(() => settings) },
		cron: { schedule: counted(() => undefined) },
		http: {
			fetch: counted((url: string) => {
				const body = responses.get(url);
				if (body === undefined) throw new Error(`No response for ${url}`);
				return new Response(JSON.stringify(body), { status: 200 });
			}),
		},
		log: { debug: log, info: log, warn: log, error: log },
		site: { name: "Demo", url: "https://example.com", locale: "en" },
		url: (path: string) => `https://example.com${path}`,
	};
	return { ctx: ctx as unknown as PluginContext, counter, collections, kv };
}

const DAY = 86_400_000;
const member = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function campaign(pages: MemberShape[][]) {
	const responses = new Map<string, unknown>();
	pages.forEach((members, i) => {
		responses.set(
			campaignMembersUrl(CAMPAIGN_ID, i === 0 ? null : `c${i}`),
			membersPage(members, i < pages.length - 1 ? `c${i + 1}` : null),
		);
	});
	return responses;
}

describe("reconcile call budget", () => {
	it("stays under 30 calls with a page of new patrons", async () => {
		const page = Array.from({ length: 100 }, (_, i) => ({
			id: member(i),
			userId: String(5000 + i),
		}));
		const { ctx, counter, collections } = countingContext(campaign([page]));
		await runReconcile(ctx, "nightly");
		expect(counter.calls).toBeLessThanOrEqual(30);
		const written = collections.get("grants")?.size ?? 0;
		expect(written).toBeGreaterThanOrEqual(10);

		// The next run resumes on the same page and adds as many again.
		counter.calls = 0;
		await runReconcile(ctx, "continue");
		expect(counter.calls).toBeLessThanOrEqual(30);
		expect(collections.get("grants")?.size).toBe(written * 2);
	});

	it("reads five pages a run when little changes", async () => {
		const pages = Array.from({ length: 8 }, (_, p) =>
			Array.from({ length: 100 }, (_, i) => ({
				id: member(p * 100 + i),
				userId: String(6000 + p * 100 + i),
				patronStatus: "former_patron",
				tiers: [],
				nextChargeDate: null,
				lastChargeDate: Date.now() - 400 * DAY,
			})),
		);
		const { ctx, counter, kv } = countingContext(campaign(pages));
		await runReconcile(ctx, "nightly");
		expect(counter.calls).toBeLessThanOrEqual(30);
		expect(kv.get("state:patreon-reconcile")).toMatchObject({ pass: { pages: 5, cursor: "c5" } });
	});

	it("stays under 30 calls when every member on a page changes", async () => {
		const page = Array.from({ length: 100 }, (_, i) => ({
			id: member(i),
			userId: String(7000 + i),
			patronStatus: "former_patron",
			tiers: [],
			nextChargeDate: null,
			lastChargeDate: Date.now() - 40 * DAY,
		}));
		const { ctx, counter, collections } = countingContext(campaign([page]));
		const grants = new Map<string, Doc>();
		for (let i = 0; i < 100; i++) {
			grants.set(`patreon:${member(i)}`, {
				provider: "patreon",
				kind: "membership",
				sourceId: member(i),
				customer: `patreon:${7000 + i}`,
				refs: ["patreon:54321"],
				status: "active",
				providerStatus: "active_patron",
				validUntil: new Date(Date.now() + 10 * DAY).toISOString(),
				periodEnd: new Date(Date.now() + 8 * DAY).toISOString(),
				cancelAtPeriodEnd: false,
				sourceUpdatedAt: 1,
				createdAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
			});
		}
		collections.set("grants", grants);
		await runReconcile(ctx, "nightly");
		expect(counter.calls).toBeLessThanOrEqual(30);
		const closed = [...grants.values()].filter((grant) => grant.status === "ended").length;
		expect(closed).toBeGreaterThanOrEqual(15);
	});
});

// ---------------------------------------------------------------------------
// With the creator's token renewed by the plugin, and a broken connection

describe("reconcile, sweep and connection task budget with token renewal", () => {
	const settings = {
		...RENEWAL_SETTINGS,
		patreonWebhookSecret: "pw_budgetSecret1",
		patreonCampaignId: CAMPAIGN_ID,
		alertEmail: "creator@example.com",
	};
	const MEMBERS = campaignMembersUrl(CAMPAIGN_ID, null);
	const unauthorized: Answer = {
		status: 401,
		body: patreonError(401, "The access token is invalid."),
	};
	const counts: Record<string, number> = {};

	/** The record an earlier renewal left: pair 1, renewed a day ago, `days` left. */
	async function renewedRecord(days: number, changes: Partial<PatreonConnection> = {}) {
		const stamp = new Date(Date.now() - DAY).toISOString();
		return {
			...blankConnection(stamp),
			sealed: await sealPair(RENEWAL, renewedPair(1)),
			pasted: await pastedFingerprint(RENEWAL),
			expiresAt: new Date(Date.now() + days * DAY).toISOString(),
			revision: 3,
			refreshedAt: stamp,
			attemptedAt: stamp,
			...changes,
		} as unknown as Doc;
	}

	function newPatrons(count: number, offset = 0) {
		return Array.from({ length: count }, (_, i) => ({
			id: member(offset + i),
			userId: String(8000 + offset + i),
		}));
	}

	async function nightly(
		name: string,
		answers: Array<[string, Answer | Answer[]]>,
		record: Doc | null,
		check: (world: ReturnType<typeof counting>) => void,
		task = "patreon-reconcile",
	) {
		counts[name] = await worst(async (options) => {
			const world = counting({ ...options, settings, responses: new Map(answers) });
			if (record) world.seed("connections", CONNECTION_KEY, record);
			const out = await hook(world, "cron", { name: task, scheduledAt: new Date().toISOString() });
			if (!options.contended) check(world);
			return out;
		});
	}

	beforeEach(() => forgetHold());

	it("nightly runs that import, renew, retry after a 401, break and fix", async () => {
		const page = { body: membersPage(newPatrons(100), null) };
		await nightly(
			"nightly: import, renewal, 100 new patrons",
			[
				[PATREON_TOKEN_URL, { body: tokenAnswer(2) }],
				[MEMBERS, page],
			],
			null,
			(world) => {
				expect(world.seen.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
				expect(world.doc("grants", `patreon:${member(0)}`)).toBeTruthy();
			},
		);
		await nightly(
			"nightly: renewal due, 100 new patrons",
			[
				[PATREON_TOKEN_URL, { body: tokenAnswer(2) }],
				[MEMBERS, page],
			],
			await renewedRecord(3),
			(world) => {
				expect(world.seen.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
			},
		);
		await nightly(
			"nightly: 401, renewal, retry, 100 new patrons",
			[
				[PATREON_TOKEN_URL, { body: tokenAnswer(2) }],
				[MEMBERS, [unauthorized, page]],
			],
			await renewedRecord(20),
			(world) => {
				expect(world.seen.requests.map((r) => r.method)).toEqual(["GET", "POST", "GET"]);
				expect(world.doc("grants", `patreon:${member(0)}`)).toBeTruthy();
			},
		);
		await nightly(
			"nightly: 401, renewal, 401 again: a break",
			[
				[PATREON_TOKEN_URL, { body: tokenAnswer(2) }],
				[MEMBERS, [unauthorized]],
			],
			await renewedRecord(20),
			(world) => {
				expect(world.doc("connections", CONNECTION_KEY)).toMatchObject({ breakCause: "refused" });
				expect(world.seen.scheduled.map((task) => task.name)).toContain(CONNECTION_TASK);
			},
		);
		await nightly(
			"nightly: renewal refused, page read, alert task",
			[
				[PATREON_TOKEN_URL, { status: 400, body: { error: "invalid_grant" } }],
				[MEMBERS, page],
			],
			await renewedRecord(3),
			(world) => {
				expect(world.doc("connections", CONNECTION_KEY)).toMatchObject({
					state: "needs_reconnect",
				});
			},
		);
		const brokenAt = new Date(Date.now() - 2 * DAY).toISOString();
		await nightly(
			"nightly: works again, 100 new patrons, hold ended",
			[[MEMBERS, page]],
			await renewedRecord(20, {
				brokenAt,
				breakCause: "refused",
				holdUntil: new Date(Date.now() + 12 * DAY).toISOString(),
			}),
			() => undefined,
		);
	});

	it("the hourly sweep during a hold", async () => {
		counts["sweep during a hold"] = await worst(async (options) => {
			const world = counting({ ...options, settings });
			const brokenAt = Date.now() - 3 * DAY;
			world.seed("connections", CONNECTION_KEY, {
				...blankConnection(new Date(brokenAt).toISOString()),
				brokenAt: new Date(brokenAt).toISOString(),
				breakCause: "refused",
				holdUntil: new Date(brokenAt + 14 * DAY).toISOString(),
			} as unknown as Doc);
			for (let i = 0; i < 30; i++) {
				for (const [provider, validUntil] of [
					["stripe", Date.now() - DAY],
					["patreon", brokenAt - DAY],
					["patreon", Date.now() - DAY],
				] as const) {
					world.seed("grants", `${provider}:${i}:${validUntil}`, {
						provider,
						status: "active",
						validUntil: new Date(validUntil).toISOString(),
						createdAt: new Date(brokenAt - 30 * DAY).toISOString(),
					});
				}
			}
			return hook(world, "cron", { name: "sweep", scheduledAt: new Date().toISOString() });
		});
	});

	it("the connection task: the alert, and the webhook check with a fresh pass", async () => {
		await nightly(
			"connection task: alert",
			[],
			await renewedRecord(20, {
				state: "needs_reconnect",
				brokenAt: new Date().toISOString(),
				breakCause: "reconnect",
				holdUntil: new Date(Date.now() + 14 * DAY).toISOString(),
			}),
			(world) => {
				expect(world.seen.emails).toHaveLength(1);
			},
			CONNECTION_TASK,
		);
		const uri = "https://example.com/_emdash/api/plugins/mm-payments/webhooks/patreon";
		await nightly(
			"connection task: unpause two webhooks, restart the pass",
			[
				[
					webhooksUrl(),
					{
						body: webhooksList([
							{ id: "1", uri, paused: true },
							{ id: "2", uri, paused: true },
						]),
					},
				],
				// The first PATCH is refused: the token is renewed and the PATCH retried.
				[webhookUrl("1"), [unauthorized, { body: {} }]],
				[webhookUrl("2"), { body: {} }],
				[PATREON_TOKEN_URL, { body: tokenAnswer(2) }],
			],
			await renewedRecord(20, {
				brokenAt: new Date(Date.now() - DAY).toISOString(),
				breakCause: "refused",
				holdUntil: new Date(Date.now() + 13 * DAY).toISOString(),
				fixedAt: new Date().toISOString(),
				refreshedAt: new Date(Date.now() - DAY).toISOString(),
			}),
			(world) => {
				expect(world.seen.requests.filter((r) => r.method === "PATCH")).toHaveLength(3);
				expect(world.seen.scheduled.map((task) => task.name)).toContain("patreon-reconcile-next");
			},
			CONNECTION_TASK,
		);
	});

	it("reports every count", () => {
		console.log(
			Object.entries(counts)
				.map(([name, calls]) => `${calls.toString().padStart(3)}  ${name}`)
				.join("\n"),
		);
		expect(Object.keys(counts).length).toBe(9);
		for (const [name, calls] of Object.entries(counts)) {
			expect(calls, name).toBeLessThanOrEqual(30);
		}
	});
});
