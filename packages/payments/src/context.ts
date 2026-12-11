/**
 * Plugin-context helpers shared by the route and task handlers: typed
 * storage, small responses, and a reader's ledger.
 */
import {
	type LimitDoc,
	type StoreQueryOptions,
	type TypedStore,
	typedStore,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { pluginResponse } from "emdash/plugin";
import { applyHold, mayBeHeld } from "./access.js";
import type { FeedToken } from "./feeds.js";
import {
	type Customer,
	type EventRecord,
	type Grant,
	normalizeEmail,
	type Order,
} from "./ledger.js";
import { type LinkedEmail, MAX_LINKED_EMAILS } from "./links.js";
import { currentHold } from "./patreon-record.js";
import type { Product } from "./products.js";
import type { Preference } from "./supporters.js";
import { sortTiers, type Tier } from "./tiers.js";
import type { Tombstone } from "./tombstones.js";

/** Documents one storage query returns at most (EmDash caps `limit` at 100). */
export const PAGE = 100;
/**
 * Values in one `in` list. D1 allows about 100 bound parameters a statement
 * (P43), and the query adds its own (plugin, collection, other fields, limit
 * and the cursor's values).
 */
export const IN_CHUNK = 50;
/**
 * Storage reads `readerLedger` may make by default: 3 for the customers and
 * linked emails of a typical reader, the rest for pages of grants (100 each).
 */
export const LEDGER_CALLS = 10;

/** A bridge-call budget for one invocation (sandboxed plugins get 30, P4). */
export class Calls {
	constructor(public left: number) {}
	/** Takes `count` calls if that many are left; false otherwise. */
	take(count = 1): boolean {
		if (this.left < count) return false;
		this.left -= count;
		return true;
	}
	/** Counts calls that are made whatever is left (writes that must happen). */
	use(count = 1): void {
		this.left -= count;
	}
}

/** Splits `values` into lists of at most `size`. */
export function chunks<T>(values: readonly T[], size = IN_CHUNK): T[][] {
	const out: T[][] = [];
	for (let start = 0; start < values.length; start += size) {
		out.push(values.slice(start, start + size));
	}
	return out;
}

/** An equality or `in` condition for up to `IN_CHUNK` values. */
export function oneOf(values: readonly string[]): string | { in: string[] } {
	return values.length === 1 ? (values[0] as string) : { in: [...values] };
}

/**
 * Reads every page of a query, 100 documents a call, while `calls` lasts.
 * `complete` is false when the budget ran out before the last page.
 */
export async function readPages<T>(
	store: TypedStore<T>,
	query: Omit<StoreQueryOptions, "limit" | "cursor">,
	calls: Calls,
): Promise<{ items: Array<{ id: string; data: T }>; complete: boolean }> {
	const items: Array<{ id: string; data: T }> = [];
	let cursor: string | undefined;
	for (;;) {
		if (!calls.take()) return { items, complete: false };
		const page = await store.query({ ...query, limit: PAGE, ...(cursor ? { cursor } : {}) });
		items.push(...page.items);
		if (!page.hasMore || !page.cursor) return { items, complete: true };
		cursor = page.cursor;
	}
}

export function stores(ctx: PluginContext) {
	return {
		events: typedStore<EventRecord>(ctx.storage.events),
		customers: typedStore<Customer>(ctx.storage.customers),
		grants: typedStore<Grant>(ctx.storage.grants),
		tiers: typedStore<Tier>(ctx.storage.tiers),
		limits: typedStore<LimitDoc>(ctx.storage.limits),
		linkedEmails: typedStore<LinkedEmail>(ctx.storage.linked_emails),
		orders: typedStore<Order>(ctx.storage.orders),
		products: typedStore<Product>(ctx.storage.products),
		preferences: typedStore<Preference>(ctx.storage.preferences),
		feedTokens: typedStore<FeedToken>(ctx.storage.feed_tokens),
		tombstones: typedStore<Tombstone>(ctx.storage.tombstones),
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain-text response for raw routes (webhooks). */
export function text(status: number, body: string) {
	return pluginResponse({
		status,
		headers: { "content-type": "text/plain; charset=utf-8" },
		body: { kind: "text", value: body },
	});
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function siteName(ctx: PluginContext): string {
	if (ctx.site.name?.trim()) return ctx.site.name.trim();
	try {
		return new URL(ctx.site.url).host;
	} catch {
		return "this site";
	}
}

export function absoluteUrl(ctx: PluginContext, pathOrUrl: string): string {
	return /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : ctx.url(pathOrUrl);
}

export async function allTiers(ctx: PluginContext): Promise<Tier[]> {
	const { items } = await stores(ctx).tiers.query({ limit: 100 });
	return sortTiers(items.map((item) => ({ ...item.data, slug: item.id })));
}

export async function allProducts(ctx: PluginContext): Promise<Product[]> {
	const { items } = await stores(ctx).products.query({ limit: 100 });
	return items
		.map((item) => ({ ...item.data, slug: item.id }))
		.sort((a, b) => a.slug.localeCompare(b.slug));
}

export interface Reader {
	userId: string | null;
	/** An address the reader has proven (their account email), lowercased. */
	email: string | null;
}

export function readerFrom(input: Record<string, unknown>): Reader {
	const userId =
		typeof input.userId === "string" && input.userId.trim() !== "" ? input.userId.trim() : null;
	return { userId, email: normalizeEmail(input.email) };
}

export interface ReaderLedger {
	customers: Array<{ id: string; data: Customer }>;
	/**
	 * The customers' grants: with `grants: "access"` (the default) only those
	 * that can give access (status `active`), newest first; with `"all"`,
	 * every one.
	 */
	grants: Grant[];
	/** The reader's confirmed linked addresses. */
	linkedEmails: Array<{ id: string; data: LinkedEmail }>;
	/** Every address the reader has proven: the account email and confirmed linked emails. */
	emails: string[];
	/** False when the call budget ran out before every customer and grant was read. */
	complete: boolean;
	/** False when the budget ran out before every customer was read. */
	customersComplete: boolean;
	/** False when it ran out before every grant of the customers read was read. */
	grantsComplete: boolean;
}

export interface LedgerOptions {
	/** `access` (default): grants that can give access; `all`: every grant; `none`: no grants. */
	grants?: "access" | "all" | "none";
	/** The calls the read may make; `LEDGER_CALLS` by default. */
	calls?: Calls;
	/**
	 * At most this many of them for pages of customers, so some are left for
	 * their grants (`account/purge` works through a reader with very many
	 * customers a few hundred at a time).
	 */
	customerCalls?: number;
}

/**
 * A reader's customers and grants: customers linked to their user ID, and
 * customers with one of their proven addresses (the account email the site
 * passes, and confirmed linked emails) that aren't linked to another user.
 *
 * Customers are read 100 a call, and their grants by lists of 50 customers
 * (D1's parameter limit, P43), 100 a call, newest first, for as long as the
 * call budget lasts (`complete` says whether everything was read). With the
 * default budget an access check counts a reader's newest 600 or so current
 * grants; older ones beyond that aren't counted.
 *
 * With `grants: "access"`, Patreon grants held while the Patreon connection
 * is broken come back with the hold's end as their `validUntil`
 * (`applyHold`). The hold is read (one call, cached in memory for a minute)
 * only when the reader has a Patreon grant past its end that is still
 * marked active.
 */
export async function readerLedger(
	ctx: PluginContext,
	reader: Reader,
	options: LedgerOptions = {},
): Promise<ReaderLedger> {
	const mode = options.grants ?? "access";
	const calls = options.calls ?? new Calls(LEDGER_CALLS);
	const { customers, grants, linkedEmails } = stores(ctx);
	const customerCalls = new Calls(Math.min(calls.left, options.customerCalls ?? calls.left));
	const customerBudget = customerCalls.left;
	let customersComplete = true;
	const [byUser, linked] = await Promise.all([
		reader.userId
			? readPages(customers, { where: { userId: reader.userId } }, customerCalls)
			: { items: [], complete: true },
		reader.userId && calls.take()
			? linkedEmails.query({
					where: { userId: reader.userId },
					limit: MAX_LINKED_EMAILS * 2,
				})
			: null,
	]);
	if (!byUser.complete || (reader.userId && !linked)) customersComplete = false;
	const confirmed = (linked?.items ?? []).filter(
		(item) => item.data.status === "confirmed" && item.data.userId === reader.userId,
	);
	const emails = [
		...new Set(
			[reader.email, ...confirmed.map((item) => item.data.email)].filter(
				(email): email is string => typeof email === "string",
			),
		),
	];
	const byEmail =
		emails.length > 0
			? await readPages(customers, { where: { email: oneOf(emails) } }, customerCalls)
			: { items: [], complete: true };
	if (!byEmail.complete) customersComplete = false;
	calls.use(customerBudget - customerCalls.left);
	let grantsComplete = true;
	const found = new Map<string, Customer>();
	for (const item of byUser.items) found.set(item.id, item.data);
	for (const item of byEmail.items) {
		if (item.data.userId === null || item.data.userId === reader.userId) {
			found.set(item.id, item.data);
		}
	}
	const ids = [...found.keys()];
	const granted: Grant[] = [];
	if (mode !== "none") {
		for (const chunk of chunks(ids)) {
			const page = await readPages(
				grants,
				{
					where: {
						customer: oneOf(chunk),
						...(mode === "access" ? { status: "active" } : {}),
					},
					orderBy: { createdAt: "desc" },
				},
				calls,
			);
			granted.push(...page.items.map((item) => item.data));
			if (!page.complete) {
				grantsComplete = false;
				break;
			}
		}
	}
	const now = new Date();
	const held =
		mode === "access" && granted.some((grant) => mayBeHeld(grant, now))
			? applyHold(granted, await currentHold(ctx, now.getTime(), calls), now)
			: granted;
	return {
		customers: [...found].map(([id, data]) => ({ id, data })),
		grants: held,
		linkedEmails: confirmed,
		emails,
		complete: customersComplete && grantsComplete,
		customersComplete,
		grantsComplete,
	};
}
