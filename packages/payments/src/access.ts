/**
 * The access decision: which tiers a reader holds, from their grants and the
 * tier table, and whether that meets a required tier. Pure functions.
 */
import type { Grant } from "./ledger.js";
import type { Tier } from "./tiers.js";

/** Extra access after a paid period, so a late renewal never cuts a supporter off. */
export const RENEWAL_LEEWAY_MS = 2 * 86_400_000;

/** True while a grant gives access. */
export function isActive(grant: Pick<Grant, "status" | "validUntil">, now: Date): boolean {
	if (grant.status !== "active") return false;
	return grant.validUntil === null || Date.parse(grant.validUntil) > now.getTime();
}

/** The tiers a grant's references give. */
export function tiersOf(grant: Pick<Grant, "refs">, tiers: readonly Tier[]): Tier[] {
	return tiers.filter((tier) => tier.refs.some((ref) => grant.refs.includes(ref)));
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

export type AccessReason =
	/** The reader holds the tier or a higher one. */
	| "ok"
	/** No active grant gives a tier that high. */
	| "no-tier"
	/** The required tier doesn't exist. */
	| "unknown-tier";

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
