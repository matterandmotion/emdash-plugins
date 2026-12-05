import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCommentRule } from "../astro/index.js";
import { linkedEmailKey } from "../src/links.js";
import { createHost, routes, saveTier, type User } from "./host.js";

/**
 * Supporter-only comments and private feed tokens through EmDash's runtime,
 * with the plugin sandboxed: comments go through EmDash's public submission
 * (the `comment:beforeCreate` pipeline), feed routes through the plugin API.
 */

const DAY = 86_400_000;
let host: PluginRuntimeTestHost;
let api: ReturnType<typeof routes>;
let supporter: User;
let reader: User;
let linked: User;
let editor: User;

/** A current (or, with `validUntil` in the past, lapsed) membership for a customer. */
async function membership(
	key: string,
	customer: { id: string; email: string | null; userId: string | null },
	tierRef: string,
	extra: Record<string, unknown> = {},
) {
	const stamp = new Date().toISOString();
	await host.fixtures.plugin.storage("customers", customer.id, {
		provider: "stripe",
		providerId: customer.id.replace("stripe:", ""),
		email: customer.email,
		userId: customer.userId,
		createdAt: stamp,
		updatedAt: stamp,
	});
	await host.fixtures.plugin.storage("grants", key, {
		provider: "stripe",
		kind: "subscription",
		sourceId: key.replace("stripe:", ""),
		customer: customer.id,
		refs: [tierRef],
		status: "active",
		providerStatus: "active",
		validUntil: new Date(Date.now() + 20 * DAY).toISOString(),
		periodEnd: null,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: 1,
		createdAt: stamp,
		updatedAt: stamp,
		...extra,
	});
}

async function setup(settings: Record<string, unknown>) {
	host = await createHost({ patreon: false });
	api = routes(host);
	// Settings first: the comment rule is cached in the plugin's isolate.
	for (const [key, value] of Object.entries(settings)) {
		await host.fixtures.plugin.setting(key, value);
	}
	await saveTier(host, "supporter", 1, ["stripe:price_basic"]);
	await saveTier(host, "patron", 2, ["stripe:price_patron"]);
	supporter = (await host.fixtures.user({ email: "fan@example.com", role: "subscriber" })) as User;
	reader = (await host.fixtures.user({ email: "reader@example.com", role: "subscriber" })) as User;
	linked = (await host.fixtures.user({ email: "linked@example.com", role: "subscriber" })) as User;
	editor = (await host.fixtures.user({ email: "editor@example.com", role: "editor" })) as User;
	// The supporter pays with the account (user ID); `linked` pays with another
	// address they confirmed.
	await membership(
		"stripe:sub_fan",
		{ id: "stripe:cus_fan", email: "fan@example.com", userId: supporter.id },
		"stripe:price_basic",
	);
	await membership(
		"stripe:sub_linked",
		{ id: "stripe:cus_linked", email: "pays@example.org", userId: null },
		"stripe:price_basic",
	);
	await host.fixtures.plugin.storage("linked_emails", await linkedEmailKey("pays@example.org"), {
		email: "pays@example.org",
		status: "confirmed",
		userId: linked.id,
		requestedBy: linked.id,
		requestedAt: new Date().toISOString(),
		confirmedAt: new Date().toISOString(),
		expiresAt: null,
	});
}

afterEach(async () => {
	await host.dispose();
});

