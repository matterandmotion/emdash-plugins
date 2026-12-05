/**
 * Starting Stripe Checkout: subscriptions, purchases and tips for signed-in
 * readers, the same for guests, and the billing portal.
 *
 * Guests (`checkout/guest`, a public route) aren't signed in, so their
 * payments carry no user: the ledger matches them to an account later, by the
 * email they pay with (the account email, or one the reader links). Guest
 * checkouts are rate limited per client network (an IPv6 /64 counts as one)
 * and site-wide per hour, and can require a Cloudflare Turnstile token.
 */
import {
	type LimitDoc,
	type TypedStore,
	withinLimit,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { heldProducts, isActive } from "./access.js";
import { absoluteUrl, type ReaderLedger, readerLedger, siteName, stores } from "./context.js";
import { normalizeEmail } from "./ledger.js";
import { linkKey } from "./links.js";
import { clientNetwork, networkHash, requestIp } from "./network.js";
import { parseProductSlug, productPrices } from "./products.js";
import type { PaymentInput, StripeClient } from "./providers/stripe.js";
import { loadSettings, type PaymentsSettings, tipAllowed } from "./settings.js";
import { stripe } from "./stripe-sync.js";
import { parseTierSlug, stripePrices } from "./tiers.js";
import { verifyTurnstile } from "./turnstile.js";

/** Stripe calls (checkouts, portal sessions) one reader may start per hour. */
export const STRIPE_CALLS_PER_HOUR = 20;
/** Guest checkouts one client network may start per hour. */
export const GUEST_CHECKOUTS_PER_NETWORK = 5;

export type RouteUser = { id: string; email: string } | undefined;

type CheckoutResult = { ok: true; url: string } | { ok: false; error: string };

/**
 * The Stripe customer a reader's own checkouts and billing portal use: the
 * one linked to their user ID, else one with their account email that isn't
 * linked to anyone. A customer found only through a linked email isn't
 * reused: a checkout on it would link it (and what it pays for) to this
 * account for good, even after the address is unlinked. The reader's own
 * checkouts get a new customer instead, and the memberships of the other one
 * are managed through Stripe's emails to that address.
 */
export function stripeCustomerOf(
	ledger: Pick<ReaderLedger, "customers">,
	reader: { userId: string | null; email: string | null },
): string | null {
	const stripeCustomers = ledger.customers.filter((c) => c.data.provider === "stripe");
	const linked = stripeCustomers.find(
		(c) => reader.userId !== null && c.data.userId === reader.userId,
	);
	const byAccountEmail = stripeCustomers.find(
		(c) => reader.email !== null && c.data.email === reader.email && c.data.userId === null,
	);
	return (linked ?? byAccountEmail)?.data.providerId ?? null;
}

/** `price` when the list has it, the first price when none is asked for; otherwise null. */
function choosePrice(prices: string[], wanted: unknown): string | null {
	if (wanted === undefined || wanted === null || wanted === "") return prices[0] ?? null;
	return typeof wanted === "string" && prices.includes(wanted) ? wanted : null;
}

async function started(
	ctx: PluginContext,
	session: Awaited<ReturnType<StripeClient["createCheckoutSession"]>>,
): Promise<CheckoutResult> {
	if (session.ok) return { ok: true, url: session.data.url };
	ctx.log.error(`Stripe checkout failed: ${session.message}`);
	return { ok: false, error: "stripe-error" };
}

/** Stripe keeps metadata values up to 500 characters. */
export const MAX_TIP_MESSAGE = 500;

/**
 * A tip's optional message: trimmed, control characters removed; null when
 * empty; `false` when it isn't text or is too long.
 */
export function tipMessage(value: unknown): string | null | false {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") return false;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
	const text = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
	if (text === "") return null;
	return text.length <= MAX_TIP_MESSAGE ? text : false;
}

function tipItem(
	ctx: PluginContext,
	settings: PaymentsSettings,
	amount: number,
	message: string | null,
) {
	return {
		kind: "tip" as const,
		amount,
		currency: settings.currency,
		label: `Tip for ${siteName(ctx)}`,
		message,
	};
}

// ---------------------------------------------------------------------------
// Signed-in readers

async function readerCheckout(user: RouteUser, ctx: PluginContext) {
	if (!user) return { error: "sign-in" } as const;
	const settings = await loadSettings(ctx.settings);
	const client = stripe(ctx, settings);
	if (!client) return { error: "not-configured" } as const;
	return { user, settings, client };
}

/** `{ tier, price? }`: a subscription checkout for a signed-in reader. */
export async function startCheckout(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
): Promise<CheckoutResult> {
	const ready = await readerCheckout(user, ctx);
	if ("error" in ready) return { ok: false, error: ready.error };
	const { settings, client } = ready;
	const slug = parseTierSlug(input.tier);
	const { tiers, limits } = stores(ctx);
	const tier = slug ? await tiers.get(slug) : null;
	if (!slug || !tier) return { ok: false, error: "unknown-tier" };
	const price = choosePrice(stripePrices(tier), input.price);
	if (!price) return { ok: false, error: "no-price" };
	if (!(await withinLimit(limits, `stripe:${ready.user.id}`, STRIPE_CALLS_PER_HOUR))) {
		return { ok: false, error: "rate-limited" };
	}
	const email = normalizeEmail(ready.user.email);
	const ledger = await readerLedger(ctx, { userId: ready.user.id, email });
	const now = new Date();
	const subscribed = ledger.grants.some(
		(grant) => grant.provider === "stripe" && grant.kind === "subscription" && isActive(grant, now),
	);
	// Changing tiers happens in the billing portal, so nobody pays twice.
	if (subscribed) return { ok: false, error: "already-subscribed" };
	return started(
		ctx,
		await client.createCheckoutSession({
			priceId: price,
			userId: ready.user.id,
			tier: slug,
			successUrl: absoluteUrl(ctx, settings.successPath),
			cancelUrl: absoluteUrl(ctx, settings.cancelPath),
			customerId: stripeCustomerOf(ledger, { userId: ready.user.id, email }),
			email,
		}),
	);
}

/**
 * `{ amount, message? }`, the amount in the smallest unit: a one-off tip from
 * a signed-in reader. The message is kept with the order (never public).
 */
export async function startTip(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
): Promise<CheckoutResult> {
	const ready = await readerCheckout(user, ctx);
	if ("error" in ready) return { ok: false, error: ready.error };
	const { settings, client } = ready;
	if (!tipAllowed(settings, input.amount)) return { ok: false, error: "invalid-amount" };
	const message = tipMessage(input.message);
	if (message === false) return { ok: false, error: "invalid-message" };
	if (!(await withinLimit(stores(ctx).limits, `stripe:${ready.user.id}`, STRIPE_CALLS_PER_HOUR))) {
		return { ok: false, error: "rate-limited" };
	}
	const email = normalizeEmail(ready.user.email);
	const ledger = await readerLedger(ctx, { userId: ready.user.id, email }, { grants: "none" });
	return started(
		ctx,
		await client.createPaymentSession({
			item: tipItem(ctx, settings, input.amount, message),
			userId: ready.user.id,
			successUrl: absoluteUrl(ctx, settings.successPath),
			cancelUrl: absoluteUrl(ctx, settings.cancelPath),
			customerId: stripeCustomerOf(ledger, { userId: ready.user.id, email }),
			email,
		}),
	);
}

/** `{ product, price? }`: buys a product (one of its Stripe prices) for a signed-in reader. */
export async function startProduct(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
): Promise<CheckoutResult> {
	const ready = await readerCheckout(user, ctx);
	if ("error" in ready) return { ok: false, error: ready.error };
	const { settings, client } = ready;
	const slug = parseProductSlug(input.product);
	const { products, limits } = stores(ctx);
	const product = slug ? await products.get(slug) : null;
	if (!slug || !product) return { ok: false, error: "unknown-product" };
	const price = choosePrice(productPrices(product), input.price);
	if (!price) return { ok: false, error: "no-price" };
	if (!(await withinLimit(limits, `stripe:${ready.user.id}`, STRIPE_CALLS_PER_HOUR))) {
		return { ok: false, error: "rate-limited" };
	}
	const email = normalizeEmail(ready.user.email);
	const ledger = await readerLedger(ctx, { userId: ready.user.id, email });
	const owned = heldProducts(ledger.grants, [{ ...product, slug }], new Date());
	if (owned.length > 0) return { ok: false, error: "already-owned" };
	return started(
		ctx,
		await client.createPaymentSession({
			item: { kind: "product", priceId: price, product: slug },
			userId: ready.user.id,
			successUrl: absoluteUrl(ctx, settings.successPath),
			cancelUrl: absoluteUrl(ctx, settings.cancelPath),
			customerId: stripeCustomerOf(ledger, { userId: ready.user.id, email }),
			email,
		}),
	);
}

export async function openPortal(user: RouteUser, ctx: PluginContext) {
	if (!user) return { ok: false, error: "sign-in" };
	const settings = await loadSettings(ctx.settings);
	const client = stripe(ctx, settings);
	if (!client) return { ok: false, error: "not-configured" };
	const reader = { userId: user.id, email: normalizeEmail(user.email) };
	const ledger = await readerLedger(ctx, reader, { grants: "none" });
	const customerId = stripeCustomerOf(ledger, reader);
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

// ---------------------------------------------------------------------------
// Guests

/** The site-wide guest checkout counter's key. */
const GUEST_SITE_KEY = "guest-site";
const HOUR = 3_600_000;

/**
 * True when this hour's site-wide guest checkouts are used up. Reads the
 * counter `withinLimit` keeps (`<key>:<hour>`, toolkit `limits.ts`) without
 * counting the request.
 */
async function siteBusy(limits: TypedStore<LimitDoc>, cap: number, now: number) {
	const counter = await limits.get(`${GUEST_SITE_KEY}:${Math.floor(now / HOUR)}`);
	return counter !== null && counter.count >= cap;
}

type GuestItem =
	| { kind: "tier"; slug: string }
	| { kind: "product"; slug: string }
	| { kind: "tip"; amount: number; message: string | null };

function guestItem(
	input: Record<string, unknown>,
	settings: PaymentsSettings,
): GuestItem | { error: string } {
	switch (input.kind) {
		case "tier": {
			const slug = parseTierSlug(input.tier);
			return slug ? { kind: "tier", slug } : { error: "unknown-tier" };
		}
		case "product": {
			const slug = parseProductSlug(input.product);
			return slug ? { kind: "product", slug } : { error: "unknown-product" };
		}
		case "tip": {
			if (!tipAllowed(settings, input.amount)) return { error: "invalid-amount" };
			const message = tipMessage(input.message);
			if (message === false) return { error: "invalid-message" };
			return { kind: "tip", amount: input.amount, message };
		}
		default:
			return { error: "invalid-kind" };
	}
}

/**
 * `{ kind: "tier", tier, price? }`, `{ kind: "product", product, price? }` or
 * `{ kind: "tip", amount, message? }`, with `email?` to prefill and
 * `turnstileToken` when Turnstile is on: a checkout for a reader who isn't
 * signed in.
 */
export async function guestCheckout(
	input: Record<string, unknown>,
	requestMeta: unknown,
	ctx: PluginContext,
): Promise<CheckoutResult> {
	const settings = await loadSettings(ctx.settings);
	if (settings.guestCheckoutsPerHour === 0) return { ok: false, error: "guest-checkout-off" };
	const client = stripe(ctx, settings);
	if (!client) return { ok: false, error: "not-configured" };
	const item = guestItem(input, settings);
	if ("error" in item) return { ok: false, error: item.error };
	const hasEmail = input.email !== undefined && input.email !== null && input.email !== "";
	const email = normalizeEmail(input.email);
	if (hasEmail && !email) return { ok: false, error: "invalid-email" };

	// Nothing is written for a request that can't go ahead: first the site-wide
	// cap (read, not counted), then Turnstile, and only then the per-network
	// limit (one document per client network and hour) and the site-wide count.
	// A flood from many networks stops writing once the site is busy, and one
	// network can't use up the site's allowance: its requests past its own
	// limit aren't counted site-wide.
	const { limits, tiers, products } = stores(ctx);
	const now = Date.now();
	if (await siteBusy(limits, settings.guestCheckoutsPerHour, now)) {
		return { ok: false, error: "busy" };
	}
	const ip = requestIp(requestMeta);
	if (settings.turnstileSecretKey) {
		const check = await verifyTurnstile(ctx.http as NonNullable<PluginContext["http"]>, {
			secret: settings.turnstileSecretKey,
			token: input.turnstileToken,
			remoteIp: ip,
		});
		if (!check.ok) return { ok: false, error: "turnstile-failed" };
	}
	const network = clientNetwork(ip);
	if (network) {
		const hash = await networkHash(await linkKey(ctx.kv), network);
		if (!(await withinLimit(limits, `guest-net:${hash}`, GUEST_CHECKOUTS_PER_NETWORK, { now }))) {
			return { ok: false, error: "rate-limited" };
		}
	}
	if (!(await withinLimit(limits, GUEST_SITE_KEY, settings.guestCheckoutsPerHour, { now }))) {
		return { ok: false, error: "busy" };
	}

	const urls = {
		successUrl: absoluteUrl(ctx, settings.successPath),
		cancelUrl: absoluteUrl(ctx, settings.cancelPath),
	};
	if (item.kind === "tier") {
		const tier = await tiers.get(item.slug);
		if (!tier) return { ok: false, error: "unknown-tier" };
		const price = choosePrice(stripePrices(tier), input.price);
		if (!price) return { ok: false, error: "no-price" };
		return started(
			ctx,
			await client.createCheckoutSession({
				priceId: price,
				userId: null,
				tier: item.slug,
				...urls,
				customerId: null,
				email,
			}),
		);
	}
	let payment: PaymentInput["item"];
	if (item.kind === "product") {
		const product = await products.get(item.slug);
		if (!product) return { ok: false, error: "unknown-product" };
		const price = choosePrice(productPrices(product), input.price);
		if (!price) return { ok: false, error: "no-price" };
		payment = { kind: "product", priceId: price, product: item.slug };
	} else {
		payment = tipItem(ctx, settings, item.amount, item.message);
	}
	return started(
		ctx,
		await client.createPaymentSession({
			item: payment,
			userId: null,
			...urls,
			customerId: null,
			email,
		}),
	);
}
