/**
 * The access decision: which tiers and products a reader holds, from their
 * grants and the tier and product tables, and whether that meets a required
 * tier or product. Pure functions.
 */
import type { Grant } from "./ledger.js";
import type { Product } from "./products.js";
import type { Tier } from "./tiers.js";

/** Extra access after a paid period, so a late renewal never cuts a supporter off. */
export const RENEWAL_LEEWAY_MS = 2 * 86_400_000;

/** True while a grant gives access: active, not past its end, and not revoked. */
export function isActive(
	grant: Pick<Grant, "status" | "validUntil" | "revokedReason">,
	now: Date,
): boolean {
	if (grant.status !== "active" || grant.revokedReason) return false;
	return grant.validUntil === null || Date.parse(grant.validUntil) > now.getTime();
}

/** The reference a manual grant of a tier holds: `tier:<slug>`. */
export function tierRef(slug: string): string {
	return `tier:${slug}`;
}

/** The reference a manual grant of a product holds: `product:<slug>`. */
export function productRef(slug: string): string {
	return `product:${slug}`;
}

/**
 * The tiers a grant's references give: tiers mapped to one of its provider
 * references, or named directly (a manual grant's `tier:<slug>`).
 */
export function tiersOf(grant: Pick<Grant, "refs">, tiers: readonly Tier[]): Tier[] {
	return tiers.filter(
		(tier) =>
			grant.refs.includes(tierRef(tier.slug)) || tier.refs.some((ref) => grant.refs.includes(ref)),
	);
}

/** Every tier the reader holds now, highest rank first. */
export function heldTiers(grants: readonly Grant[], tiers: readonly Tier[], now: Date): Tier[] {
	const held = new Map<string, Tier>();
	for (const grant of grants) {
		if (!isActive(grant, now)) continue;
		for (const tier of tiersOf(grant, tiers)) held.set(tier.slug, tier);
	}
	return [...held.values()].sort((a, b) => b.rank - a.rank || a.slug.localeCompare(b.slug));
}

/** The products a grant's references give (or names, for a manual grant's `product:<slug>`). */
export function productsOf(grant: Pick<Grant, "refs">, products: readonly Product[]): Product[] {
	return products.filter(
		(product) =>
			grant.refs.includes(productRef(product.slug)) ||
			product.refs.some((ref) => grant.refs.includes(ref)),
	);
}

/** Every product the reader holds now, by slug. */
export function heldProducts(
	grants: readonly Grant[],
	products: readonly Product[],
	now: Date,
): Product[] {
	const held = new Map<string, Product>();
	for (const grant of grants) {
		if (!isActive(grant, now)) continue;
		for (const product of productsOf(grant, products)) held.set(product.slug, product);
	}
	return [...held.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

export type AccessReason =
	/** The reader holds the tier (or a higher one), or the product. */
	| "ok"
	/** No active grant gives a tier that high. */
	| "no-tier"
	/** The required tier doesn't exist. */
	| "unknown-tier"
	/** No active grant gives the product. */
	| "no-product"
	/** The required product doesn't exist. */
	| "unknown-product";

export interface AccessDecision {
	allowed: boolean;
	reason: AccessReason;
	/** Slugs of the tiers held, highest first. */
	tiers: string[];
}

/**
 * Whether the reader may read something that needs `required`. A null tier
 * means "any supporter tier".
 */
export function decideAccess(
	grants: readonly Grant[],
	tiers: readonly Tier[],
	required: string | null,
	now: Date,
): AccessDecision {
	const held = heldTiers(grants, tiers, now);
	const slugs = held.map((tier) => tier.slug);
	if (required === null) {
		return { allowed: held.length > 0, reason: held.length > 0 ? "ok" : "no-tier", tiers: slugs };
	}
	const needed = tiers.find((tier) => tier.slug === required);
	if (!needed) return { allowed: false, reason: "unknown-tier", tiers: slugs };
	const best = held[0]?.rank ?? 0;
	const allowed = best >= needed.rank;
	return { allowed, reason: allowed ? "ok" : "no-tier", tiers: slugs };
}

/** Whether the reader holds the product `required` (by slug). */
export function decideProduct(
	grants: readonly Grant[],
	products: readonly Product[],
	tiers: readonly Tier[],
	required: string,
	now: Date,
): AccessDecision {
	const slugs = heldTiers(grants, tiers, now).map((tier) => tier.slug);
	const needed = products.find((product) => product.slug === required);
	if (!needed) return { allowed: false, reason: "unknown-product", tiers: slugs };
	const allowed = heldProducts(grants, [needed], now).length > 0;
	return { allowed, reason: allowed ? "ok" : "no-product", tiers: slugs };
}
