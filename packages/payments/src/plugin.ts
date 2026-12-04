import { guardAfterHook, pruneExpired, withinLimit } from "@matterandmotion/emdash-plugin-toolkit";
import type { CronEvent, PluginContext, SandboxedPlugin } from "emdash/plugin";
import { decideAccess, heldTiers, isActive, tiersOf } from "./access.js";
import {
	absoluteUrl,
	allTiers,
	errorMessage,
	isRecord,
	type ReaderLedger,
	readerFrom,
	readerLedger,
	stores,
	text,
} from "./context.js";
import {
	accountEmails,
	confirmLink,
	listEmails,
	pruneLinkRequests,
	requestLink,
	unlinkEmail,
} from "./emails.js";
import {
	customerChanges,
	customerKey,
	type EventRecord,
	eventKey,
	failEvent,
	finishEvent,
	type Grant,
	grantKey,
	mergeDocument,
	normalizeEmail,
	recordEvent,
	writeGrant,
} from "./ledger.js";
import {
	listCampaigns,
	patreonWebhook,
	RECONCILE_NEXT_TASK,
	RECONCILE_SCHEDULE,
	RECONCILE_TASK,
	readReconcileState,
	runReconcile,
	startReconcile,
} from "./patreon-sync.js";
import { PATREON_WEBHOOK_EVENTS } from "./providers/patreon.js";
import {
	isCustomerId,
	isSubscriptionId,
	readStripeEvent,
	readSubscription,
	type StripeClient,
	type StripeEvent,
	stripeAction,
	stripeClient,
	subscriptionAccess,
	verifyStripeSignature,
} from "./providers/stripe.js";
import {
	loadSettings,
	type PaymentsSettings,
	patreonReady,
	settingsProblems,
	stripeMode,
} from "./settings.js";
import { parseTierInput, parseTierSlug, stripePrices, type Tier, tierProblems } from "./tiers.js";

/** The hourly housekeeping task. */
const SWEEP_TASK = "sweep";
/** Webhook events are kept this long for the admin log. */
const EVENT_RETENTION_MS = 90 * 86_400_000;
/** Grants the sweep closes per run (one bridge call each; sandboxes allow 30). */
const SWEEP_GRANTS = 15;
/** Stripe calls (checkouts, portal sessions) one reader may start per hour. */
const STRIPE_CALLS_PER_HOUR = 20;

/** Events to send to the webhook endpoint (shown in the overview and README). */
export const STRIPE_WEBHOOK_EVENTS = [
	"checkout.session.completed",
	"customer.subscription.created",
	"customer.subscription.updated",
	"customer.subscription.deleted",
	"customer.subscription.paused",
	"customer.subscription.resumed",
	"invoice.paid",
	"invoice.payment_failed",
	"customer.updated",
];

function stripe(ctx: PluginContext, settings: PaymentsSettings): StripeClient | null {
	if (!settings.stripeSecretKey || !ctx.http) return null;
	return stripeClient(ctx.http, settings.stripeSecretKey);
}

// ---------------------------------------------------------------------------
// A reader's ledger

/** The reader's Stripe customer ID: the one linked to them, else one with their email. */
function stripeCustomerOf(ledger: ReaderLedger, userId: string | null): string | null {
	const stripeCustomers = ledger.customers.filter((c) => c.data.provider === "stripe");
	const linked = stripeCustomers.find((c) => userId !== null && c.data.userId === userId);
	return (linked ?? stripeCustomers[0])?.data.providerId ?? null;
}

// ---------------------------------------------------------------------------
// Webhooks

type Outcome = { state: "applied" | "ignored"; object: string | null; note: string };