describe("supporter-only comments", () => {
	let chapter: string;
	let post: string;

	beforeEach(async () => {
		await setup({ supporterCommentCollections: "chapters, notes" });
		for (const slug of ["chapters", "posts"]) {
			await host.fixtures.collection({
				slug,
				label: slug,
				commentsEnabled: true,
				commentsModeration: "none",
				fields: [{ slug: "title", label: "Title", type: "string" }],
			});
		}
		chapter = (
			await host.fixtures.content("chapters", {
				slug: "one",
				status: "published",
				data: { title: "One" },
			})
		).id;
		post = (
			await host.fixtures.content("posts", {
				slug: "hello",
				status: "published",
				data: { title: "Hello" },
			})
		).id;
	});

	async function submit(collection: string, contentId: string, user: User | null) {
		const response = await host.actions.comments.submit({
			collection,
			contentId,
			authorName: user?.name ?? "Visitor",
			authorEmail: user?.email ?? "visitor@example.com",
			body: "Nice one",
			...(user ? { user } : {}),
		});
		const body = (await response.json()) as { error?: { code: string; message: string } };
		return {
			status: response.status,
			code: body.error?.code ?? null,
			message: body.error?.message,
		};
	}

	it("refuses anonymous visitors and readers without a tier on a listed collection", async () => {
		expect(await submit("chapters", chapter, null)).toEqual({
			status: 403,
			code: "COMMENT_REJECTED",
			message: "Comment was rejected",
		});
		expect(await submit("chapters", chapter, reader)).toMatchObject({
			status: 403,
			code: "COMMENT_REJECTED",
		});
		expect(await host.inspect.comments()).toHaveLength(0);
	});

	it("lets supporters (by user ID or a linked email) and staff comment", async () => {
		expect(await submit("chapters", chapter, supporter)).toMatchObject({ status: 201 });
		expect(await submit("chapters", chapter, linked)).toMatchObject({ status: 201 });
		expect(await submit("chapters", chapter, editor)).toMatchObject({ status: 201 });
		const comments = await host.inspect.comments();
		expect(comments).toHaveLength(3);
		expect(comments.every((comment) => comment.status === "approved")).toBe(true);
	});

	it("changes nothing on other collections", async () => {
		expect(await submit("posts", post, null)).toMatchObject({ status: 201 });
		expect(await submit("posts", post, reader)).toMatchObject({ status: 201 });
	});

	it("stops counting a membership that lapsed or was revoked", async () => {
		await membership(
			"stripe:sub_fan",
			{ id: "stripe:cus_fan", email: "fan@example.com", userId: supporter.id },
			"stripe:price_basic",
			{ validUntil: new Date(Date.now() - DAY).toISOString() },
		);
		expect(await submit("chapters", chapter, supporter)).toMatchObject({ status: 403 });
		await membership(
			"stripe:sub_linked",
			{ id: "stripe:cus_linked", email: "pays@example.org", userId: null },
			"stripe:price_basic",
			{ revokedReason: "refunded", revokedAt: new Date().toISOString() },
		);
		expect(await submit("chapters", chapter, linked)).toMatchObject({ status: 403 });
	});
});

