/**
 * Supporters, for the site: who holds a tier (so site code can email them,
 * for example about early access), readers' choice to opt out of those
 * emails, and the opt-in public supporter wall of Ko-fi donations.
 */
import type { PluginContext } from "emdash/plugin";
import { isActive, tiersOf } from "./access.js";
import { allTiers, stores } from "./context.js";
import { type Customer, normalizeEmail } from "./ledger.js";
import { linkedEmailKey } from "./links.js";
import { loadSettings } from "./settings.js";
import { parseTierSlug } from "./tiers.js";

/** A reader's choices (`preferences` collection), keyed by user ID. */
export interface Preference {
	userId: string;
	/** The account email when the choice was saved, lowercased, so supporters matched by email are excluded too. */
	email: string | null;
	/** False when the reader opted out of supporter emails. */
	supporterEmails: boolean;
	updatedAt: string;
}

/**
 * Grants read per `supporters/list` page. A page's addresses go into one
 * `in` query, and D1 allows about 100 bound parameters a statement.
 */
const SUPPORTERS_PAGE = 50;
/** Entries the wall returns at most. */
const WALL_MAX = 50;
/**
 * Account emails one `supporters/list` call looks up (`ctx.users.get`, one
 * bridge call each) for memberships linked to a user but to no address
 * (access granted by hand to a user ID). A page that needs more stops early
 * and its cursor continues on the same page.
 */
export const USER_LOOKUPS = 12;

/**
 * The route's cursor: EmDash's storage cursor (base64, never a dot), or
 * `s<skip>.<storage cursor>` to continue part-way through a page.
 */
function parseCursor(value: unknown): { storage: string | null; skip: number } {
	if (typeof value !== "string" || value === "") return { storage: null, skip: 0 };
	const match = /^s(\d{1,3})\.(.*)$/s.exec(value);
	if (!match) return { storage: value, skip: 0 };
	return { storage: match[2] || null, skip: Number(match[1]) };
}

type RouteUser = { id: string; email: string } | undefined;

/** Signed-in readers: `{ supporterEmails? }` sets the choice; returns the current one. */
export async function emailPreferences(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) {
	if (!user) return { ok: false, error: "sign-in" };
	const { preferences } = stores(ctx);
	if (input.supporterEmails !== undefined) {
		if (typeof input.supporterEmails !== "boolean") return { ok: false, error: "invalid-value" };
		await preferences.put(user.id, {
			userId: user.id,
			email: normalizeEmail(user.email),
			supporterEmails: input.supporterEmails,
			updatedAt: new Date().toISOString(),
		});
		return { ok: true, supporterEmails: input.supporterEmails };
	}
	const stored = await preferences.get(user.id);
	return { ok: true, supporterEmails: stored?.supporterEmails ?? true };
}

export interface SupporterEntry {
	/** The site user, when the payment is linked to one (directly or by a linked email). */
	userId: string | null;
	/** The address the supporter pays with. */
	email: string | null;
	/** Slugs of the tiers this membership gives that meet the requested tier. */
	tiers: string[];
}

/**
 * Hub-only: `{ tier?, cursor? }` → current holders of `tier` or a higher one
 * (any tier without it), one page of memberships at a time, without readers
 * who opted out. A reader with several memberships can appear on more than
 * one page: dedupe by user ID and email.
 */
