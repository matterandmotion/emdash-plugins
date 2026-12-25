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
	Calls,
	chunks,
	oneOf,
	type ReaderLedger,
	readerFrom,
	readerLedger,
	readPages,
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
import { rememberPurged, rememberRevocations } from "./tombstones.js";

/**
 * Bridge calls one `account/purge` call plans for. Sandboxed plugins get 30
 * per invocation (P4); the rest is a margin for a log line. A purge that
 * needs more answers `incomplete`, and the site calls it again.
 */
export const PURGE_CALLS = 26;
/** Calls the purge's ledger read may use (customers, linked emails, pages of grants). */
const PURGE_LEDGER_CALLS = 12;
/**
 * Of those, at most this many for pages of customers (100 each): 200
 * customers' grants take at least 4 reads (50 customers a list), so every
 * call makes progress on a reader with very many customers.
 */
const PURGE_CUSTOMER_CALLS = 2;
/** Calls `account/export` may use to read orders, after its ledger read. */
const EXPORT_ORDER_CALLS = 8;
/** Ended memberships `access/me` lists besides the current ones. */
const ENDED_SHOWN = 20;

/** Provider statuses of memberships that renew by themselves. */
const RENEWING_STATUSES = new Set(["active", "trialing", "active_patron"]);

/** When a grant's access ends; null when it never does (manual grants store a far-off end). */
function endOf(grant: Grant): string | null {
	return grant.validUntil === NO_END ? null : grant.validUntil;
}

/**
 * When a grant's access ends or ended, for the reader: a revoked one (by an
 * admin, a refund or a dispute) ended then, not at the end it was given for.
 */