/** Re-reads a subscription from Stripe and writes its customer and grant. */
async function syncSubscription(
	ctx: PluginContext,
	settings: PaymentsSettings,
	subscriptionId: string,
	userHint: string | null,
	now: Date,
): Promise<Outcome> {
	const client = stripe(ctx, settings);
	if (!client) throw new Error("No Stripe API key, so the subscription can't be read.");
	const fetched = await client.getSubscription(subscriptionId);
	if (!fetched.ok) throw new Error(`Stripe: ${fetched.message}`);
	const readAt = Date.now();
	const subscription = readSubscription(fetched.data);
	if (!subscription || !isCustomerId(subscription.customerId)) {
		return { state: "ignored", object: subscriptionId, note: "Unreadable subscription." };
	}
	const { customers, grants } = stores(ctx);
	const customer = customerKey("stripe", subscription.customerId);
	const stamp = now.toISOString();
	const changes = customerChanges(
		{ email: subscription.customerEmail, userId: userHint ?? subscription.userId },
		now,
	);
	await mergeDocument(
		customers,
		customer,
		{
			provider: "stripe",
			providerId: subscription.customerId,
			email: null,
			userId: null,
			createdAt: stamp,
			updatedAt: stamp,
		},
		changes,
	);
	const access = subscriptionAccess(subscription, { graceDays: settings.graceDays, now });
	const written = await writeGrant(grants, grantKey("stripe", subscription.id), {
		provider: "stripe",
		kind: "subscription",
		sourceId: subscription.id,
		customer,
		refs: subscription.priceIds.map((price) => `stripe:${price}`),
		status: access.status,
		providerStatus: subscription.status,
		validUntil: access.validUntil,
		periodEnd:
			subscription.periodEnd === null ? null : new Date(subscription.periodEnd).toISOString(),
		cancelAtPeriodEnd: subscription.cancelAtPeriodEnd || subscription.cancelAt !== null,
		sourceUpdatedAt: readAt,
		createdAt: stamp,
		updatedAt: stamp,
	});
	const note =
		written === "stale"
			? "A newer state was already recorded."
			: `${subscription.status}: access ${access.status === "active" ? `until ${access.validUntil}` : "ended"}.`;
	return { state: "applied", object: subscription.id, note };
}

async function applyStripeEvent(
	ctx: PluginContext,
	settings: PaymentsSettings,
	event: StripeEvent,
	now: Date,
): Promise<Outcome> {
	const action = stripeAction(event);
	const { customers } = stores(ctx);
	switch (action.kind) {
		case "ignore":
			return { state: "ignored", object: null, note: action.note };
		case "customer": {
			const updated = await customers.updateIf(customerKey("stripe", action.customerId), {
				where: {},
				set: customerChanges({ email: action.email }, now),
			});
			return updated.applied
				? { state: "applied", object: action.customerId, note: "Customer details updated." }
				: { state: "ignored", object: action.customerId, note: "Not a supporter's customer." };
		}
		case "checkout": {
			const stamp = now.toISOString();
			await mergeDocument(
				customers,
				customerKey("stripe", action.customerId),
				{
					provider: "stripe",
					providerId: action.customerId,
					email: null,
					userId: null,
					createdAt: stamp,
					updatedAt: stamp,
				},
				customerChanges({ email: action.email, userId: action.userId }, now),
			);
			if (action.subscriptionId) {
				return syncSubscription(ctx, settings, action.subscriptionId, action.userId, now);
			}
			return { state: "applied", object: action.customerId, note: "Customer linked." };
		}
		case "subscription":
			return syncSubscription(ctx, settings, action.subscriptionId, null, now);
	}
}

