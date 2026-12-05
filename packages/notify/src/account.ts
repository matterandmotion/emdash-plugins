/**
 * The purge-target routes `account/export` and `account/purge`
 * (`{ userId, email? }`, the shape `emdash-readers` sends).
 *
 * A reader's data in notify is found two ways:
 * - by the account email: every subscription of that address, and the
 *   supporter emails waiting for it;
 * - by the user ID: the `supporters` records and waiting supporter emails of
 *   the reader's other addresses (linked, Patreon, Ko-fi, guest), which carry
 *   a keyed hash of the user ID when site code named the user while queueing
 *   (`sendSupporterEmails()` does, from `emdash-payments`' `supporters/list`).
 *
 * Purging deletes all of it, but first keeps a keyed hash of each address
 * that had stopped supporter emails, bounced or complained (`suppressions`),
 * so an address that comes back (a pledge outlives the account) isn't emailed
 * again. Bridge calls: nine at most per purge.
 */
import type { TypedStore } from "@matterandmotion/emdash-plugin-toolkit";
import { describeScope, SUPPORTERS_SCOPE } from "./scopes.js";
import type { Subscription } from "./subscriptions.js";
import {
	type Delivery,
	type SupporterMessage,
	type Suppression,
	suppressionId,
	userKey,
} from "./supporters.js";
import { normalizeEmail } from "./tokens.js";

/** Documents read per lookup; a purge that finds more answers `incomplete`. */
const PAGE = 100;

export interface AccountStores {
	subscriptions: TypedStore<Subscription>;
	deliveries: TypedStore<Delivery>;
	messages: TypedStore<SupporterMessage>;
	suppressions: TypedStore<Suppression>;
}

export interface AccountRef {
	email: string | null;
	userId: string | null;
}

export function readAccount(input: Record<string, unknown>): AccountRef {
	const userId =
		typeof input.userId === "string" && input.userId.length > 0 && input.userId.length <= 200
			? input.userId
			: null;
	return { email: normalizeEmail(input.email), userId };
}

type Item<T> = { id: string; data: T };

interface Found {
	subscriptions: Array<Item<Subscription>>;
	/** Waiting supporter emails (finished ones keep no address and no user). */
	deliveries: Array<Item<Delivery>>;
	/** False when a lookup had more than one page. */
	complete: boolean;
}

function unique<T>(...lists: Array<Array<Item<T>>>): Array<Item<T>> {
	const byId = new Map<string, Item<T>>();
	for (const item of lists.flat()) byId.set(item.id, item);
	return [...byId.values()];
}

/**
 * Four queries, run together, and a fifth for supporter emails waiting for
 * the reader's other addresses that were queued before the user was known.
 */
async function find(stores: AccountStores, account: AccountRef, linkKey: string): Promise<Found> {
	const user = account.userId ? await userKey(linkKey, account.userId) : null;
	const none = { items: [], hasMore: false };
	const { email } = account;
	const [byEmail, byUser, waitingByEmail, waitingByUser] = await Promise.all([
		email ? stores.subscriptions.query({ where: { email }, limit: PAGE }) : none,
		user ? stores.subscriptions.query({ where: { user }, limit: PAGE }) : none,
		email ? stores.deliveries.query({ where: { email }, limit: PAGE }) : none,
		user ? stores.deliveries.query({ where: { user }, limit: PAGE }) : none,
	]);
	const others = [
		...new Set(byUser.items.map((item) => item.data.email).filter((other) => other !== email)),
	];
	const waitingForOthers =
		others.length > 0
			? await stores.deliveries.query({ where: { email: { in: others } }, limit: PAGE })
			: none;
	const pages = [byEmail, byUser, waitingByEmail, waitingByUser, waitingForOthers];
	return {
		subscriptions: unique<Subscription>(byEmail.items, byUser.items),
		deliveries: unique<Delivery>(
			waitingByEmail.items,
			waitingByUser.items,
			waitingForOthers.items,
		).filter((item) => item.data.status === "queued"),
		complete: !pages.some((page) => page.hasMore),
	};
}

/**
 * The opt-out to keep for each address being deleted: its `supporters`
 * record's status when that isn't active, otherwise (no such record) a bounce
 * or complaint on any of its subscriptions.
 */
