/**
 * Supporter tiers. A tier has a rank (higher ranks include lower ones) and the
 * provider products that give it, as namespaced references such as
 * `stripe:price_123`, `patreon:<tier id>` or `kofi:<tier name>`. Grants record what a supporter
 * pays for; tiers decide what that unlocks, so changing a tier's prices
 * applies to existing supporters at once.
 */

export interface Tier {
	slug: string;
	name: string;
	rank: number;
	description: string | null;
	/** Provider references, such as `stripe:price_123`, `patreon:4567` or `kofi:gold`. */
	refs: string[];
	/**
	 * The tier's Stripe prices as Stripe had them when the tier was saved, by
	 * price ID (prices can't change their amount), for the admin's revenue
	 * figures. Missing when Stripe couldn't be read.
	 */
	prices?: Record<string, TierPrice>;
	updatedAt: string;
}

export interface TierPrice {
	/** In the currency's smallest unit; null for tiered or customer-chosen amounts. */
	amount: number | null;
	currency: string | null;
	interval: "day" | "week" | "month" | "year" | null;
	intervalCount: number | null;
}

export const MAX_TIERS = 50;
export const MAX_REFS = 20;
const TIER_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STRIPE_PRICE = /^price_[A-Za-z0-9]{1,200}$/;
const PATREON_TIER = /^\d{1,20}$/;
const KOFI_TIER_MAX = 100;

/** A tier slug (lowercase letters, digits, `-` and `_`), or null. */
export function parseTierSlug(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim().toLowerCase();
	return TIER_SLUG.test(trimmed) ? trimmed : null;
}

export function stripeRef(priceId: string): string {
	return `stripe:${priceId}`;
}

/**
 * A Ko-fi tier name as the plugin compares it: trimmed, inner whitespace
 * collapsed, lowercased (Ko-fi sends `tier_name` as the creator typed it).
 * Null when empty, too long, or starting with `shop:` (Ko-fi shop items use
 * that prefix).
 */
export function kofiTierName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim().replace(/\s+/g, " ").toLowerCase();
	if (name === "" || name.length > KOFI_TIER_MAX || name.startsWith("shop:")) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters
	if (/[\u0000-\u001f\u007f]/.test(name)) return null;
	return name;
}

/** The reference a Ko-fi membership tier gives: `kofi:<normalised tier name>`. */
export function kofiTierRef(name: string): string {
	return `kofi:${name}`;
}

/** The provider IDs among a tier's references, such as its Stripe price IDs. */
function refsOf(tier: Pick<Tier, "refs">, provider: "stripe" | "patreon" | "kofi"): string[] {
	const prefix = `${provider}:`;
	return tier.refs.filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
}

/** The Stripe price IDs among a tier's references. */
export function stripePrices(tier: Pick<Tier, "refs">): string[] {
	return refsOf(tier, "stripe");
}

/** The Patreon tier IDs among a tier's references. */
export function patreonTiers(tier: Pick<Tier, "refs">): string[] {
	return refsOf(tier, "patreon");
}

/** The (normalised) Ko-fi tier names among a tier's references. */
export function kofiTiers(tier: Pick<Tier, "refs">): string[] {
	return refsOf(tier, "kofi").filter((name) => !name.startsWith("shop:"));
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
				| "invalid-patreon-tier"
				| "too-many-patreon-tiers"
				| "patreon-tier-in-use"
				| "invalid-kofi-tier"
				| "too-many-kofi-tiers"
				| "kofi-tier-in-use"
				| "used-by-product"
				| "too-many-tiers";
			detail?: string;
	  };

export function stringList(value: unknown): string[] | null {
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
 * Validates a tier from the admin:
 * `{ slug, name, rank, description?, stripePrices?, patreonTiers?, kofiTiers? }`.
 * `others` are the other saved tiers: a price, a Patreon tier or a Ko-fi tier
 * can give only one site tier, and none of a product's.
 */
export function parseTierInput(
	input: Record<string, unknown>,
	others: readonly Tier[],
	now: Date,
	products: ReadonlyArray<{ slug: string; refs: string[] }> = [],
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

	const patreon = stringList(
		typeof input.patreonTiers === "number" ? String(input.patreonTiers) : input.patreonTiers,
	);
	if (!patreon) return { ok: false, error: "invalid-patreon-tier" };
	const patreonUnique = [...new Set(patreon)];
	const invalidTier = patreonUnique.find((id) => !PATREON_TIER.test(id));
	if (invalidTier) return { ok: false, error: "invalid-patreon-tier", detail: invalidTier };
	if (patreonUnique.length > MAX_REFS) return { ok: false, error: "too-many-patreon-tiers" };

	// Ko-fi tier names: a list, or one name per line or comma (names may hold spaces).
	const kofiInput =
		typeof input.kofiTiers === "string" ? input.kofiTiers.split(/[\n,]+/) : input.kofiTiers;
	const kofiRaw = kofiInput === undefined || kofiInput === null ? [] : kofiInput;
	if (!Array.isArray(kofiRaw)) return { ok: false, error: "invalid-kofi-tier" };
	const kofiNames: string[] = [];
	for (const item of kofiRaw) {
		if (typeof item === "string" && item.trim() === "") continue;
		const name = kofiTierName(item);
		if (!name) return { ok: false, error: "invalid-kofi-tier", detail: String(item).slice(0, 100) };
		if (!kofiNames.includes(name)) kofiNames.push(name);
	}
	if (kofiNames.length > MAX_REFS) return { ok: false, error: "too-many-kofi-tiers" };

	const rest = others.filter((tier) => tier.slug !== slug);
	if (rest.length >= MAX_TIERS) return { ok: false, error: "too-many-tiers" };
	const refs = unique.map(stripeRef);
	for (const ref of refs) {
		const owner = rest.find((tier) => tier.refs.includes(ref));
		if (owner) return { ok: false, error: "price-in-use", detail: owner.slug };
	}
	for (const ref of patreonUnique.map((id) => `patreon:${id}`)) {
		const owner = rest.find((tier) => tier.refs.includes(ref));
		if (owner) return { ok: false, error: "patreon-tier-in-use", detail: owner.slug };
		refs.push(ref);
	}
	for (const ref of kofiNames.map(kofiTierRef)) {
		const owner = rest.find((tier) => tier.refs.includes(ref));
		if (owner) return { ok: false, error: "kofi-tier-in-use", detail: owner.slug };
		refs.push(ref);
	}
	const product = products.find((item) => item.refs.some((ref) => refs.includes(ref)));
	if (product) return { ok: false, error: "used-by-product", detail: product.slug };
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
		.map(
			(tier) =>
				`Tier "${tier.name}" has no Stripe price, Patreon tier or Ko-fi tier, so nobody can get it yet.`,
		);
}
