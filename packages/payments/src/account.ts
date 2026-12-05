/**
 * A reader's view of their support (`access/me`), the site's access check
 * (`access/check`), and the purge-target routes (`account/export`,
 * `account/purge`).
 */
import type { PluginContext } from "emdash/plugin";
import {
	decideAccess,
	decideProduct,
	heldProducts,
	heldTiers,
	isActive,
	tiersOf,
} from "./access.js";
import { type RouteUser, stripeCustomerOf } from "./checkout.js";
import {
	allProducts,
	allTiers,
	type ReaderLedger,
	readerFrom,
	readerLedger,
	stores,
} from "./context.js";
import { accountEmails } from "./emails.js";
import { type Grant, grantKey, normalizeEmail, type Order } from "./ledger.js";
import { NO_END } from "./manual.js";
import { anonymisedOrder, anonymousKey, orderView } from "./orders.js";
import { parseProductSlug } from "./products.js";
import { isSubscriptionId } from "./providers/stripe.js";
import { loadSettings } from "./settings.js";
import { stripe } from "./stripe-sync.js";
import { parseTierSlug, type Tier } from "./tiers.js";

/** Orders read for one reader. */
const MAX_ORDERS = 100;

/** Provider statuses of memberships that renew by themselves. */
const RENEWING_STATUSES = new Set(["active", "trialing", "active_patron"]);

/** When a grant's access ends; null when it never does (manual grants store a far-off end). */
function endOf(grant: Grant): string | null {
	return grant.validUntil === NO_END ? null : grant.validUntil;
}

/** A grant as the reader sees it. */
function membershipView(grant: Grant, tiers: readonly Tier[], now: Date) {
	const active = isActive(grant, now);
	return {
		provider: grant.provider,
		tiers: tiersOf(grant, tiers).map((tier) => ({ slug: tier.slug, name: tier.name })),
		active,
		status: grant.providerStatus,
		/** Access ends then (or is renewed before it); null never ends. */
		validUntil: endOf(grant),
		periodEnd: grant.periodEnd,
		renews:
			active &&
			!grant.cancelAtPeriodEnd &&
			RENEWING_STATUSES.has(grant.providerStatus) &&
			grant.periodEnd !== null,
	};
}

export async function myAccess(user: RouteUser, ctx: PluginContext) {
	if (!user) {
		return { signedIn: false, tiers: [], products: [], memberships: [], canManage: false };
	}
	const now = new Date();
	const [ledger, tiers, products] = await Promise.all([
		readerLedger(ctx, { userId: user.id, email: normalizeEmail(user.email) }),
		allTiers(ctx),
		allProducts(ctx),
	]);
	const memberships = ledger.grants
		.filter((grant) => grant.kind !== "product")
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
		products: heldProducts(ledger.grants, products, now).map(({ slug, name }) => ({ slug, name })),
		memberships,
		canManage: stripeCustomerOf(ledger, user.id) !== null,
	};
}

/**
 * Hub-only: may `{ userId, email }` read something that needs `tier` (or a
 * higher one), or `product`? Without either, whether they hold any tier.
 */
export async function checkAccess(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	const wantsProduct =
		input.product !== undefined && input.product !== null && input.product !== "";
	if (wantsProduct) {
		const slug = parseProductSlug(input.product);
		if (!slug) return { allowed: false, reason: "unknown-product", tiers: [] };
		if (!reader.userId && !reader.email) return { allowed: false, reason: "no-product", tiers: [] };
		const [ledger, products, tiers] = await Promise.all([
			readerLedger(ctx, reader),
			allProducts(ctx),
			allTiers(ctx),
		]);
		return decideProduct(ledger.grants, products, tiers, slug, new Date());
	}
	const anyTier = input.tier === undefined || input.tier === null || input.tier === "";
	const required = anyTier ? null : parseTierSlug(input.tier);
	if (!anyTier && !required) return { allowed: false, reason: "unknown-tier", tiers: [] };
	if (!reader.userId && !reader.email) return { allowed: false, reason: "no-tier", tiers: [] };
	const [ledger, tiers] = await Promise.all([readerLedger(ctx, reader), allTiers(ctx)]);
	return decideAccess(ledger.grants, tiers, required, new Date());
}

