import type { PluginContext } from "emdash/plugin";
import { describe, expect, it } from "vitest";
import { runReconcile } from "../src/patreon-sync.js";
import { campaignMembersUrl } from "../src/providers/patreon.js";
import { CAMPAIGN_ID, type MemberShape, membersPage } from "./patreon-samples.js";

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
