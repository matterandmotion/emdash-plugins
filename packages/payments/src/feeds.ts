/**
 * Private feed tokens. Feed readers can't sign in, so a supporter's private
 * feed (built by the site, for example early-access entries from
 * `emdash-releases`) carries a long random token in its URL. The site's feed
 * endpoint asks `feeds/verify`, which checks the reader's access live, so a
 * token stops working as soon as the membership lapses or is revoked, and
 * works again if it comes back.
 *
 * One token per reader (`feed_tokens`, keyed by user ID). The token itself is
 * kept, so the account page can show the feed URL again: it only guards
 * entries kept in the same database, so hashing it would protect nothing a
 * reader of the database couldn't read directly, while showing it once would
 * mean replacing it (and every feed reader's copy) whenever the reader needs
 * it again. Lookups go by its SHA-256 (`tokenHash`, indexed), so the database
 * never compares the secret itself, and the stored token is then compared in
 * constant time.
 */
import {
	sha256,
	timingSafeEqualStrings,
	toBase32,
	toHex,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { decideAccess, decideProduct, heldProducts, heldTiers } from "./access.js";
import { allProducts, allTiers, readerFrom, readerLedger, stores } from "./context.js";
import { normalizeEmail } from "./ledger.js";
import { parseProductSlug } from "./products.js";
import { parseTierSlug } from "./tiers.js";

type RouteUser = { id: string; email: string } | undefined;

/** A reader's private feed token (`feed_tokens` collection), keyed by user ID. */
export interface FeedToken {
	userId: string;
	/** 52 lowercase base32 characters: 256 random bits. */
	token: string;
	/** SHA-256 (hex) of the token, for lookups. */
	tokenHash: string;
	createdAt: string;
}

const TOKEN_BYTES = 32;
/** The token's shape: what `toBase32` makes of 32 bytes. */
export const FEED_TOKEN = /^[a-z2-7]{52}$/;

/** A new random token. */
export function newFeedToken(): string {
	const bytes = new Uint8Array(TOKEN_BYTES);
	crypto.getRandomValues(bytes);
	return toBase32(bytes);
}

/** The token as feed URLs carry it, or null when it can't be one. */
export function parseFeedToken(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const token = value.trim();
	return FEED_TOKEN.test(token) ? token : null;
}

export async function feedTokenHash(token: string): Promise<string> {
	return toHex(await sha256(token));
}

async function tokenDoc(userId: string, now: Date): Promise<FeedToken> {
	const token = newFeedToken();
	return {
		userId,
		token,
		tokenHash: await feedTokenHash(token),
		createdAt: now.toISOString(),
	};
}

function view(doc: FeedToken) {
	return { ok: true as const, token: doc.token, createdAt: doc.createdAt };
}

/**
 * `{ rotate? }`: the signed-in reader's feed token, created on first use;
 * `rotate: true` replaces it, so the old URL stops working at once.
 */
export async function feedToken(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) {
	if (!user) return { ok: false, error: "sign-in" };
	const { feedTokens } = stores(ctx);
	const now = new Date();
	if (input.rotate === true) {
		const doc = await tokenDoc(user.id, now);
		await feedTokens.put(user.id, doc);
		return view(doc);
	}
	const existing = await feedTokens.get(user.id);
	if (existing) return view(existing);
	const doc = await tokenDoc(user.id, now);
	const created = await feedTokens.compareAndSet(user.id, null, doc);
	if (created.applied) return view(doc);
	// Another request created one first: use it.
	const winner = await feedTokens.get(user.id);
	if (!winner) return { ok: false, error: "try-again" };
	return view(winner);
}

/** Deletes the signed-in reader's feed token; their feed URL stops working. */
export async function revokeFeedToken(user: RouteUser, ctx: PluginContext) {
	if (!user) return { ok: false, error: "sign-in" };
	const revoked = await stores(ctx).feedTokens.deleteMany([user.id]);
	return { ok: true, revoked };
}

const DENIED = { ok: false } as const;

/**
 * Hub-only `{ token, tier?, product? }`: whose feed is it, and may they read
 * it now? Without `tier` or `product`, any tier will do. The answer is the
 * same `{ ok: false }` for a malformed, unknown or revoked token and for a
 * reader without access, so it never says whether a token exists.
 */
export async function verifyFeedToken(input: Record<string, unknown>, ctx: PluginContext) {
	const token = parseFeedToken(input.token);
	if (!token) return DENIED;
	const wantsProduct =
		input.product !== undefined && input.product !== null && input.product !== "";
	const anyTier = input.tier === undefined || input.tier === null || input.tier === "";
	const product = wantsProduct ? parseProductSlug(input.product) : null;
	const tier = anyTier ? null : parseTierSlug(input.tier);
	if ((wantsProduct && !product) || (!wantsProduct && !anyTier && !tier)) return DENIED;

	const found = await stores(ctx).feedTokens.query({
		where: { tokenHash: await feedTokenHash(token) },
		limit: 1,
	});
	const doc = found.items[0]?.data;
	if (!doc || !timingSafeEqualStrings(doc.token, token)) return DENIED;
	if (!ctx.users) throw new Error("users:read is missing, so feed readers can't be checked");
	const user = await ctx.users.get(doc.userId);
	if (!user) return DENIED;

	const now = new Date();
	const [ledger, tiers, products] = await Promise.all([
		readerLedger(ctx, readerFrom({ userId: user.id, email: normalizeEmail(user.email) })),
		allTiers(ctx),
		allProducts(ctx),
	]);
	const decision = product
		? decideProduct(ledger.grants, products, tiers, product, now)
		: decideAccess(ledger.grants, tiers, tier, now);
	if (!decision.allowed) return DENIED;
	const held = heldTiers(ledger.grants, tiers, now);
	const best = held[0]?.rank ?? Number.NEGATIVE_INFINITY;
	return {
		ok: true as const,
		userId: user.id,
		/** Slugs of the tiers held, highest first. */
		tiers: held.map((item) => item.slug),
		/** Slugs of the products owned. */
		products: heldProducts(ledger.grants, products, now).map((item) => item.slug),
		/** Every tier the reader may read: those ranked at or below the highest held. */
		readableTiers: tiers.filter((item) => item.rank <= best).map((item) => item.slug),
	};
}