/** The reader's orders: those of their customers, and those paid with a proven address. */
async function readerOrders(ctx: PluginContext, ledger: ReaderLedger) {
	const { orders } = stores(ctx);
	const ids = ledger.customers.map((customer) => customer.id);
	const [byCustomer, byEmail] = await Promise.all([
		ids.length > 0
			? orders.query({ where: { customer: { in: ids } }, limit: MAX_ORDERS })
			: { items: [] },
		ledger.emails.length > 0
			? orders.query({ where: { email: { in: ledger.emails } }, limit: MAX_ORDERS })
			: { items: [] },
	]);
	const found = new Map<string, Order>();
	for (const item of [...byCustomer.items, ...byEmail.items]) {
		// Paid with the reader's address, but by a customer linked to someone else: not theirs.
		if (item.data.customer && !ids.includes(item.data.customer)) continue;
		if (item.data.anonymised) continue;
		found.set(item.id, item.data);
	}
	return [...found].map(([id, data]) => ({ id, data }));
}

/**
 * Account deletion: cancels the reader's live Stripe subscriptions, then
 * deletes their customers, grants, linked emails, preferences and private
 * feed token, and replaces their orders with anonymised totals. Nothing is deleted if a
 * cancellation fails, so the caller can retry. Patreon pledges and Ko-fi
 * memberships aren't touched: supporters manage them there.
 */
export async function purgeAccount(input: Record<string, unknown>, ctx: PluginContext) {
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
	const { customers, grants, linkedEmails, orders, preferences, feedTokens } = stores(ctx);
	const [emails, owned] = await Promise.all([
		accountEmails(ctx, reader.userId),
		readerOrders(ctx, ledger),
	]);
	// Orders are deleted before their anonymised totals are written, so a
	// failure part-way loses totals rather than keeping personal data, and a
	// retry never counts an order twice.
	const now = new Date();
	const deletedOrders = owned.length > 0 ? await orders.deleteMany(owned.map((o) => o.id)) : 0;
	if (owned.length > 0) {
		await orders.putMany(
			owned.map((item) => ({ id: anonymousKey(), data: anonymisedOrder(item.data, now) })),
		);
	}
	const grantIds = ledger.grants.map((grant) => grantKey(grant.provider, grant.sourceId));
	const deletedGrants = grantIds.length > 0 ? await grants.deleteMany(grantIds) : 0;
	const customerIds = ledger.customers.map((customer) => customer.id);
	const deletedCustomers = customerIds.length > 0 ? await customers.deleteMany(customerIds) : 0;
	const emailIds = [...new Set([...emails.confirmed, ...emails.pending].map((item) => item.id))];
	const deletedEmails = emailIds.length > 0 ? await linkedEmails.deleteMany(emailIds) : 0;
	const deletedPreferences = await preferences.deleteMany([reader.userId]);
	const deletedFeedTokens = await feedTokens.deleteMany([reader.userId]);
	return {
		ok: true,
		cancelled,
		deleted: {
			customers: deletedCustomers,
			grants: deletedGrants,
			linked_emails: deletedEmails,
			orders: deletedOrders,
			preferences: deletedPreferences,
			feed_tokens: deletedFeedTokens,
		},
		/** Orders kept as anonymised totals (amount, currency, kind, day). */
		anonymised: { orders: deletedOrders },
	};
}

/**
 * Account export: what the plugin holds about the reader (customers, grants,
 * orders, linked emails, preferences and whether a private feed URL exists),
 * without provider secrets, link tokens or the feed token.
 */
export async function exportAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId) return { ok: false, error: "no-user" };
	const ledger = await readerLedger(ctx, reader);
	const { preferences, feedTokens } = stores(ctx);
	const [emails, owned, preference, feed] = await Promise.all([
		accountEmails(ctx, reader.userId),
		readerOrders(ctx, ledger),
		preferences.get(reader.userId),
		feedTokens.get(reader.userId),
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
				kind: grant.kind,
				refs: grant.refs,
				status: grant.status,
				providerStatus: grant.providerStatus,
				validUntil: endOf(grant),
				periodEnd: grant.periodEnd,
				revokedReason: grant.revokedReason ?? null,
				...(grant.provider === "manual" ? { note: grant.note ?? null } : {}),
				createdAt: grant.createdAt,
				updatedAt: grant.updatedAt,
			})),
			orders: owned
				.map((item) => orderView(item.data))
				.sort((a, b) => b.paidAt.localeCompare(a.paidAt)),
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
			preferences: { supporterEmails: preference?.supporterEmails ?? true },
			// Whether a private feed URL exists, never its token.
			privateFeed: { exists: feed !== null, createdAt: feed?.createdAt ?? null },
		},
	};
}
