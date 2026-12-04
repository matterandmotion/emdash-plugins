/**
 * Products: things bought once (an ebook, a bundle, an archive pass), each a
 * slug with the provider items that give it, as references such as
 * `stripe:price_123` or `kofi:shop:<direct link code>`. A purchase writes a
 * product grant holding what was bought; products decide what that unlocks,
 * like tiers do for memberships, so changing a product's items applies to
 * earlier buyers at once. Products have no rank: a page asks for one by slug.
 */
import { stringList } from "./tiers.js";

export interface Product {
	slug: string;
	name: string;
	description: string | null;
	/** Provider references, such as `stripe:price_123` or `kofi:shop:1a2b3c`. */
	refs: string[];
	updatedAt: string;
}

export const MAX_PRODUCTS = 100;
const MAX_REFS = 20;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STRIPE_PRICE = /^price_[A-Za-z0-9]{1,200}$/;
const KOFI_CODE = /^[A-Za-z0-9_-]{1,64}$/;

/** A product slug (lowercase letters, digits, `-` and `_`), or null. */
export function parseProductSlug(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim().toLowerCase();
	return SLUG.test(trimmed) ? trimmed : null;
}

/** The reference a Ko-fi shop item gives: `kofi:shop:<direct link code>` (lowercased). */
export function kofiShopRef(code: string): string {
	return `kofi:shop:${code.toLowerCase()}`;
}

export function isKofiShopCode(value: unknown): value is string {
	return typeof value === "string" && KOFI_CODE.test(value);
}

/** The Stripe price IDs among a product's references. */
export function productPrices(product: Pick<Product, "refs">): string[] {
	return product.refs.filter((ref) => ref.startsWith("stripe:")).map((ref) => ref.slice(7));
}

/** The Ko-fi shop item codes among a product's references. */
export function productShopItems(product: Pick<Product, "refs">): string[] {
	return product.refs
		.filter((ref) => ref.startsWith("kofi:shop:"))
		.map((ref) => ref.slice("kofi:shop:".length));
}

export type ProductInputResult =
	| { ok: true; product: Product }
	| {
			ok: false;
			error:
				| "invalid-slug"
				| "invalid-name"
				| "invalid-price"
				| "invalid-shop-item"
				| "too-many-items"
				| "price-in-use"
				| "shop-item-in-use"
				| "used-by-tier"
				| "too-many-products";
			detail?: string;
	  };

/**
 * Validates a product from the admin:
 * `{ slug, name, description?, stripePrices?, kofiShopItems? }`. A price or a
 * shop item belongs to one product, and never to a tier.
 */
export function parseProductInput(
	input: Record<string, unknown>,
	others: readonly Product[],
	tiers: ReadonlyArray<{ slug: string; refs: string[] }>,
	now: Date,
): ProductInputResult {
	const slug = parseProductSlug(input.slug);
	if (!slug) return { ok: false, error: "invalid-slug" };
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (name === "" || name.length > 100) return { ok: false, error: "invalid-name" };
	const description =
		typeof input.description === "string" && input.description.trim() !== ""
			? input.description.trim().slice(0, 500)
			: null;
	const prices = stringList(input.stripePrices);
	if (!prices) return { ok: false, error: "invalid-price" };
	const badPrice = prices.find((price) => !STRIPE_PRICE.test(price));
	if (badPrice) return { ok: false, error: "invalid-price", detail: badPrice };
	const codes = stringList(input.kofiShopItems);
	if (!codes) return { ok: false, error: "invalid-shop-item" };
	const badCode = codes.find((code) => !isKofiShopCode(code));
	if (badCode) return { ok: false, error: "invalid-shop-item", detail: badCode };
	const refs = [
		...new Set([...prices.map((price) => `stripe:${price}`), ...codes.map(kofiShopRef)]),
	];
	if (refs.length > MAX_REFS) return { ok: false, error: "too-many-items" };

	const rest = others.filter((product) => product.slug !== slug);
	if (rest.length >= MAX_PRODUCTS) return { ok: false, error: "too-many-products" };
	for (const ref of refs) {
		const owner = rest.find((product) => product.refs.includes(ref));
		if (owner) {
			return {
				ok: false,
				error: ref.startsWith("stripe:") ? "price-in-use" : "shop-item-in-use",
				detail: owner.slug,
			};
		}
		const tier = tiers.find((item) => item.refs.includes(ref));
		if (tier) return { ok: false, error: "used-by-tier", detail: tier.slug };
	}
	return { ok: true, product: { slug, name, description, refs, updatedAt: now.toISOString() } };
}
