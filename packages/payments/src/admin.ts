/**
 * Admin routes: tiers, products, grants (revoking and clearing), the webhook
 * log, the overview, and the checkout options site pages read.
 */
import type { PluginContext } from "emdash/plugin";
import { allProducts, allTiers, readerFrom, readerLedger, stores } from "./context.js";
import type { EventRecord } from "./ledger.js";
import { parseGrantKey, revokeGrant } from "./orders.js";
import type { ConnectionView } from "./patreon-auth.js";
import { patreonConnection, readReconcileState } from "./patreon-sync.js";
import { parseProductInput, parseProductSlug, productPrices } from "./products.js";
import { PATREON_WEBHOOK_EVENTS } from "./providers/patreon.js";
import { readPrice } from "./providers/stripe.js";
import {
	loadSettings,
	type PaymentsSettings,
	patreonReady,
	settingsProblems,
	stripeMode,
} from "./settings.js";
import { stripe } from "./stripe-sync.js";
import {
	parseTierInput,
	parseTierSlug,
	stripePrices,
	type Tier,
	type TierPrice,
	tierProblems,
} from "./tiers.js";
import { forgetRevocation } from "./tombstones.js";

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

/** At most this many Stripe prices are read on one save; the rest stay unread (amount unknown). */
const PRICE_READS = 12;

type PriceCheck =
	| { ok: true; prices: Record<string, TierPrice>; unread: string[]; message: string | null }
	| { ok: false; error: "unknown-price" | "not-recurring"; detail: string };

/**
 * Reads a tier's new Stripe prices (prices already read stay as they were:
 * Stripe doesn't change a price's amount): a price Stripe doesn't have, or a
 * one-time price, is refused; one that can't be read (no key, a missing
 * permission, Stripe down) is saved with its amount unknown.
 */
async function checkPrices(
	ctx: PluginContext,
	settings: PaymentsSettings,
	ids: string[],
	known: Record<string, TierPrice>,
): Promise<PriceCheck> {
	const prices: Record<string, TierPrice> = {};
	for (const id of ids) if (known[id]) prices[id] = known[id];
	const missing = ids.filter((id) => !known[id]);
	const reading = missing.slice(0, PRICE_READS);
	const unread = missing.slice(PRICE_READS);
	const client = stripe(ctx, settings);
	if (!client || reading.length === 0) {
		return {
			ok: true,
			prices,
			unread: missing,
			message: missing.length > 0 && !client ? "no Stripe API key" : null,
		};
	}
	let message: string | null = null;
	const results = await Promise.all(reading.map((id) => client.getPrice(id)));
	for (const [index, result] of results.entries()) {
		const id = reading[index] as string;
		if (!result.ok) {
			if (result.status === 404 || result.code === "resource_missing") {
				return { ok: false, error: "unknown-price", detail: id };
			}
			unread.push(id);
			message ??= result.message;
			continue;
		}
		const price = readPrice(result.data);
		if (!price) {
			unread.push(id);
			continue;
		}
		if (price.type !== "recurring") return { ok: false, error: "not-recurring", detail: id };
		prices[id] = {
			amount: price.amount,
			currency: price.currency,
			interval: price.interval,
			intervalCount: price.intervalCount,
		};
	}
	return { ok: true, prices, unread, message };
}

/**
 * Creates or replaces a tier. Its new Stripe prices are read from Stripe, to
 * refuse unknown and one-time prices and keep the amounts for the revenue
 * figures; `warning: "prices-unread"` lists the ones Stripe couldn't answer.
 */