export function suppressionsFor(
	items: ReadonlyArray<Item<Subscription>>,
): Map<string, Suppression> {
	const byEmail = new Map<string, Subscription[]>();
	for (const { data } of items) byEmail.set(data.email, [...(byEmail.get(data.email) ?? []), data]);
	const kept = new Map<string, Suppression>();
	for (const [email, records] of byEmail) {
		const supporters = records.find((record) => record.scope === SUPPORTERS_SCOPE);
		if (supporters) {
			const { status } = supporters;
			if (status === "unsubscribed" || status === "bounced" || status === "complained") {
				kept.set(email, { status, since: supporters.updatedAt });
			}
			continue;
		}
		const worst =
			records.find((record) => record.status === "complained") ??
			records.find((record) => record.status === "bounced");
		if (worst && (worst.status === "complained" || worst.status === "bounced")) {
			kept.set(email, { status: worst.status, since: worst.updatedAt });
		}
	}
	return kept;
}

export async function exportAccount(stores: AccountStores, account: AccountRef, linkKey: string) {
	if (!account.email && !account.userId) {
		return {
			ok: true as const,
			data: { email: null, subscriptions: [], supporterEmails: [], suppression: null },
		};
	}
	const [found, suppression] = await Promise.all([
		find(stores, account, linkKey),
		account.email
			? stores.suppressions.get(await suppressionId(linkKey, account.email))
			: Promise.resolve(null),
	]);
	const titles =
		found.deliveries.length > 0
			? await stores.messages.getMany([
					...new Set(found.deliveries.map((item) => item.data.message)),
				])
			: new Map<string, SupporterMessage>();
	return {
		ok: true as const,
		data: {
			email: account.email,
			subscriptions: found.subscriptions.map(({ data }) => ({
				email: data.email,
				scope: data.scope,
				label: describeScope(data.scope),
				status: data.status,
				createdAt: data.createdAt,
				updatedAt: data.updatedAt,
				confirmedAt: data.confirmedAt,
				confirmationSentAt: data.confirmationSentAt,
			})),
			// Sent ones keep no address, so only waiting ones can be listed.
			supporterEmails: found.deliveries.map(({ data }) => ({
				email: data.email,
				title: titles.get(data.message)?.title ?? null,
				status: data.status,
				queuedAt: data.queuedAt,
			})),
			// An opt-out kept from an earlier account deletion (no address is stored with it).
			suppression: suppression ? { status: suppression.status, since: suppression.since } : null,
		},
	};
}

export type PurgeAnswer =
	| {
			ok: true;
			deleted: { subscriptions: number; deliveries: number };
			/** Opt-outs kept as hashes. */
			suppressed: number;
	  }
	| {
			ok: false;
			error: "incomplete";
			deleted: { subscriptions: number; deliveries: number };
			suppressed: number;
	  };

export async function purgeAccount(
	stores: AccountStores,
	account: AccountRef,
	linkKey: string,
): Promise<PurgeAnswer> {
	if (!account.email && !account.userId) {
		return { ok: true, deleted: { subscriptions: 0, deliveries: 0 }, suppressed: 0 };
	}
	const found = await find(stores, account, linkKey);
	// Opt-outs first, so a purge cut short never loses one.
	const kept = suppressionsFor(found.subscriptions);
	if (kept.size > 0) {
		await stores.suppressions.putMany(
			await Promise.all(
				[...kept].map(async ([email, data]) => ({ id: await suppressionId(linkKey, email), data })),
			),
		);
	}
	const [subscriptions, deliveries] = await Promise.all([
		found.subscriptions.length > 0
			? stores.subscriptions.deleteMany(found.subscriptions.map((item) => item.id))
			: 0,
		found.deliveries.length > 0
			? stores.deliveries.deleteMany(found.deliveries.map((item) => item.id))
			: 0,
	]);
	const deleted = { subscriptions, deliveries };
	// More than a page: the caller calls again (emdash-readers does) until it's done.
	if (!found.complete) return { ok: false, error: "incomplete", deleted, suppressed: kept.size };
	return { ok: true, deleted, suppressed: kept.size };
}
