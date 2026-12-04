/**
 * Access an admin grants by hand: a `manual:` grant of a tier or a product,
 * for a site user (by user ID) or for an email address, with an optional end
 * date. It sits in the ledger like a provider's grant, so `access/check`,
 * `getAccess`, `supporters/list`, the sweep, `account/export` and
 * `account/purge` treat it like any other:
 *
 * - the customer is `manual:user-<user id>` (matched by user ID) or
 *   `manual:email-<first 32 hex digits of SHA-256(email)>` (matched by the
 *   reader's proven addresses, like a patron);
 * - the grant is `manual:<customer id>.tier-<slug>` (or `.product-<slug>`),
 *   with the ref `tier:<slug>` (or `product:<slug>`), so granting the same
 *   thing to the same reader again replaces it rather than adding another.
 */
import { sha256, toHex } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { productRef, tierRef } from "./access.js";
import { allProducts, allTiers, stores } from "./context.js";
import { type Customer, type Grant, mergeDocument, normalizeEmail } from "./ledger.js";
import { parseProductSlug } from "./products.js";
import { parseTierSlug } from "./tiers.js";

const USER_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const MANUAL_NOTE_MAX = 200;
const DAY = 86_400_000;
/**
 * The `validUntil` of a manual grant with no end date. Queries for current
 * grants (`supporters/list`, the overview, the widget) compare `validUntil`
 * with now, which a null never passes.
 */
export const NO_END = "9999-12-31T23:59:59.999Z";

export type ManualError =
	| "no-reader"
	| "invalid-user"
	| "invalid-email"
	| "no-item"
	| "unknown-tier"
	| "unknown-product"
	| "invalid-end-date";

export interface ManualGrant {
	reader: { userId: string; email: null } | { userId: null; email: string };
	item: { kind: "tier" | "product"; slug: string };
	/** Access ends at this time (the end of the end date, UTC); null never ends. */
	validUntil: string | null;
	note: string | null;
}

function present(value: unknown): boolean {
	return value !== undefined && value !== null && value !== "";
}

/**
 * An end date `YYYY-MM-DD`: access lasts to the end of that day (UTC), so it
 * must be today or later. Empty: no end.
 */
export function parseEndDate(
	value: unknown,
	now: Date,
): { ok: true; validUntil: string | null } | { ok: false } {
	if (!present(value)) return { ok: true, validUntil: null };
	if (typeof value !== "string") return { ok: false };
	const match = DATE.exec(value.trim());
	if (!match) return { ok: false };
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const start = Date.UTC(year, month - 1, day);
	const check = new Date(start);
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day
	) {
		return { ok: false };
	}
	const end = start + DAY;
	if (end <= now.getTime()) return { ok: false };
	return { ok: true, validUntil: new Date(end).toISOString() };
}

/**
 * Validates `{ userId? | email?, tier? | product?, endsOn?, note? }` against
 * the saved tiers and products. Exactly one reader and one item.
 */
export function parseManualGrant(
	input: Record<string, unknown>,
	tiers: ReadonlyArray<{ slug: string }>,
	products: ReadonlyArray<{ slug: string }>,
	now: Date,
): { ok: true; grant: ManualGrant } | { ok: false; error: ManualError } {
	const hasUser = present(input.userId);
	const hasEmail = present(input.email);
	if (hasUser === hasEmail) return { ok: false, error: "no-reader" };
	let reader: ManualGrant["reader"];
	if (hasUser) {
		const userId = typeof input.userId === "string" ? input.userId.trim() : "";
		if (!USER_ID.test(userId)) return { ok: false, error: "invalid-user" };
		reader = { userId, email: null };
	} else {
		const email = normalizeEmail(input.email);
		if (!email) return { ok: false, error: "invalid-email" };
		reader = { userId: null, email };
	}

	const hasTier = present(input.tier);
	const hasProduct = present(input.product);
	if (hasTier === hasProduct) return { ok: false, error: "no-item" };
	let item: ManualGrant["item"];
	if (hasTier) {
		const slug = parseTierSlug(input.tier);
		if (!slug || !tiers.some((tier) => tier.slug === slug)) {
			return { ok: false, error: "unknown-tier" };
		}
		item = { kind: "tier", slug };
	} else {
		const slug = parseProductSlug(input.product);
		if (!slug || !products.some((product) => product.slug === slug)) {
			return { ok: false, error: "unknown-product" };
		}
		item = { kind: "product", slug };
	}

	const end = parseEndDate(input.endsOn, now);
	if (!end.ok) return { ok: false, error: "invalid-end-date" };
	const note =
		typeof input.note === "string" && input.note.trim() !== ""
			? input.note.trim().replace(/\s+/g, " ").slice(0, MANUAL_NOTE_MAX)
			: null;
	return { ok: true, grant: { reader, item, validUntil: end.validUntil, note } };
}

/** The customer ID a manual grant's reader gets: `user-<id>` or `email-<hash>`. */
export async function manualCustomerId(reader: ManualGrant["reader"]): Promise<string> {
	if (reader.userId !== null) return `user-${reader.userId}`;
	return `email-${toHex(await sha256(reader.email)).slice(0, 32)}`;
}

/** Writes the customer and the grant. Granting the same item again replaces it, revocation included. */
export async function writeManualGrant(
	ctx: PluginContext,
	parsed: ManualGrant,
	grantedBy: string | null,
	now: Date,
): Promise<{ key: string; created: boolean }> {
	const { customers, grants } = stores(ctx);
	const customerId = await manualCustomerId(parsed.reader);
	const customer = `manual:${customerId}`;
	const key = `manual:${customerId}.${parsed.item.kind}-${parsed.item.slug}`;
	const stamp = now.toISOString();
	const fresh: Customer = {
		provider: "manual",
		providerId: customerId,
		email: parsed.reader.email,
		userId: parsed.reader.userId,
		createdAt: stamp,
		updatedAt: stamp,
	};
	const [existing] = await Promise.all([
		grants.get(key),
		mergeDocument(customers, customer, fresh, { updatedAt: stamp }),
	]);
	const grant: Grant = {
		provider: "manual",
		kind: parsed.item.kind === "tier" ? "membership" : "product",
		sourceId: key.slice("manual:".length),
		customer,
		refs: [parsed.item.kind === "tier" ? tierRef(parsed.item.slug) : productRef(parsed.item.slug)],
		status: "active",
		providerStatus: "manual",
		validUntil: parsed.validUntil ?? NO_END,
		periodEnd: parsed.validUntil,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: now.getTime(),
		revokedReason: null,
		revokedAt: null,
		note: parsed.note,
		grantedBy,
		createdAt: existing?.createdAt ?? stamp,
		updatedAt: stamp,
	};
	await grants.put(key, grant);
	return { key, created: existing === null };
}

/** Admin route: `{ userId? | email?, tier? | product?, endsOn?, note? }`. */
export async function grantManually(
	input: Record<string, unknown>,
	admin: { id: string } | undefined,
	ctx: PluginContext,
) {
	const now = new Date();
	const [tiers, products] = await Promise.all([allTiers(ctx), allProducts(ctx)]);
	const parsed = parseManualGrant(input, tiers, products, now);
	if (!parsed.ok) return parsed;
	const written = await writeManualGrant(ctx, parsed.grant, admin?.id ?? null, now);
	return {
		ok: true,
		grant: written.key,
		created: written.created,
		validUntil: parsed.grant.validUntil,
	};
}