async function stripeWebhook(input: unknown, signature: string | undefined, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.stripeWebhookSecret) return text(503, "Stripe isn't set up on this site.");
	const body = input instanceof Uint8Array ? input : new Uint8Array();
	const valid = await verifyStripeSignature(settings.stripeWebhookSecret, signature, body);
	if (!valid) return text(400, "Invalid signature.");

	let event: StripeEvent | null = null;
	try {
		event = readStripeEvent(JSON.parse(new TextDecoder().decode(body)));
	} catch {
		event = null;
	}
	if (!event) return text(400, "Not a Stripe event.");

	const { events } = stores(ctx);
	const key = eventKey("stripe", event.id);
	const now = new Date();
	const seen = await recordEvent(events, key, {
		provider: "stripe",
		eventId: event.id,
		type: event.type,
		state: "received",
		receivedAt: now.toISOString(),
		appliedAt: null,
		attempts: 1,
		object: null,
		note: null,
		lastError: null,
	});
	if (seen === "done") return text(200, "Already handled.");

	try {
		const outcome = await applyStripeEvent(ctx, settings, event, now);
		await finishEvent(events, key, outcome.state, outcome, new Date());
		return text(200, outcome.state === "applied" ? "Applied." : "Ignored.");
	} catch (error) {
		const message = errorMessage(error);
		ctx.log.error(`Stripe event ${event.id} (${event.type}) failed: ${message}`);
		try {
			await failEvent(events, key, message);
		} catch {
			// The delivery is retried either way.
		}
		return text(500, "Couldn't apply the event; Stripe will retry.");
	}
}

// ---------------------------------------------------------------------------
// Readers

type RouteUser = { id: string; email: string } | undefined;

async function startCheckout(input: Record<string, unknown>, user: RouteUser, ctx: PluginContext) {
	if (!user) return { ok: false, error: "sign-in" };
	const settings = await loadSettings(ctx.settings);
	const client = stripe(ctx, settings);
	if (!client) return { ok: false, error: "not-configured" };
	const slug = parseTierSlug(input.tier);
	const { tiers, limits } = stores(ctx);
	const tier = slug ? await tiers.get(slug) : null;
	if (!slug || !tier) return { ok: false, error: "unknown-tier" };
	const prices = stripePrices(tier);
	const price =
		typeof input.price === "string"
			? prices.includes(input.price)
				? input.price
				: null
			: prices[0];
	if (!price) return { ok: false, error: "no-price" };
	if (!(await withinLimit(limits, `stripe:${user.id}`, STRIPE_CALLS_PER_HOUR))) {
		return { ok: false, error: "rate-limited" };
	}

	const email = normalizeEmail(user.email);
	const ledger = await readerLedger(ctx, { userId: user.id, email });
	const now = new Date();
	if (ledger.grants.some((grant) => grant.provider === "stripe" && isActive(grant, now))) {
		// Changing tiers happens in the billing portal, so nobody pays twice.
		return { ok: false, error: "already-subscribed" };
	}
	const session = await client.createCheckoutSession({
		priceId: price,
		userId: user.id,
		tier: slug,
		successUrl: absoluteUrl(ctx, settings.successPath),
		cancelUrl: absoluteUrl(ctx, settings.cancelPath),
		customerId: stripeCustomerOf(ledger, user.id),
		email,
	});
	if (!session.ok) {
		ctx.log.error(`Stripe checkout failed: ${session.message}`);
		return { ok: false, error: "stripe-error" };
	}
	return { ok: true, url: session.data.url };
}

async function openPortal(user: RouteUser, ctx: PluginContext) {
	if (!user) return { ok: false, error: "sign-in" };
	const settings = await loadSettings(ctx.settings);
	const client = stripe(ctx, settings);
	if (!client) return { ok: false, error: "not-configured" };
	const ledger = await readerLedger(ctx, {
		userId: user.id,
		email: normalizeEmail(user.email),
	});
	const customerId = stripeCustomerOf(ledger, user.id);
	if (!customerId) return { ok: false, error: "no-customer" };
	if (!(await withinLimit(stores(ctx).limits, `stripe:${user.id}`, STRIPE_CALLS_PER_HOUR))) {
		return { ok: false, error: "rate-limited" };
	}
	const session = await client.createPortalSession(
		customerId,
		absoluteUrl(ctx, settings.portalReturnPath),
	);
	if (!session.ok) {
		ctx.log.error(`Stripe billing portal failed: ${session.message}`);
		return { ok: false, error: "stripe-error" };
	}
	return { ok: true, url: session.data.url };
}