function shownEnd(grant: Grant, now: Date): string | null {
	const end = endOf(grant);
	if (!grant.revokedReason) return end;
	const ends = [end, grant.revokedAt ?? null].filter(
		(at): at is string => at !== null && Date.parse(at) <= now.getTime(),
	);
	return ends.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

/** A grant as the reader sees it. */
function membershipView(grant: Grant, tiers: readonly Tier[], now: Date) {
	const active = isActive(grant, now);
	return {
		provider: grant.provider,
		tiers: tiersOf(grant, tiers).map((tier) => ({ slug: tier.slug, name: tier.name })),
		active,
		status: grant.providerStatus,
		/** Access ends then (or is renewed before it), or ended; null never ends, or isn't known. */
		validUntil: shownEnd(grant, now),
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
		return {
			signedIn: false,
			tiers: [],
			products: [],
			memberships: [],
			canManage: false,
			managedElsewhere: false,
		};
	}
	const now = new Date();
	const reader = { userId: user.id, email: normalizeEmail(user.email) };
	const [ledger, tiers, products] = await Promise.all([
		readerLedger(ctx, reader),
		allTiers(ctx),
		allProducts(ctx),
	]);
	// The newest ended memberships too, for the account page's list.
	const ids = ledger.customers.map((customer) => customer.id).slice(0, 50);
	const ended =
		ids.length > 0
			? await stores(ctx).grants.query({
					where: { customer: oneOf(ids), status: "ended" },
					orderBy: { createdAt: "desc" },
					limit: ENDED_SHOWN,
				})
			: { items: [] };
	const memberships = [...ledger.grants, ...ended.items.map((item) => item.data)]
		.filter((grant) => grant.kind !== "product")
		.map((grant) => membershipView(grant, tiers, now))
		.sort(
			(a, b) =>
				Number(b.active) - Number(a.active) ||
				(b.validUntil ?? "").localeCompare(a.validUntil ?? ""),
		)
		.slice(0, 20);
	const portal = stripeCustomerOf(ledger, reader);
	return {
		signedIn: true,
		tiers: heldTiers(ledger.grants, tiers, now).map(({ slug, name, rank }) => ({
			slug,
			name,
			rank,
		})),
		products: heldProducts(ledger.grants, products, now).map(({ slug, name }) => ({ slug, name })),
		memberships,
		/** The billing portal opens for the reader's own Stripe customer. */
		canManage: portal !== null,
		/**
		 * A current Stripe membership is paid by another customer (one found
		 * through a linked email), which the portal doesn't open: it's managed
		 * through Stripe's emails to that address.
		 */
		managedElsewhere: ledger.grants.some(
			(grant) =>
				grant.provider === "stripe" &&
				grant.kind === "subscription" &&
				isActive(grant, now) &&
				grant.customer !== (portal ? `stripe:${portal}` : null),
		),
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

/**
 * The reader's orders: those of their customers, and those paid with a
 * proven address (even when their customer is gone, as after an earlier,
 * unfinished purge), except those of a customer linked to another user.
 * Read 100 a call while `calls` lasts; `complete` says whether all were.
 */
async function readerOrders(
	ctx: PluginContext,
	ledger: ReaderLedger,
	userId: string | null,
	calls: Calls,
) {
	const { orders, customers } = stores(ctx);
	const ids = new Set(ledger.customers.map((customer) => customer.id));
	const found = new Map<string, Order>();
	let complete = true;
	for (const chunk of chunks([...ids])) {
		const page = await readPages(
			orders,
			{ where: { customer: oneOf(chunk) }, orderBy: { paidAt: "asc" } },
			calls,
		);
		for (const item of page.items) if (!item.data.anonymised) found.set(item.id, item.data);
		if (!page.complete) return { orders: [...found], complete: false };
	}
	const byEmail =
		ledger.emails.length > 0
			? await readPages(
					orders,
					{ where: { email: oneOf(ledger.emails) }, orderBy: { paidAt: "asc" } },
					calls,
				)
			: { items: [], complete: true };
	if (!byEmail.complete) complete = false;
	const others = byEmail.items.filter(
		(item) =>
			!item.data.anonymised &&
			!found.has(item.id) &&
			(item.data.customer === null || !ids.has(item.data.customer)),
	);
	// Paid with the reader's address by a customer linked to someone else: not theirs.
	const foreign = [
		...new Set(others.map((item) => item.data.customer).filter((key): key is string => !!key)),
	];
	let owners = new Map<string, { userId: string | null }>();
	if (foreign.length > 0) {
		if (calls.take()) owners = await customers.getMany(foreign);
		else return { orders: [...found], complete: false };
	}
	for (const item of others) {
		const owner = item.data.customer ? owners.get(item.data.customer) : undefined;
		if (owner?.userId && owner.userId !== userId) continue;
		found.set(item.id, item.data);
	}
	return { orders: [...found], complete };
}

type PurgeCounts = {
	customers: number;
	grants: number;
	linked_emails: number;
	orders: number;
	preferences: number;
	feed_tokens: number;
};

/** A Stripe subscription that may still charge the reader. */
function isLiveSubscription(grant: Grant): boolean {
	return (
		grant.provider === "stripe" &&
		isSubscriptionId(grant.sourceId) &&
		!["canceled", "incomplete_expired"].includes(grant.providerStatus)
	);
}

/**
 * Account deletion, in steps that each finish before the next starts, so a
 * call that runs out of its bridge-call budget answers
 * `{ ok: false, error: "incomplete", deleted }` and the next call carries on
 * where it stopped (readers calls it again):
 *
 * 1. reads the reader's customers and every grant of theirs;
 * 2. cancels their live Stripe subscriptions, then deletes the grants,
 *    remembering sticky revocations (tombstones, no personal data);
 * 3. replaces their orders with anonymised totals (orders found by customer,
 *    and by proven address even when the customer is gone);
 * 4. deletes their customers, remembering deleted Stripe customers
 *    (tombstones), so a later Stripe event can't write them back;
 * 5. deletes their linked emails, preferences and private feed token.
 *
 * Customers go after their grants and orders, and linked emails last,
 * because those are how a retry finds what's left. If a cancellation fails,
 * only the grants of subscriptions already cancelled are deleted, and the
 * answer is `stripe-error`. Patreon pledges and Ko-fi memberships aren't
 * touched: supporters manage them there.
 */
export async function purgeAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId) return { ok: false, error: "no-user" };
	const calls = new Calls(PURGE_CALLS);
	const deleted: PurgeCounts = {
		customers: 0,
		grants: 0,
		linked_emails: 0,
		orders: 0,
		preferences: 0,
		feed_tokens: 0,
	};
	let cancelled = 0;
	const incomplete = () => ({
		ok: false,
		error: "incomplete",
		cancelled,
		deleted,
		anonymised: { orders: deleted.orders },
	});
	const { customers, grants, linkedEmails, orders, preferences, feedTokens, tombstones } =
		stores(ctx);
	const now = new Date();

	// 1. Customers and grants.
	const ledgerCalls = new Calls(PURGE_LEDGER_CALLS);
	const ledger = await readerLedger(ctx, reader, {
		grants: "all",
		calls: ledgerCalls,
		customerCalls: PURGE_CUSTOMER_CALLS,
	});
	calls.use(PURGE_LEDGER_CALLS - ledgerCalls.left);

	// 2. Live Stripe subscriptions, then the grants.
	const live = ledger.grants.filter(isLiveSubscription);
	const done = ledger.grants.filter((grant) => !isLiveSubscription(grant));
	const deleteGrants = async (list: Grant[]) => {
		if (list.length === 0) return;
		const keyed = list.map((grant) => ({ key: grantKey(grant.provider, grant.sourceId), grant }));
		if ((await rememberRevocations(tombstones, keyed, now)) > 0) calls.use();
		calls.use();
		deleted.grants += await grants.deleteMany(keyed.map(({ key }) => key));
	};
	if (live.length > 0) {
		calls.use();
		const client = stripe(ctx, await loadSettings(ctx.settings));
		if (!client) return { ok: false, error: "not-configured" };
		const stopped: Grant[] = [];
		for (const grant of live) {
			// Keep two calls to write tombstones and delete the grants.
			if (calls.left < 3) break;
			calls.use();
			const result = await client.cancelSubscription(grant.sourceId);
			// Already cancelled (or gone) counts as done.
			if (!result.ok && result.status !== 404 && result.code !== "resource_missing") {
				ctx.log.error(`Couldn't cancel ${grant.sourceId}: ${result.message}`);
				// Those already cancelled are done; nothing else is deleted.
				await deleteGrants(stopped);
				return { ok: false, error: "stripe-error", cancelled };
			}
			cancelled++;
			stopped.push(grant);
		}
		done.push(...stopped);
	}
	await deleteGrants(done);
	if (!ledger.grantsComplete || done.length < ledger.grants.length) return incomplete();

	// 3. Orders: anonymised totals instead.
	// Deleted before their totals are written, so a failure part-way loses
	// totals rather than keeping personal data, and a retry never counts an
	// order twice.
	const AFTER_ORDERS = 2;
	if (calls.left < AFTER_ORDERS + 1) return incomplete();
	const orderCalls = new Calls(calls.left - AFTER_ORDERS);
	const before = orderCalls.left;
	const owned = await readerOrders(ctx, ledger, reader.userId, orderCalls);
	calls.use(before - orderCalls.left);
	if (owned.orders.length > 0) {
		calls.use(2);
		deleted.orders += await orders.deleteMany(owned.orders.map(([id]) => id));
		await orders.putMany(
			owned.orders.map(([, order]) => ({ id: anonymousKey(), data: anonymisedOrder(order, now) })),
		);
	}
	if (!owned.complete) return incomplete();

	// 4. Customers (those read so far: their grants and orders are done),
	// remembering deleted Stripe customers.
	if (calls.left < 2) return incomplete();
	const customerIds = ledger.customers.map((customer) => customer.id);
	if (customerIds.length > 0) {
		const stripeCustomers = ledger.customers
			.filter((customer) => customer.data.provider === "stripe")
			.map((customer) => customer.id);
		if ((await rememberPurged(tombstones, stripeCustomers, now)) > 0) calls.use();
		calls.use();
		deleted.customers += await customers.deleteMany(customerIds);
	}

	if (!ledger.customersComplete) return incomplete();

	// 5. Linked emails and link requests, preferences and the private feed token.
	const AFTER_EMAILS = 3;
	if (calls.left < AFTER_EMAILS + 2) return incomplete();
	const emailCalls = new Calls(calls.left - AFTER_EMAILS);
	const emailBudget = emailCalls.left;
	const mine = await readPages(linkedEmails, { where: { userId: reader.userId } }, emailCalls);
	const asked = await readPages(
		linkedEmails,
		{ where: { requestedBy: reader.userId, status: "pending" } },
		emailCalls,
	);
	calls.use(emailBudget - emailCalls.left + AFTER_EMAILS);
	const emailIds = [...new Set([...mine.items, ...asked.items].map((item) => item.id))];
	deleted.linked_emails += emailIds.length > 0 ? await linkedEmails.deleteMany(emailIds) : 0;
	deleted.preferences += await preferences.deleteMany([reader.userId]);
	deleted.feed_tokens += await feedTokens.deleteMany([reader.userId]);
	if (!mine.complete || !asked.complete) return incomplete();
	return {
		ok: true,
		cancelled,
		deleted,
		/** Orders kept as anonymised totals (amount, currency, kind, day). */
		anonymised: { orders: deleted.orders },
	};
}

/**
 * Account export: what the plugin holds about the reader (customers, grants,
 * orders, linked emails, preferences and whether a private feed URL exists),
 * without provider secrets, link tokens or the feed token. A reader with
 * more than fits in one call's bridge-call budget (hundreds of grants or
 * orders) gets what was read and `truncated: true`.
 */
export async function exportAccount(input: Record<string, unknown>, ctx: PluginContext) {
	const reader = readerFrom(input);
	if (!reader.userId) return { ok: false, error: "no-user" };
	const ledger = await readerLedger(ctx, reader, { grants: "all" });
	const { preferences, feedTokens } = stores(ctx);
	const [emails, owned, preference, feed] = await Promise.all([
		accountEmails(ctx, reader.userId),
		readerOrders(ctx, ledger, reader.userId, new Calls(EXPORT_ORDER_CALLS)),
		preferences.get(reader.userId),
		feedTokens.get(reader.userId),
	]);
	return {
		ok: true,
		data: {
			...(ledger.complete && owned.complete ? {} : { truncated: true }),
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
			orders: owned.orders
				.map(([, order]) => orderView(order))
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
