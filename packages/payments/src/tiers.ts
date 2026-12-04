/**
 * Supporter tiers. A tier has a rank (higher ranks include lower ones) and the
 * provider products that give it, as namespaced references such as
 * `stripe:price_123`. Grants record what a supporter pays for; tiers decide
 * what that unlocks, so changing a tier's prices applies to existing
 * supporters at once.
 */

export interface Tier {
	slug: string;
	name: string;
	rank: number;
	description: string | null;
	/** Provider references, such as `stripe:price_123`. */
	refs: string[];
	updatedAt: string;
}

export const MAX_TIERS = 50;
export const MAX_REFS = 20;
const TIER_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STRIPE_PRICE = /^price_[A-Za-z0-9]{1,200}$/;

/** A tier slug (lowercase letters, digits, `-` and `_`), or null. */
export function parseTierSlug(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim().toLowerCase();
	return TIER_SLUG.test(trimmed) ? trimmed : null;
}

export function stripeRef(priceId: string): string {
	return `stripe:${priceId}`;
}

/** The Stripe price IDs among a tier's references. */
export function stripePrices(tier: Pick<Tier, "refs">): string[] {
	return tier.refs
		.filter((ref) => ref.startsWith("stripe:"))
		.map((ref) => ref.slice("stripe:".length));
}

export type TierInputResult =
	| { ok: true; tier: Tier }
	| {
			ok: false;
			error:
				| "invalid-slug"
				| "invalid-name"
				| "invalid-rank"
				| "invalid-price"
				| "too-many-prices"
				| "price-in-use"
				| "too-many-tiers";
			detail?: string;
	  };

function stringList(value: unknown): string[] | null {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") {
		return value
			.split(/[\s,]+/)
			.map((item) => item.trim())
			.filter(Boolean);
	}
	if (!Array.isArray(value)) return null;
	if (!value.every((item) => typeof item === "string")) return null;
	return value.map((item: string) => item.trim()).filter(Boolean);
}

/**
 * Validates a tier from the admin: `{ slug, name, rank, description?, stripePrices? }`.
 * `others` are the other saved tiers: a price can give only one tier.
 */
export function parseTierInput(
	input: Record<string, unknown>,
	others: readonly Tier[],
	now: Date,
): TierInputResult {
	const slug = parseTierSlug(input.slug);
	if (!slug) return { ok: false, error: "invalid-slug" };
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (name === "" || name.length > 100) return { ok: false, error: "invalid-name" };
	const rank = typeof input.rank === "string" ? Number(input.rank) : input.rank;
	if (typeof rank !== "number" || !Number.isInteger(rank) || rank < 1 || rank > 1000) {
		return { ok: false, error: "invalid-rank" };
	}
	const description =
		typeof input.description === "string" && input.description.trim() !== ""
			? input.description.trim().slice(0, 500)
			: null;

	const prices = stringList(input.stripePrices);
	if (!prices) return { ok: false, error: "invalid-price" };
	const unique = [...new Set(prices)];
	const invalid = unique.find((price) => !STRIPE_PRICE.test(price));
	if (invalid) return { ok: false, error: "invalid-price", detail: invalid };
	if (unique.length > MAX_REFS) return { ok: false, error: "too-many-prices" };

	const rest = others.filter((tier) => tier.slug !== slug);
	if (rest.length >= MAX_TIERS) return { ok: false, error: "too-many-tiers" };
	const refs = unique.map(stripeRef);
	for (const ref of refs) {
		const owner = rest.find((tier) => tier.refs.includes(ref));
		if (owner) return { ok: false, error: "price-in-use", detail: owner.slug };
	}
	return {
		ok: true,
		tier: { slug, name, rank, description, refs, updatedAt: now.toISOString() },
	};
}

/** Tiers sorted by rank, highest first, then by slug. */
export function sortTiers(tiers: readonly Tier[]): Tier[] {
	return [...tiers].sort((a, b) => b.rank - a.rank || a.slug.localeCompare(b.slug));
}

/** Setup problems in the tier table. */
export function tierProblems(tiers: readonly Tier[]): string[] {
	if (tiers.length === 0) return ["Add at least one supporter tier."];
	return sortTiers(tiers)
		.filter((tier) => tier.refs.length === 0)
		.map((tier) => `Tier "${tier.name}" has no Stripe price, so nobody can get it yet.`);
}