/** Provider statuses of memberships that renew by themselves. */
const RENEWING_STATUSES = new Set(["active", "trialing", "active_patron"]);

/** A grant as the reader sees it. */
function membershipView(grant: Grant, tiers: readonly Tier[], now: Date) {
	const active = isActive(grant, now);
	return {
		provider: grant.provider,
		tiers: tiersOf(grant, tiers).map((tier) => ({ slug: tier.slug, name: tier.name })),
		active,
		status: grant.providerStatus,
		/** Access ends then (or is renewed before it). */
		validUntil: grant.validUntil,
		periodEnd: grant.periodEnd,
		renews:
			active &&
			!grant.cancelAtPeriodEnd &&
			RENEWING_STATUSES.has(grant.providerStatus) &&
			grant.periodEnd !== null,
	};
}

async function myAccess(user: RouteUser, ctx: PluginContext) {
	if (!user) return { signedIn: false, tiers: [], memberships: [], canManage: false };
	const now = new Date();
	const [ledger, tiers] = await Promise.all([
		readerLedger(ctx, { userId: user.id, email: normalizeEmail(user.email) }),
		allTiers(ctx),
	]);
	const memberships = ledger.grants
		.map((grant) => membershipView(grant, tiers, now))
		.sort(
			(a, b) =>
				Number(b.active) - Number(a.active) ||
				(b.validUntil ?? "").localeCompare(a.validUntil ?? ""),
		)
		.slice(0, 20);
	return {
		signedIn: true,
		tiers: heldTiers(ledger.grants, tiers, now).map(({ slug, name, rank }) => ({
			slug,
			name,
			rank,
		})),
		memberships,
		canManage: stripeCustomerOf(ledger, user.id) !== null,
	};
}

async function checkAccess(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	const anyTier = input.tier === undefined || input.tier === null || input.tier === "";
	const required = anyTier ? null : parseTierSlug(input.tier);
	if (!anyTier && !required) return { allowed: false, reason: "unknown-tier", tiers: [] };
	if (!reader.userId && !reader.email) return { allowed: false, reason: "no-tier", tiers: [] };
	const [ledger, tiers] = await Promise.all([readerLedger(ctx, reader), allTiers(ctx)]);
	return decideAccess(ledger.grants, tiers, required, new Date());
}

/**
 * Account deletion: cancels the reader's live Stripe subscriptions, then
 * deletes their customers, grants and linked emails. Nothing is deleted if a
 * cancellation fails, so the caller can retry. Patreon pledges aren't
 * touched: patrons manage them on Patreon.
 */
async function purgeAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId) return { ok: false, error: "no-user" };
	const ledger = await readerLedger(ctx, reader);
	const live = ledger.grants.filter(
		(grant) =>
			grant.provider === "stripe" &&
			isSubscriptionId(grant.sourceId) &&
			!["canceled", "incomplete_expired"].includes(grant.providerStatus),
	);
	let cancelled = 0;
	if (live.length > 0) {
		const client = stripe(ctx, await loadSettings(ctx.settings));
		if (!client) return { ok: false, error: "not-configured" };
		for (const grant of live) {
			const result = await client.cancelSubscription(grant.sourceId);
			// Already cancelled (or gone) counts as done.
			if (!result.ok && result.status !== 404 && result.code !== "resource_missing") {
				ctx.log.error(`Couldn't cancel ${grant.sourceId}: ${result.message}`);
				return { ok: false, error: "stripe-error", cancelled };
			}
			cancelled++;
		}
	}
	const { customers, grants, linkedEmails } = stores(ctx);
	const emails = await accountEmails(ctx, reader.userId);
	const grantIds = ledger.grants.map((grant) => grantKey(grant.provider, grant.sourceId));
	const deletedGrants = grantIds.length > 0 ? await grants.deleteMany(grantIds) : 0;
	const customerIds = ledger.customers.map((customer) => customer.id);
	const deletedCustomers = customerIds.length > 0 ? await customers.deleteMany(customerIds) : 0;
	const emailIds = [...new Set([...emails.confirmed, ...emails.pending].map((item) => item.id))];
	const deletedEmails = emailIds.length > 0 ? await linkedEmails.deleteMany(emailIds) : 0;
	return {
		ok: true,
		cancelled,
		deleted: { customers: deletedCustomers, grants: deletedGrants, linked_emails: deletedEmails },
	};
}