export async function saveTier(input: Record<string, unknown>, ctx: PluginContext) {
	const [tiers, products, settings] = await Promise.all([
		allTiers(ctx),
		allProducts(ctx),
		loadSettings(ctx.settings),
	]);
	const parsed = parseTierInput(input, tiers, new Date(), products);
	if (!parsed.ok) return parsed;
	const previous = tiers.find((tier) => tier.slug === parsed.tier.slug);
	const checked = await checkPrices(
		ctx,
		settings,
		stripePrices(parsed.tier),
		previous?.prices ?? {},
	);
	if (!checked.ok) return checked;
	const { slug, ...data } = parsed.tier;
	const tier: Tier = { slug, ...data, prices: checked.prices };
	await stores(ctx).tiers.put(slug, tier);
	return checked.unread.length > 0
		? {
				ok: true,
				tier,
				warning: "prices-unread",
				unread: checked.unread,
				message: checked.message,
			}
		: { ok: true, tier };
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

/**
 * Hub-only: what a support page needs to offer tips, purchases and guest
 * checkout, and the creator's pages elsewhere.
 */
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
		// The creator's public pages elsewhere, for "Join on Patreon" links.
		links: { patreon: settings.patreonPageUrl, kofi: settings.kofiPageUrl },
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
	const ledger = await readerLedger(ctx, reader, { grants: "all" });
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

/**
 * Admin: `{ grant }` clears a revocation; the grant's own validity applies
 * again. A revocation remembered from a deleted account (a tombstone) is
 * forgotten too, so it isn't applied again.
 */
export async function clearRevocation(input: Record<string, unknown>, ctx: PluginContext) {
	const key = parseGrantKey(input.grant);
	if (!key) return { ok: false, error: "invalid-grant" };
	const { grants, tombstones } = stores(ctx);
	const updated = await grants.updateIf(key, {
		where: {},
		set: { revokedReason: null, revokedAt: null, updatedAt: new Date().toISOString() },
	});
	if (!updated.applied) return { ok: false, error: "not-found" };
	await forgetRevocation(tombstones, key);
	return { ok: true };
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

const PROVIDERS = new Set(["stripe", "patreon", "kofi"]);
const EVENT_STATES = new Set(["received", "applied", "ignored"]);

/** The webhook log, newest first: `{ provider?, state?, cursor? }`. */
export async function listEvents(input: Record<string, unknown>, ctx: PluginContext) {
	const where: Record<string, string> = {};
	if (typeof input.provider === "string" && PROVIDERS.has(input.provider)) {
		where.provider = input.provider;
	}
	if (typeof input.state === "string" && EVENT_STATES.has(input.state)) where.state = input.state;
	const page = await stores(ctx).events.query({
		...(Object.keys(where).length > 0 ? { where } : {}),
		...(typeof input.cursor === "string" && input.cursor !== "" ? { cursor: input.cursor } : {}),
		orderBy: { receivedAt: "desc" },
		limit: 50,
	});
	return { events: page.items.map(eventView), cursor: page.hasMore ? (page.cursor ?? null) : null };
}

/** "2026-12-05 14:03 UTC"; the ISO time when it doesn't parse. */
function stampOf(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime())
		? iso
		: `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What the overview warns about the Patreon connection. */
export function connectionProblems(view: ConnectionView): string[] {
	const problems: string[] = [];
	const broken = view.broken;
	if (view.state === "needs_reconnect") {
		problems.push(
			`Patreon needs reconnecting: ${view.lastError ?? "Patreon refused to renew the access token."}`,
		);
	} else if (broken && !broken.fixedAt) {
		problems.push(
			`Patreon refuses the access token${broken.cause === "refused" ? ", so the nightly check can't read your members" : ""} (since ${stampOf(broken.since)}). Paste the client's current Creator's Access Token${view.renews ? " and Creator's Refresh Token" : ""} into the settings, then press Check patrons now.`,
		);
	} else if (view.lastError) {
		problems.push(`Renewing the Patreon access token failed: ${view.lastError}`);
	}
	if (broken?.holding && broken.holdUntil) {
		problems.push(
			broken.fixedAt
				? `Patreon works again. Patreon supporters keep the access they had until the check under way finishes (at the latest ${stampOf(broken.holdUntil)}).`
				: `While it's broken, Patreon supporters keep the access they had on ${stampOf(broken.since)}, until ${stampOf(broken.holdUntil)} at the latest.`,
		);
	}
	return problems;
}

export async function overview(ctx: PluginContext) {
	const entries = await ctx.settings.list();
	const settings = await loadSettings({ list: async () => entries });
	const { events, customers, grants, orders } = stores(ctx);
	const now = new Date();
	const [tiers, recent, pending, customerCount, activeCount, orderCount, reconcile, connection] =
		await Promise.all([
			allTiers(ctx),
			events.query({ orderBy: { receivedAt: "desc" }, limit: 10 }),
			events.query({ where: { state: "received" }, orderBy: { receivedAt: "desc" }, limit: 20 }),
			customers.count(),
			grants.count({ status: "active", validUntil: { gt: now.toISOString() } }),
			orders.count(),
			readReconcileState(ctx),
			patreonConnection(ctx, settings),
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
	problems.push(...connectionProblems(connection));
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
			/** The token's renewal state and a broken connection's hold (never a token or a secret). */
			connection,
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
		/** Deliveries that failed and wait for the provider's retry, newest first. */
		failedEvents: failing.map(eventView),
	};
}
