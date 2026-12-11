import {
	guardAfterHook,
	pruneExpired,
	type StoreWhereValue,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { CronEvent, PluginContext, SandboxedPlugin } from "emdash/plugin";
import { checkAccess, exportAccount, myAccess, purgeAccount } from "./account.js";
import {
	checkoutOptions,
	clearRevocation,
	deleteProduct,
	deleteTier,
	listEvents,
	listGrants,
	overview,
	revokeGrantRoute,
	saveProduct,
	saveTier,
} from "./admin.js";
import { adminRoute } from "./admin-ui.js";
import { guestCheckout, openPortal, startCheckout, startProduct, startTip } from "./checkout.js";
import { commentRuleRoute, supporterCommentHook } from "./comments.js";
import { allProducts, allTiers, Calls, isRecord, stores } from "./context.js";
import { confirmLink, listEmails, pruneLinkRequests, requestLink, unlinkEmail } from "./emails.js";
import { feedToken, revokeFeedToken, verifyFeedToken } from "./feeds.js";
import { kofiWebhook } from "./kofi-sync.js";
import { grantManually } from "./manual.js";
import { CONNECTION_TASK, readConnection, rememberHold } from "./patreon-record.js";
import {
	connectionFollowUp,
	listCampaigns,
	patreonWebhook,
	RECONCILE_NEXT_TASK,
	RECONCILE_SCHEDULE,
	RECONCILE_TASK,
	renewPatreonToken,
	runReconcile,
	startReconcile,
} from "./patreon-sync.js";
import { settingsProblems } from "./settings.js";
import { runStats, STATS_NEXT_TASK, STATS_SCHEDULE, STATS_TASK } from "./stats.js";
import { stripeWebhook } from "./stripe-sync.js";
import { emailPreferences, supportersList, supporterWall } from "./supporters.js";

export { STRIPE_WEBHOOK_EVENTS } from "./admin.js";

/** The hourly housekeeping task. */
const SWEEP_TASK = "sweep";
/** Webhook events are kept this long for the admin log. */
const EVENT_RETENTION_MS = 90 * 86_400_000;
/** Grants the sweep closes per run (one bridge call each). */
const SWEEP_GRANTS = 12;
/** Providers whose grants a Patreon hold never touches. */
const NOT_PATREON = ["stripe", "kofi", "manual"];
/**
 * Bridge calls one sweep plans for. Sandboxed plugins get 30 per invocation
 * (P4); the rest is a margin for a log line.
 */
const SWEEP_CALLS = 26;
/** Documents one prune deletes (a query of 100, then one delete). */
const PRUNE_BATCH = 100;

/**
 * Deletes documents whose `expiresAt` has passed, 100 a round (two calls),
 * while the budget lasts. Returns how many.
 */
async function pruneWhileBudget(
	store: Parameters<typeof pruneExpired>[0],
	now: number,
	calls: Calls,
): Promise<number> {
	let pruned = 0;
	while (calls.take(2)) {
		const deleted = await pruneExpired(store, now);
		pruned += deleted;
		// pruneExpired skips the delete when nothing matched.
		if (deleted === 0) calls.use(-1);
		if (deleted < PRUNE_BATCH) break;
	}
	return pruned;
}

// ---------------------------------------------------------------------------
// Housekeeping

/**
 * Marks grants past their end as ended (access checks already ignore them).
 * While the Patreon connection is broken, Patreon grants that were valid
 * when it broke are held: only those that ended before the break are closed.
 */
async function closeEnded(ctx: PluginContext, now: Date, calls: Calls): Promise<void> {
	const { grants } = stores(ctx);
	const stamp = now.toISOString();
	calls.use();
	const hold = rememberHold(await readConnection(ctx), now.getTime());
	const rounds: Array<Record<string, StoreWhereValue>> = hold
		? [
				{ provider: { in: NOT_PATREON }, status: "active", validUntil: { lt: stamp } },
				{
					provider: "patreon",
					status: "active",
					validUntil: {
						lt: new Date(Math.min(Date.parse(hold.brokenAt), now.getTime())).toISOString(),
					},
				},
			]
		: [{ status: "active", validUntil: { lt: stamp } }];
	let budget = SWEEP_GRANTS;
	for (const where of rounds) {
		if (budget <= 0) break;
		calls.use();
		const ended = await grants.query({ where, limit: budget });
		for (const item of ended.items) {
			calls.use();
			await grants.updateIf(item.id, { where, set: { status: "ended", updatedAt: stamp } });
		}
		budget -= ended.items.length;
	}
}

async function sweep(ctx: PluginContext) {
	const { events, limits, tombstones } = stores(ctx);
	const calls = new Calls(SWEEP_CALLS);
	const now = new Date();
	await closeEnded(ctx, now, calls);
	const cutoff = new Date(now.getTime() - EVENT_RETENTION_MS).toISOString();
	calls.use();
	const old = await events.query({ where: { receivedAt: { lt: cutoff } }, limit: 100 });
	if (old.items.length > 0) {
		calls.use();
		await events.deleteMany(old.items.map((item) => item.id));
	}
	if (calls.take(2)) await pruneLinkRequests(ctx, now);
	// Tombstones expire slowly: two rounds an hour are plenty.
	const tombstoneCalls = new Calls(Math.min(calls.left, 4));
	const before = tombstoneCalls.left;
	await pruneWhileBudget(tombstones, now.getTime(), tombstoneCalls);
	calls.use(before - tombstoneCalls.left);
	// Rate-limit windows last: a flood leaves many, and the rest of the budget goes to them.
	await pruneWhileBudget(limits, now.getTime(), calls);
}

// ---------------------------------------------------------------------------

function inputOf(routeCtx: { input: unknown }): Record<string, unknown> {
	return isRecord(routeCtx.input) ? routeCtx.input : {};
}

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("payments activation", async (_event, ctx: PluginContext) => {
				for (const problem of settingsProblems(await ctx.settings.list())) ctx.log.warn(problem);
				await ctx.cron?.schedule(SWEEP_TASK, { schedule: "20 * * * *" });
				await ctx.cron?.schedule(RECONCILE_TASK, { schedule: RECONCILE_SCHEDULE });
				await ctx.cron?.schedule(STATS_TASK, { schedule: STATS_SCHEDULE });
			}),
		},

		/**
		 * Supporter-only comments on the collections the settings list. Errors
		 * abort the submission, so a listed collection never lets a comment
		 * through unchecked.
		 */
		"comment:beforeCreate": {
			errorPolicy: "abort",
			handler: supporterCommentHook,
		},

		cron: {
			timeout: 15_000,
			errorPolicy: "continue",
			handler: guardAfterHook("payments cron", async (event: CronEvent, ctx: PluginContext) => {
				if (event.name === SWEEP_TASK) await sweep(ctx);
				else if (event.name === RECONCILE_TASK) await runReconcile(ctx, "nightly");
				else if (event.name === RECONCILE_NEXT_TASK) await runReconcile(ctx, "continue");
				else if (event.name === CONNECTION_TASK) await connectionFollowUp(ctx);
				else if (event.name === STATS_TASK) await runStats(ctx, "hourly");
				else if (event.name === STATS_NEXT_TASK) await runStats(ctx, "continue");
			}),
		},
	},

	routes: {
		/** Stripe webhook endpoint (signed; raw body). */
		"webhooks/stripe": {
			public: true,
			methods: ["POST"],
			request: { body: "bytes", headers: ["stripe-signature"] },
			response: "raw",
			handler: (routeCtx, ctx) =>
				stripeWebhook(routeCtx.input, routeCtx.request.headers["stripe-signature"], ctx),
		},

		/** Patreon webhook endpoint (signed; raw body). */
		"webhooks/patreon": {
			public: true,
			methods: ["POST"],
			request: { body: "bytes", headers: ["x-patreon-signature", "x-patreon-event"] },
			response: "raw",
			handler: (routeCtx, ctx) =>
				patreonWebhook(
					routeCtx.input,
					{
						signature: routeCtx.request.headers["x-patreon-signature"],
						event: routeCtx.request.headers["x-patreon-event"],
					},
					ctx,
				),
		},

		/** Ko-fi webhook endpoint (form-encoded; verified by its token; raw body). */
		"webhooks/kofi": {
			public: true,
			methods: ["POST"],
			request: { body: "bytes" },
			response: "raw",
			handler: (routeCtx, ctx) => kofiWebhook(routeCtx.input, ctx),
		},

		/** Signed-in readers: starts a Stripe Checkout for `{ tier, price? }`; returns `{ url }`. */
		"checkout/create": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => startCheckout(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: a one-off tip `{ amount, message? }` (smallest currency unit); returns `{ url }`. */
		"checkout/tip": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => startTip(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: buys a product `{ product, price? }`; returns `{ url }`. */
		"checkout/product": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => startProduct(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/**
		 * Anyone: a checkout without signing in, `{ kind: "tier" | "product" | "tip", … }`.
		 * Rate limited per client network and site-wide; Turnstile when set up.
		 */
		"checkout/guest": {
			public: true,
			methods: ["POST"],
			handler: (routeCtx, ctx) => guestCheckout(inputOf(routeCtx), routeCtx.requestMeta, ctx),
		},

		/** Signed-in readers: opens Stripe's billing portal; returns `{ url }`. */
		portal: {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => openPortal(routeCtx.user, ctx),
		},

		/** Signed-in readers: the tiers they hold and their memberships. */
		"access/me": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => myAccess(routeCtx.user, ctx),
		},

		/**
		 * Hub-only (site code calls it in-process): may `{ userId, email }` read
		 * something that needs `tier` (or `product`)? `email` must be one the
		 * reader has proven.
		 */
		"access/check": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => checkAccess(inputOf(routeCtx), ctx),
		},

		/** Signed-in readers: `{ email }` emails a link that adds the address to their account. */
		"emails/link": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => requestLink(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: `{ token }` from the link confirms the address. */
		"emails/confirm": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => confirmLink(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: `{ email }` removes a linked address or cancels a request. */
		"emails/unlink": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => unlinkEmail(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: their linked addresses and open requests. */
		"emails/list": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => listEmails(routeCtx.user, ctx),
		},

		/** Signed-in readers: `{ supporterEmails? }` sets or reads their choice of supporter emails. */
		"emails/preferences": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => emailPreferences(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/**
		 * Signed-in readers: `{ rotate? }` → their private feed token, created on
		 * first use; `rotate: true` replaces it.
		 */
		"feeds/token": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => feedToken(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Signed-in readers: deletes their private feed token. */
		"feeds/revoke": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => revokeFeedToken(routeCtx.user, ctx),
		},

		/**
		 * Hub-only (site feed endpoints call it in-process): `{ token, tier?, product? }`
		 * → `{ ok: true, userId, tiers, products, readableTiers }` while the reader
		 * has access, otherwise `{ ok: false }`.
		 */
		"feeds/verify": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => verifyFeedToken(inputOf(routeCtx), ctx),
		},

		/** Hub-only: `{ tier?, cursor? }` → holders of the tier (or higher) who didn't opt out, paged. */
		"supporters/list": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => supportersList(inputOf(routeCtx), ctx),
		},

		/** Anyone: the opt-in supporter wall (public Ko-fi donations: names and messages). */
		"supporters/wall": {
			public: true,
			methods: ["GET"],
			cacheControl: "public, max-age=300",
			handler: (routeCtx, ctx) => supporterWall(inputOf(routeCtx), ctx),
		},

		/**
		 * Hub-only: account deletion. Cancels live Stripe subscriptions, then
		 * deletes the reader's customers, grants, linked emails, preferences and
		 * feed token, and keeps their orders as anonymised totals.
		 */
		"account/purge": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => purgeAccount(inputOf(routeCtx), ctx),
		},

		/** Hub-only: what the plugin holds about a reader `{ userId, email? }`. */
		"account/export": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => exportAccount(inputOf(routeCtx), ctx),
		},

		/** Hub-only and admin: the tiers, highest first. */
		"tiers/list": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: async (_routeCtx, ctx) => ({ tiers: await allTiers(ctx) }),
		},

		/**
		 * Admin: creates or replaces a tier
		 * `{ slug, name, rank, description?, stripePrices?, patreonTiers?, kofiTiers? }`.
		 */
		"tiers/save": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => saveTier(inputOf(routeCtx), ctx),
		},

		/** Admin: deletes a tier `{ slug }`. Its prices stop giving access. */
		"tiers/delete": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => deleteTier(inputOf(routeCtx), ctx),
		},

		/** Hub-only and admin: the products. */
		"products/list": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: async (_routeCtx, ctx) => ({ products: await allProducts(ctx) }),
		},

		/** Admin: creates or replaces a product `{ slug, name, description?, stripePrices?, kofiShopItems? }`. */
		"products/save": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => saveProduct(inputOf(routeCtx), ctx),
		},

		/** Admin: deletes a product `{ slug }`. Its items stop giving access. */
		"products/delete": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => deleteProduct(inputOf(routeCtx), ctx),
		},

		/**
		 * Hub-only: the currency, tip bounds and presets, products, guest
		 * checkout and the creator's Patreon and Ko-fi pages, for support pages.
		 */
		"checkout/options": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => checkoutOptions(ctx),
		},

		/**
		 * Hub-only (pages call it in-process, cached ones too): `{ collection }` →
		 * `{ supportersOnly, tier, minRank }`, the supporter-only comment rule there
		 * as the `comment:beforeCreate` hook enforces it. Nothing about any reader.
		 */
		"comments/rule": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => commentRuleRoute(inputOf(routeCtx), ctx),
		},

		/** Admin: a reader's grants `{ userId?, email? }`, with their keys and revocations. */
		"grants/list": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => listGrants(inputOf(routeCtx), ctx),
		},

		/** Admin: `{ grant, reason? }` takes access away until cleared. */
		"grants/revoke": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => revokeGrantRoute(inputOf(routeCtx), ctx),
		},

		/**
		 * Admin: grants access by hand, `{ userId? | email?, tier? | product?, endsOn?, note? }`
		 * (`endsOn` is a `YYYY-MM-DD` day; access lasts to its end, UTC).
		 */
		"grants/manual": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => grantManually(inputOf(routeCtx), routeCtx.user, ctx),
		},

		/** Admin: `{ grant }` clears a revocation (after a refund or dispute, or an admin's). */
		"grants/clear-revocation": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => clearRevocation(inputOf(routeCtx), ctx),
		},

		/** Admin: the webhook log, newest first `{ provider?, state?, cursor? }`. */
		events: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => listEvents(inputOf(routeCtx), ctx),
		},

		/** Admin: the creator's Patreon campaigns and tiers, with their IDs. */
		"patreon/campaigns": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => listCampaigns(ctx),
		},

		/** Admin: starts the Patreon reconcile now instead of tonight (the first import). */
		"patreon/sync": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => startReconcile(ctx),
		},

		/** Admin: renews the creator's Patreon token now ("Renew now" on the overview). */
		"patreon/renew": {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => renewPatreonToken(ctx),
		},

		/** Admin: setup problems, the webhook URLs to give the providers, counts and recent events. */
		overview: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => overview(ctx),
		},

		/** Admin: the Block Kit admin pages and the dashboard widget (EmDash's admin calls it). */
		admin: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (routeCtx, ctx) => adminRoute(routeCtx, ctx),
		},
	},
};

export default plugin;