describe("a minimum tier for comments", () => {
	beforeEach(async () => {
		await setup({ supporterCommentCollections: "chapters", supporterCommentTier: "patron" });
		await host.fixtures.collection({
			slug: "chapters",
			label: "Chapters",
			commentsEnabled: true,
			commentsModeration: "none",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
	});

	it("refuses holders of a lower tier", async () => {
		const id = (
			await host.fixtures.content("chapters", {
				slug: "two",
				status: "published",
				data: { title: "Two" },
			})
		).id;
		const response = await host.actions.comments.submit({
			collection: "chapters",
			contentId: id,
			authorName: "Fan",
			authorEmail: supporter.email,
			body: "Hi",
			user: supporter,
		});
		expect(response.status).toBe(403);
		await host.fixtures.plugin.storage("grants", "manual:manual:user-x.tier-patron", {
			provider: "manual",
			kind: "membership",
			sourceId: "manual:user-x.tier-patron",
			customer: "stripe:cus_fan",
			refs: ["tier:patron"],
			status: "active",
			providerStatus: "manual",
			validUntil: "9999-12-31T23:59:59.999Z",
			periodEnd: null,
			cancelAtPeriodEnd: false,
			sourceUpdatedAt: 1,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		});
		const again = await host.actions.comments.submit({
			collection: "chapters",
			contentId: id,
			authorName: "Fan",
			authorEmail: supporter.email,
			body: "Hi again",
			user: supporter,
		});
		expect(again.status).toBe(201);
	});
});

describe("the comment rule for pages (comments/rule, getCommentRule)", () => {
	/**
	 * An `Astro` whose in-process route calls reach the test host, as
	 * `locals.emdash.handlePluginApiRoute` does on a site (as an admin here:
	 * the test host checks the route's permission, which in-process calls skip).
	 */
	const page = (fail = false) => ({
		locals: {
			emdash: {
				handlePluginApiRoute: async (
					_pluginId: string,
					_method: string,
					path: string,
					request: Request,
				) => {
					if (fail) throw new Error("plugin unavailable");
					const answer = await api.asAdmin(path.slice(1), await request.json());
					return answer.status === 200
						? { success: true, data: answer.body }
						: { success: false, data: undefined };
				},
			},
		},
	});

	async function chapter() {
		await host.fixtures.collection({
			slug: "chapters",
			label: "Chapters",
			commentsEnabled: true,
			commentsModeration: "none",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
		return (
			await host.fixtures.content("chapters", {
				slug: "one",
				status: "published",
				data: { title: "One" },
			})
		).id;
	}

	async function submit(contentId: string, user: User) {
		const response = await host.actions.comments.submit({
			collection: "chapters",
			contentId,
			authorName: user.name ?? "Reader",
			authorEmail: user.email,
			body: "Hello",
			user,
		});
		return response.status;
	}

	it("names the tier a listed collection needs, and leaves other collections open", async () => {
		await setup({ supporterCommentCollections: "chapters", supporterCommentTier: "patron" });
		expect((await api.asAdmin("comments/rule", { collection: "chapters" })).body).toMatchObject({
			supportersOnly: true,
			tier: { slug: "patron", name: "Patron", rank: 2, refs: ["stripe:price_patron"] },
			minRank: 2,
		});
		const rule = await getCommentRule(page(), "chapters");
		expect(rule).toEqual({
			supportersOnly: true,
			tier: {
				slug: "patron",
				name: "Patron",
				rank: 2,
				description: null,
				stripePrices: ["price_patron"],
				patreonTiers: [],
				kofiTiers: [],
				prices: [
					{ id: "price_patron", amount: null, currency: null, interval: null, intervalCount: null },
				],
			},
			minRank: 2,
		});
		expect(await getCommentRule(page(), "posts")).toEqual({
			supportersOnly: false,
			tier: null,
			minRank: 0,
		});
		// Anything but a collection slug is a collection no rule lists.
		expect((await api.asAdmin("comments/rule", { collection: 7 })).body).toEqual({
			supportersOnly: false,
			tier: null,
			minRank: 0,
		});
	});

	it("asks for any tier when the setting names none", async () => {
		await setup({ supporterCommentCollections: "chapters, notes" });
		expect(await getCommentRule(page(), "notes")).toEqual({
			supportersOnly: true,
			tier: null,
			minRank: 1,
		});
	});

	it("lets nobody but staff through when the tier doesn't exist, as the hook does", async () => {
		await setup({ supporterCommentCollections: "chapters", supporterCommentTier: "gold" });
		expect((await api.asAdmin("comments/rule", { collection: "chapters" })).body).toEqual({
			supportersOnly: true,
			tier: null,
			minRank: null,
		});
		expect(await getCommentRule(page(), "chapters")).toEqual({
			supportersOnly: true,
			tier: null,
			minRank: Number.POSITIVE_INFINITY,
		});
		const id = await chapter();
		expect(await submit(id, supporter)).toBe(403);
		expect(await submit(id, editor)).toBe(201);
	});

	it("is hub-only, and open when the plugin can't be reached", async () => {
		await setup({ supporterCommentCollections: "chapters" });
		expect((await api.asUser(supporter, "comments/rule", { collection: "chapters" })).status).toBe(
			403,
		);
		expect((await api.asUser(null, "comments/rule", { collection: "chapters" })).status).toBe(401);
		expect(await getCommentRule(page(true), "chapters")).toEqual({
			supportersOnly: false,
			tier: null,
			minRank: 0,
		});
	});
});

describe("private feed tokens", () => {
	beforeEach(async () => {
		await setup({});
	});

	const verify = async (token: unknown, query: Record<string, unknown> = {}) =>
		(await api.asAdmin("feeds/verify", { token, ...query })).body;

	it("creates one token per reader, keeps it, and rotates it on request", async () => {
		const first = await api.asUser(supporter, "feeds/token");
		expect(first.body).toMatchObject({ ok: true, token: expect.stringMatching(/^[a-z2-7]{52}$/) });
		const token = first.body.token as string;
		expect((await api.asUser(supporter, "feeds/token")).body).toMatchObject({ token });
		expect(await verify(token)).toEqual({
			ok: true,
			userId: supporter.id,
			tiers: ["supporter"],
			products: [],
			readableTiers: ["supporter"],
		});
		// Stored with its hash for lookups.
		const stored = await host.inspect.storage.get<Record<string, unknown>>(
			"feed_tokens",
			supporter.id,
		);
		expect(stored).toMatchObject({ userId: supporter.id, token, tokenHash: expect.any(String) });

		const rotated = await api.asUser(supporter, "feeds/token", { rotate: true });
		expect(rotated.body.token).not.toBe(token);
		expect(await verify(token)).toEqual({ ok: false });
		expect(await verify(rotated.body.token)).toMatchObject({ ok: true, userId: supporter.id });
	});

	it("verifies a linked-email supporter, a tier and a product, and answers the same for every failure", async () => {
		const linkedToken = (await api.asUser(linked, "feeds/token")).body.token as string;
		expect(await verify(linkedToken)).toMatchObject({ ok: true, userId: linked.id });
		expect(await verify(linkedToken, { tier: "supporter" })).toMatchObject({ ok: true });
		expect(await verify(linkedToken, { tier: "patron" })).toEqual({ ok: false });
		expect(await verify(linkedToken, { tier: "no-such-tier" })).toEqual({ ok: false });
		expect(await verify(linkedToken, { product: "artbook" })).toEqual({ ok: false });

		// A reader without a tier, a made-up token, a malformed one: all the same.
		const readerToken = (await api.asUser(reader, "feeds/token")).body.token as string;
		expect(await verify(readerToken)).toEqual({ ok: false });
		expect(await verify("a".repeat(52))).toEqual({ ok: false });
		expect(await verify("not-a-token")).toEqual({ ok: false });
		expect(await verify(undefined)).toEqual({ ok: false });
	});

	it("checks access live: a lapsed or revoked membership stops the feed, a renewal brings it back", async () => {
		const token = (await api.asUser(supporter, "feeds/token")).body.token as string;
		const fan = { id: "stripe:cus_fan", email: "fan@example.com", userId: supporter.id };
		await membership("stripe:sub_fan", fan, "stripe:price_basic", {
			validUntil: new Date(Date.now() - DAY).toISOString(),
		});
		expect(await verify(token)).toEqual({ ok: false });
		await membership("stripe:sub_fan", fan, "stripe:price_basic");
		expect(await verify(token)).toMatchObject({ ok: true });
		await membership("stripe:sub_fan", fan, "stripe:price_basic", {
			revokedReason: "disputed",
			revokedAt: new Date().toISOString(),
		});
		expect(await verify(token)).toEqual({ ok: false });
	});

	it("revokes, and starts again with a new token", async () => {
		const token = (await api.asUser(supporter, "feeds/token")).body.token as string;
		expect((await api.asUser(supporter, "feeds/revoke")).body).toEqual({ ok: true, revoked: 1 });
		expect(await verify(token)).toEqual({ ok: false });
		expect((await api.asUser(supporter, "feeds/revoke")).body).toEqual({ ok: true, revoked: 0 });
		const next = (await api.asUser(supporter, "feeds/token")).body.token as string;
		expect(next).not.toBe(token);
		expect(await verify(next)).toMatchObject({ ok: true });
	});

	it("is hub-only for verify, and signed-in only for the reader's routes", async () => {
		const token = (await api.asUser(supporter, "feeds/token")).body.token as string;
		expect((await api.asUser(supporter, "feeds/verify", { token })).status).toBe(403);
		expect((await api.asUser(null, "feeds/verify", { token })).status).toBe(401);
		expect((await api.asUser(null, "feeds/token")).status).toBe(401);
		expect((await api.asUser(null, "feeds/revoke")).status).toBe(401);
	});

	it("exports whether a feed exists (never the token) and purges it", async () => {
		const token = (await api.asUser(supporter, "feeds/token")).body.token as string;
		// Cancelled in Stripe already, so the purge has nothing to cancel there.
		await membership(
			"stripe:sub_fan",
			{ id: "stripe:cus_fan", email: "fan@example.com", userId: supporter.id },
			"stripe:price_basic",
			{ providerStatus: "canceled" },
		);
		const exported = await api.asAdmin("account/export", {
			userId: supporter.id,
			email: supporter.email,
		});
		expect(exported.body).toMatchObject({
			ok: true,
			data: { privateFeed: { exists: true, createdAt: expect.any(String) } },
		});
		expect(JSON.stringify(exported.body)).not.toContain(token);

		const purged = await api.asAdmin("account/purge", {
			userId: supporter.id,
			email: supporter.email,
		});
		expect(purged.body).toMatchObject({ ok: true, deleted: { feed_tokens: 1 } });
		expect(await verify(token)).toEqual({ ok: false });
		const again = await api.asAdmin("account/purge", {
			userId: supporter.id,
			email: supporter.email,
		});
		expect(again.body).toMatchObject({ ok: true, deleted: { feed_tokens: 0 } });
		const after = await api.asAdmin("account/export", { userId: supporter.id });
		expect(after.body).toMatchObject({ data: { privateFeed: { exists: false, createdAt: null } } });
	});
});
