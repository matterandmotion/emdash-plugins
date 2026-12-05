/**
 * Plugin-context helpers shared by the route and task handlers: typed
 * storage, small responses, and a reader's ledger.
 */
import { type LimitDoc, typedStore } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { pluginResponse } from "emdash/plugin";
import type { FeedToken } from "./feeds.js";
import {
	type Customer,
	type EventRecord,
	type Grant,
	normalizeEmail,
	type Order,
} from "./ledger.js";
import { type LinkedEmail, MAX_LINKED_EMAILS } from "./links.js";
import type { Product } from "./products.js";
import type { Preference } from "./supporters.js";
import { sortTiers, type Tier } from "./tiers.js";

/** Customers and grants read for one reader. */
const MAX_CUSTOMERS = 50;
const MAX_GRANTS = 100;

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
	grants: Grant[];
	/** The reader's confirmed linked addresses. */
	linkedEmails: Array<{ id: string; data: LinkedEmail }>;
	/** Every address the reader has proven: the account email and confirmed linked emails. */
	emails: string[];
}

/**
 * A reader's customers and grants: customers linked to their user ID, and
 * customers with one of their proven addresses (the account email the site
 * passes, and confirmed linked emails) that aren't linked to another user.
 */
export async function readerLedger(ctx: PluginContext, reader: Reader): Promise<ReaderLedger> {
	const { customers, grants, linkedEmails } = stores(ctx);
	const [byUser, linked] = await Promise.all([
		reader.userId
			? customers.query({ where: { userId: reader.userId }, limit: MAX_CUSTOMERS })
			: null,
		reader.userId
			? linkedEmails.query({
					where: { userId: reader.userId },
					limit: MAX_LINKED_EMAILS * 2,
				})
			: null,
	]);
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
			? await customers.query({
					where: { email: emails.length === 1 ? (emails[0] as string) : { in: emails } },
					limit: MAX_CUSTOMERS,
				})
			: null;
	const found = new Map<string, Customer>();
	for (const item of byUser?.items ?? []) found.set(item.id, item.data);
	for (const item of byEmail?.items ?? []) {
		if (item.data.userId === null || item.data.userId === reader.userId) {
			found.set(item.id, item.data);
		}
	}
	const ids = [...found.keys()];
	const granted =
		ids.length > 0
			? await grants.query({ where: { customer: { in: ids } }, limit: MAX_GRANTS })
			: { items: [] };
	return {
		customers: [...found].map(([id, data]) => ({ id, data })),
		grants: granted.items.map((item) => item.data),
		linkedEmails: confirmed,
		emails,
	};
}