export async function supportersList(input: Record<string, unknown>, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.supporterEmails) return { ok: false, error: "disabled" };
	const anyTier = input.tier === undefined || input.tier === null || input.tier === "";
	const slug = anyTier ? null : parseTierSlug(input.tier);
	const tiers = await allTiers(ctx);
	const required = slug ? tiers.find((tier) => tier.slug === slug) : null;
	if (!anyTier && !required) return { ok: false, error: "unknown-tier" };
	const qualifying = tiers.filter((tier) => !required || tier.rank >= required.rank);

	const { grants, customers, linkedEmails, preferences } = stores(ctx);
	const now = new Date();
	const at = parseCursor(input.cursor);
	const page = await grants.query({
		where: { status: "active", validUntil: { gt: now.toISOString() } },
		limit: SUPPORTERS_PAGE,
		...(at.storage ? { cursor: at.storage } : {}),
	});
	const holding = page.items
		.map((item, index) => ({
			index,
			grant: item.data,
			tiers: tiersOf(item.data, qualifying).map((tier) => tier.slug),
		}))
		.filter((item) => item.index >= at.skip && item.tiers.length > 0 && isActive(item.grant, now));
	let next = page.hasMore ? (page.cursor ?? null) : null;
	if (holding.length === 0) return { ok: true, supporters: [], cursor: next };

	const found = await customers.getMany([...new Set(holding.map((item) => item.grant.customer))]);
	const emails = [
		...new Set(
			[...found.values()]
				.map((customer: Customer) => customer.email)
				.filter((email): email is string => email !== null),
		),
	];
	// Addresses readers linked to their accounts tell whose membership it is.
	const emailKeys = new Map(
		await Promise.all(emails.map(async (email) => [email, await linkedEmailKey(email)] as const)),
	);
	const linked =
		emails.length > 0 ? await linkedEmails.getMany([...emailKeys.values()]) : new Map();
	const userOf = (customer: Customer): string | null => {
		if (customer.userId) return customer.userId;
		const key = customer.email ? emailKeys.get(customer.email) : undefined;
		const link = key ? linked.get(key) : undefined;
		return link?.status === "confirmed" ? link.userId : null;
	};
	let entries = holding.flatMap(({ index, grant, tiers: held }) => {
		const customer = found.get(grant.customer);
		if (!customer) return [];
		return [{ index, userId: userOf(customer), email: customer.email, tiers: held }];
	});

	// Memberships of a user with no address (granted by hand to a user ID):
	// the account's email, read live, at most USER_LOOKUPS a call.
	const users = ctx.users;
	if (users) {
		const wanted: string[] = [];
		for (const [position, entry] of entries.entries()) {
			if (entry.email !== null || entry.userId === null || wanted.includes(entry.userId)) continue;
			if (wanted.length === USER_LOOKUPS) {
				// Continue on this page, from this membership, in the next call.
				next = `s${entry.index}.${at.storage ?? ""}`;
				entries = entries.slice(0, position);
				break;
			}
			wanted.push(entry.userId);
		}
		const accounts = await Promise.all(wanted.map((id) => users.get(id)));
		const accountEmail = new Map(
			wanted.map((id, index) => [id, normalizeEmail(accounts[index]?.email)] as const),
		);
		entries = entries.map((entry) =>
			entry.email === null && entry.userId !== null
				? { ...entry, email: accountEmail.get(entry.userId) ?? null }
				: entry,
		);
	}

	// Opt-outs: by user, and by the account email a reader saved them with.
	const userIds = [...new Set(entries.map((entry) => entry.userId).filter((id) => id !== null))];
	const [byUser, byEmail] = await Promise.all([
		userIds.length > 0 ? preferences.getMany(userIds as string[]) : new Map(),
		emails.length > 0
			? preferences.query({ where: { email: { in: emails } }, limit: SUPPORTERS_PAGE })
			: { items: [] },
	]);
	const optedOut = byEmail.items.filter((item) => item.data.supporterEmails === false);
	const optedOutEmails = new Set(optedOut.map((item) => item.data.email));
	const optedOutUsers = new Set(optedOut.map((item) => item.data.userId));
	for (const [id, preference] of byUser) {
		if (preference.supporterEmails === false) optedOutUsers.add(id);
	}
	const supporters: SupporterEntry[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (entry.userId && optedOutUsers.has(entry.userId)) continue;
		if (entry.email && optedOutEmails.has(entry.email)) continue;
		const key = `${entry.userId ?? ""}|${entry.email ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		supporters.push({ userId: entry.userId, email: entry.email, tiers: entry.tiers });
	}
	return { ok: true, supporters, cursor: next };
}

/**
 * Public: `{ limit? }` → the newest public Ko-fi donations, names and
 * messages only, when the site turned the wall on (`supporterWall`).
 */
export async function supporterWall(input: Record<string, unknown>, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.supporterWall) return { enabled: false, supporters: [] };
	const asked = typeof input.limit === "string" ? Number(input.limit) : input.limit;
	const limit =
		typeof asked === "number" && Number.isInteger(asked) && asked > 0
			? Math.min(asked, WALL_MAX)
			: 20;
	const page = await stores(ctx).orders.query({
		where: { visibility: "public" },
		orderBy: { paidAt: "desc" },
		limit,
	});
	return {
		enabled: true,
		supporters: page.items
			.filter((item) => item.data.visibility === "public" && item.data.name)
			.map((item) => ({ name: item.data.name, message: item.data.message })),
	};
}
