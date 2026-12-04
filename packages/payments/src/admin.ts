/**
 * Admin routes: tiers, products, grants (revoking and clearing), the webhook
 * log, the overview, and the checkout options site pages read.
 */
import type { PluginContext } from "emdash/plugin";
import { allProducts, allTiers, readerFrom, readerLedger, stores } from "./context.js";
import type { EventRecord } from "./ledger.js";
import { parseGrantKey, revokeGrant } from "./orders.js";
import { readReconcileState } from "./patreon-sync.js";
import { parseProductInput, parseProductSlug, productPrices } from "./products.js";
import { PATREON_WEBHOOK_EVENTS } from "./providers/patreon.js";
import { loadSettings, patreonReady, settingsProblems, stripeMode } from "./settings.js";
import { parseTierInput, parseTierSlug, tierProblems } from "./tiers.js";

/** Events to send to the Stripe webhook endpoint (shown in the overview and README). */
export const STRIPE_WEBHOOK_EVENTS = [
	"checkout.session.completed",
	"checkout.session.async_payment_succeeded",
	"customer.subscription.created",
	"customer.subscription.updated",
	"customer.subscription.deleted",
	"customer.subscription.paused",
	"customer.subscription.resumed",
	"invoice.paid",
	"invoice.payment_failed",
	"customer.updated",
	"charge.refunded",
	"charge.dispute.created",
];

// ---------------------------------------------------------------------------
// Tiers and products

export async function saveTier(input: Record<string, unknown>, ctx: PluginContext) {
	const [tiers, products] = await Promise.all([allTiers(ctx), allProducts(ctx)]);
	const parsed = parseTierInput(input, tiers, new Date(), products);
	if (!parsed.ok) return parsed;
	const { slug, ...data } = parsed.tier;
	await stores(ctx).tiers.put(slug, { slug, ...data });
	return { ok: true, tier: parsed.tier };
}

export async function deleteTier(input: Record<string, unknown>, ctx: PluginContext) {
	const slug = parseTierSlug(input.slug);
	if (!slug) return { ok: false, error: "invalid-slug" };
	const deleted = await stores(ctx).tiers.deleteMany([slug]);
	return { ok: true, deleted };
}

export async function saveProduct(input: Record<string, unknown>, ctx: PluginContext) {
	const [products, tiers] = await Promise.all([allProducts(ctx), allTiers(ctx)]);
	const parsed = parseProductInput(input, products, tiers, new Date());
	if (!parsed.ok) return parsed;
	await stores(ctx).products.put(parsed.product.slug, parsed.product);
	return { ok: true, product: parsed.product };
}

export async function deleteProduct(input: Record<string, unknown>, ctx: PluginContext) {
	const slug = parseProductSlug(input.slug);
	if (!slug) return { ok: false, error: "invalid-slug" };
	const deleted = await stores(ctx).products.deleteMany([slug]);
	return { ok: true, deleted };
}

/** Hub-only: what a support page needs to offer tips, purchases and guest checkout. */
export async function checkoutOptions(ctx: PluginContext) {
	const [settings, products] = await Promise.all([loadSettings(ctx.settings), allProducts(ctx)]);
	return {
		stripe: settings.stripeSecretKey !== null,
		currency: settings.currency,
		tip: { min: settings.tipMin, max: settings.tipMax, presets: settings.tipPresets },
		guest: {
			enabled: settings.guestCheckoutsPerHour > 0,
			turnstile: settings.turnstileSecretKey !== null,
		},
		products: products.map((product) => ({
			slug: product.slug,
			name: product.name,
			description: product.description,
			stripePrices: productPrices(product),
		})),
	};
}

// ---------------------------------------------------------------------------
// Grants

/** Admin: a reader's grants `{ userId?, email? }`, with their keys and revocations. */
export async function listGrants(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId && !reader.email) return { ok: false, error: "no-reader" };
	const ledger = await readerLedger(ctx, reader);
	return {
		ok: true,
		grants: ledger.grants.map((grant) => ({
			grant: `${grant.provider}:${grant.sourceId}`,
			kind: grant.kind,
			refs: grant.refs,
			status: grant.status,
			providerStatus: grant.providerStatus,
			validUntil: grant.validUntil,
			revokedReason: grant.revokedReason ?? null,
			revokedAt: grant.revokedAt ?? null,
		})),
	};
}

/** Admin: `{ grant, reason? }` takes access away (for example after a refund made outside Stripe). */
export async function revokeGrantRoute(input: Record<string, unknown>, ctx: PluginContext) {
	const key = parseGrantKey(input.grant);
	if (!key) return { ok: false, error: "invalid-grant" };
	const reason =
		typeof input.reason === "string" && input.reason.trim() !== ""
			? input.reason.trim().slice(0, 100)
			: "revoked by an admin";
	const result = await revokeGrant(stores(ctx).grants, key, reason, new Date());
	return result === "missing" ? { ok: false, error: "not-found" } : { ok: true, reason };
}

/** Admin: `{ grant }` clears a revocation; the grant's own validity applies again. */
export async function clearRevocation(input: Record<string, unknown>, ctx: PluginContext) {
	const key = parseGrantKey(input.grant);
	if (!key) return { ok: false, error: "invalid-grant" };
	const updated = await stores(ctx).grants.updateIf(key, {
		where: {},
		set: { revokedReason: null, revokedAt: null, updatedAt: new Date().toISOString() },
	});
	return updated.applied ? { ok: true } : { ok: false, error: "not-found" };
}

// ---------------------------------------------------------------------------
// Webhook log and overview

export function eventView(item: { id: string; data: EventRecord }) {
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

export async function listEvents(input: Record<string, unknown>, ctx: PluginContext) {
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

export async function overview(ctx: PluginContext) {
	const entries = await ctx.settings.list();
	const settings = await loadSettings({ list: async () => entries });
	const { events, customers, grants, orders } = stores(ctx);
	const now = new Date();
	const [tiers, recent, pending, customerCount, activeCount, orderCount, reconcile] =
		await Promise.all([
			allTiers(ctx),
			events.query({ orderBy: { receivedAt: "desc" }, limit: 10 }),
			events.query({ where: { state: "received" }, orderBy: { receivedAt: "desc" }, limit: 20 }),
			customers.count(),
			grants.count({ status: "active", validUntil: { gt: now.toISOString() } }),
			orders.count(),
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
		kofi: {
			configured: settings.kofiVerificationToken !== null,
			webhookUrl: route("webhooks/kofi"),
		},
		problems,
		counts: {
			tiers: tiers.length,
			customers: customerCount,
			activeMemberships: activeCount,
			orders: orderCount,
		},
		tiers,
		recentEvents: recent.items.map(eventView),
	};
}