/**
 * Account export: what the plugin holds about the reader (customers, grants
 * and linked emails), without provider secrets or link tokens.
 */
async function exportAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId) return { ok: false, error: "no-user" };
	const [ledger, emails] = await Promise.all([
		readerLedger(ctx, reader),
		accountEmails(ctx, reader.userId),
	]);
	return {
		ok: true,
		data: {
			customers: ledger.customers.map(({ data }) => ({
				provider: data.provider,
				customerId: data.providerId,
				email: data.email,
				linkedToAccount: data.userId === reader.userId,
				createdAt: data.createdAt,
				updatedAt: data.updatedAt,
			})),
			memberships: ledger.grants.map((grant) => ({
				provider: grant.provider,
				id: grant.sourceId,
				refs: grant.refs,
				status: grant.status,
				providerStatus: grant.providerStatus,
				validUntil: grant.validUntil,
				periodEnd: grant.periodEnd,
				createdAt: grant.createdAt,
				updatedAt: grant.updatedAt,
			})),
			linkedEmails: [
				...emails.confirmed.map(({ data }) => ({
					email: data.email,
					status: data.status,
					requestedAt: data.requestedAt,
					confirmedAt: data.confirmedAt,
				})),
				...emails.pending.map(({ data }) => ({
					email: data.email,
					status: data.status,
					requestedAt: data.requestedAt,
					confirmedAt: data.confirmedAt,
				})),
			],
		},
	};
}

// ---------------------------------------------------------------------------
// Admin

async function saveTier(input: Record<string, unknown>, ctx: PluginContext) {
	const parsed = parseTierInput(input, await allTiers(ctx), new Date());
	if (!parsed.ok) return parsed;
	const { slug, ...data } = parsed.tier;
	await stores(ctx).tiers.put(slug, { slug, ...data });
	return { ok: true, tier: parsed.tier };
}

async function deleteTier(input: Record<string, unknown>, ctx: PluginContext) {
	const slug = parseTierSlug(input.slug);
	if (!slug) return { ok: false, error: "invalid-slug" };
	const deleted = await stores(ctx).tiers.deleteMany([slug]);
	return { ok: true, deleted };
}

function eventView(item: { id: string; data: EventRecord }) {
	const {
		provider,
		eventId,
		type,
		state,
		receivedAt,
		appliedAt,
		attempts,
		object,
		note,
		lastError,
	} = item.data;
	return {
		provider,
		eventId,
		type,
		state,
		receivedAt,
		appliedAt,
		attempts,
		object,
		note,
		lastError,
	};
}

async function listEvents(input: Record<string, unknown>, ctx: PluginContext) {
	const state =
		input.state === "received" || input.state === "applied" || input.state === "ignored"
			? input.state
			: undefined;
	const page = await stores(ctx).events.query({
		...(state ? { where: { state } } : {}),
		...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}),
		orderBy: { receivedAt: "desc" },
		limit: 50,
	});
	return { events: page.items.map(eventView), cursor: page.hasMore ? page.cursor : null };
}

async function overview(ctx: PluginContext) {
	const entries = await ctx.settings.list();
	const settings = await loadSettings({ list: async () => entries });
	const { events, customers, grants } = stores(ctx);
	const now = new Date();
	const [tiers, recent, pending, customerCount, activeCount, reconcile] = await Promise.all([
		allTiers(ctx),
		events.query({ orderBy: { receivedAt: "desc" }, limit: 10 }),
		events.query({ where: { state: "received" }, orderBy: { receivedAt: "desc" }, limit: 20 }),
		customers.count(),
		grants.count({ status: "active", validUntil: { gt: now.toISOString() } }),
		readReconcileState(ctx),
	]);
	const failing = pending.items.filter((item) => item.data.lastError);
	const problems = [...settingsProblems(entries), ...tierProblems(tiers)];
	if (failing.length > 0) {
		problems.push(
			`${failing.length} webhook ${failing.length === 1 ? "event hasn't" : "events haven't"} applied yet; the provider retries them. Latest error: ${failing[0]?.data.lastError}`,
		);
	}
	if (patreonReady(settings) && reconcile.lastRun?.error) {
		problems.push(`The nightly Patreon check stopped: ${reconcile.lastRun.error}`);
	}
	const route = (path: string) => ctx.url(`/_emdash/api/plugins/${ctx.plugin.id}/${path}`);
	return {
		mode: stripeMode(settings.stripeSecretKey),
		webhookUrl: route("webhooks/stripe"),
		webhookEvents: STRIPE_WEBHOOK_EVENTS,
		patreon: {
			configured: patreonReady(settings),
			campaignId: settings.patreonCampaignId,
			webhookUrl: route("webhooks/patreon"),
			webhookEvents: PATREON_WEBHOOK_EVENTS,
			reconcile,
		},
		problems,
		counts: { tiers: tiers.length, customers: customerCount, activeMemberships: activeCount },
		tiers,
		recentEvents: recent.items.map(eventView),
	};
}

// ---------------------------------------------------------------------------
// Housekeeping

async function sweep(ctx: PluginContext) {
	const { events, grants, limits } = stores(ctx);
	const now = new Date();
	const stamp = now.toISOString();
	// Grants past their end: mark them ended (access checks already ignore them).
	const ended = await grants.query({
		where: { status: "active", validUntil: { lt: stamp } },
		limit: SWEEP_GRANTS,
	});
	for (const item of ended.items) {
		await grants.updateIf(item.id, {
			where: { status: "active", validUntil: { lt: stamp } },
			set: { status: "ended", updatedAt: stamp },
		});
	}
	const cutoff = new Date(now.getTime() - EVENT_RETENTION_MS).toISOString();
	const old = await events.query({ where: { receivedAt: { lt: cutoff } }, limit: 100 });
	if (old.items.length > 0) await events.deleteMany(old.items.map((item) => item.id));
	await pruneExpired(limits, now.getTime());
	await pruneLinkRequests(ctx, now);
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
			}),
		},

		cron: {
			timeout: 15_000,
			errorPolicy: "continue",
			handler: guardAfterHook("payments cron", async (event: CronEvent, ctx: PluginContext) => {
				if (event.name === SWEEP_TASK) await sweep(ctx);
				else if (event.name === RECONCILE_TASK) await runReconcile(ctx, "nightly");
				else if (event.name === RECONCILE_NEXT_TASK) await runReconcile(ctx, "continue");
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

		/** Signed-in readers: starts a Stripe Checkout for `{ tier, price? }`; returns `{ url }`. */
		"checkout/create": {
			permission: "content:read",
			methods: ["POST"],
			handler: (routeCtx, ctx) => startCheckout(inputOf(routeCtx), routeCtx.user, ctx),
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
		 * something that needs `tier`? `email` must be one the reader has proven.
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

		/**
		 * Hub-only: account deletion. Cancels live Stripe subscriptions, then
		 * deletes the reader's customers, grants and linked emails.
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
		 * `{ slug, name, rank, description?, stripePrices?, patreonTiers? }`.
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

		/** Admin: the webhook log, newest first `{ state?, cursor? }`. */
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

		/** Admin: setup problems, the webhook URLs to give the providers, counts and recent events. */
		overview: {
			permission: "plugins:manage",
			methods: ["POST"],
			handler: (_routeCtx, ctx) => overview(ctx),
		},
	},
};

export default plugin;
