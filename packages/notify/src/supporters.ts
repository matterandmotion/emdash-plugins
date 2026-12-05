/**
 * Emails to supporters, queued by site code (`supporters/queue`) and sent by
 * the `supporters` cron task.
 *
 * Plugins can't call each other, so trusted site code joins the pieces: it
 * reads what opened (for example `emdash-releases`' `gated/opened`), lists
 * the supporters (for example `emdash-payments`' `supporters/list`) and hands
 * notify one message and up to 50 addresses at a time. Notify then:
 *
 * - **dedupes per message**: one delivery per (message key, address), and
 *   per (message key, site user) when the caller names the user, with IDs
 *   that are keyed hashes, so queueing the same message again never sends it
 *   twice to anyone, even after the address itself is gone from storage;
 * - **keeps its own scope**: each address gets a `supporters` subscription
 *   record, so a supporter can stop these emails (the manage page, or one
 *   click in the mail app through `List-Unsubscribe`) without leaving the
 *   public announcements, and the other way round;
 * - **sends from a queue** within the sandbox budget, checking the opt-out
 *   again just before sending, and dropping messages past their expiry;
 * - **forgets addresses once sent**: a finished delivery keeps only its
 *   hashed ID, for the dedupe;
 * - **knows whose they are**: when the caller names the site user, the
 *   address's `supporters` record and its queued deliveries carry a keyed
 *   hash of the user ID, so account deletion finds them whichever address
 *   (linked, Patreon, Ko-fi, guest) they were queued for;
 * - **keeps opt-outs after deletion**: `account/purge` leaves a keyed hash of
 *   each address that had stopped supporter emails, bounced or complained
 *   (`suppressions`), and queueing honours it.
 *
 * `supporters/task` keeps the site task's progress and a lease, so two runs
 * of the task never overlap.
 */
import {
	hmacSha256,
	sha256,
	type TimeBudget,
	type TypedStore,
	toHex,
} from "@matterandmotion/emdash-plugin-toolkit";
import { type CallBudget, unlimited } from "./budget.js";
import type { Mailer } from "./mailer.js";
import { fillTemplate, supporterMessage } from "./messages.js";
import { redactError } from "./redact.js";
import { BATCH_LIMIT, type OutgoingEmail, type SendResult } from "./resend.js";
import { SUPPORTERS_SCOPE } from "./scopes.js";
import type { NotifySettings } from "./settings.js";
import type { Subscription, SubscriptionStatus } from "./subscriptions.js";
import { normalizeEmail, signToken, subscriptionId } from "./tokens.js";

/** One message to supporters, keyed by the hash of the caller's key. */
export interface SupporterMessage {
	key: string;
	subject: string;
	intro: string;
	title: string;
	/** Absolute URL. */
	url: string;
	/** After this, queued deliveries are dropped (for early access: the public release). */
	expiresAt: string | null;
	createdAt: string;
	updatedAt: string;
}

/**
 * - `queued`: waiting to be sent;
 * - `sent`, `skipped` (opted out, or the message expired), `failed`: finished;
 * - `alias`: marks the message as sent to a site user, so another address of
 *   the same user is skipped. Never sent.
 */
export type DeliveryStatus = "queued" | "sent" | "skipped" | "failed" | "alias";

export interface Delivery {
	/** The message's document ID. */
	message: string;
	/** The address while queued; null once finished. */
	email: string | null;
	/** While queued: the keyed hash of the site user it was queued for (`userKey`), if known. */
	user?: string | null;
	/**
	 * Resend only, while queued: the idempotency key of the batch it went out
	 * in, saved before the request. A retry sends that batch's deliveries
	 * alone, under the same key.
	 */
	batch?: string | null;
	status: DeliveryStatus;
	queuedAt: string;
	finishedAt: string | null;
	attempts: number;
	/** The last error, without email addresses. */
	lastError: string | null;
}

/**
 * An opt-out kept after account deletion, keyed by `suppressionId` (a hash of
 * the address under the link key). It holds no address.
 */
export interface Suppression {
	status: "unsubscribed" | "bounced" | "complained";
	/** When the address stopped supporter emails. */
	since: string;
}

export interface SupporterStores {
	messages: TypedStore<SupporterMessage>;
	deliveries: TypedStore<Delivery>;
	subscriptions: TypedStore<Subscription>;
	suppressions: TypedStore<Suppression>;
}

/** Recipients one `supporters/queue` call takes. */
export const QUEUE_LIMIT = 50;
/** Emails a drain run sends through the site's email at most (two bridge calls each). */
export const SITE_SEND_LIMIT = 10;
/** Resend batches a drain run sends at most (six bridge calls each). */
export const RESEND_BATCHES = 2;
/** Bridge calls one Resend round needs: the page, its messages and records, a save, the request, the results. */
const RESEND_ROUND_CALLS = 6;
/** Bridge calls before the first email through the site's email: the page, its messages and records, the skips. */
const SITE_ROUND_CALLS = 4;
/** Bridge calls kept for the end of a run: a failed send's save and one log line. */
const RESERVE_CALLS = 2;
/** Bridge calls an idle run spends at most on deleting old deliveries. */
export const PRUNE_CALLS = 8;
/** Failed sends before a delivery is given up. */
export const MAX_ATTEMPTS = 5;
/** Finished deliveries and messages are kept this long, for the dedupe. */
export const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const SITE_SEND_MARGIN_MS = 5000;

export const DEFAULT_SUBJECT = "{title} — {site}";
export const DEFAULT_INTRO = "For supporters:";

// ── IDs ────────────────────────────────────────────────────────────────────

export async function messageId(key: string): Promise<string> {
	return toHex(await sha256(`message\n${key}`)).slice(0, 32);
}

/**
 * A delivery's ID: a hash under the site's link key, so a finished delivery
 * still dedupes without keeping the address in a form anyone can read back.
 */
export async function deliveryId(
	linkKey: string,
	key: string,
	who: { email: string } | { userId: string },
): Promise<string> {
	const subject = "email" in who ? `email:${who.email}` : `user:${who.userId}`;
	return toHex(await hmacSha256(linkKey, `delivery\n${key}\n${subject}`)).slice(0, 32);
}

/** A keyed hash of a site user ID, stored on what notify holds for that user. */
export async function userKey(linkKey: string, userId: string): Promise<string> {
	return toHex(await hmacSha256(linkKey, `user\n${userId}`)).slice(0, 32);
}

/** The ID of an address's opt-out kept after account deletion. */
export async function suppressionId(linkKey: string, email: string): Promise<string> {
	return toHex(await hmacSha256(linkKey, `suppressed\n${email}`)).slice(0, 32);
}

/** A Resend batch's idempotency key: a hash of the deliveries in it. */
export async function batchKey(ids: readonly string[]): Promise<string> {
	return `supporters/${toHex(await sha256(`batch\n${[...ids].sort().join("\n")}`)).slice(0, 32)}`;
}

// ── Input ──────────────────────────────────────────────────────────────────

const KEY = /^[A-Za-z0-9_.:/-]{1,200}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters from titles
const CONTROL = /[\u0000-\u001f\u007f]+/g;

function line(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const cleaned = value.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
	return cleaned && cleaned.length <= max ? cleaned : null;
}

export interface MessageInput {
	key: string;
	title: string;
	/** An absolute http(s) URL, or a path on the site. */
	url: string;
	subject: string;
	intro: string;
	expiresAt: string | null;
}

/** The message part of a `supporters/queue` body, or null when it's malformed. */
export function readMessage(value: unknown): MessageInput | null {
	if (typeof value !== "object" || value === null) return null;
	const input = value as Record<string, unknown>;
	const key = typeof input.key === "string" && KEY.test(input.key) ? input.key : null;
	const title = line(input.title, 300);
	const url = typeof input.url === "string" ? input.url.trim() : "";
	const validUrl =
		url.length <= 2000 &&
		((url.startsWith("/") && !url.startsWith("//")) || /^https?:\/\/[^\s]+$/i.test(url));
	if (!key || !title || !validUrl) return null;
	const subject = input.subject === undefined ? DEFAULT_SUBJECT : line(input.subject, 200);
	const intro = input.intro === undefined ? DEFAULT_INTRO : line(input.intro, 300);
	let expiresAt: string | null = null;
	if (input.expiresAt !== undefined && input.expiresAt !== null) {
		const time = typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : Number.NaN;
		if (Number.isNaN(time)) return null;
		expiresAt = new Date(time).toISOString();
	}
	if (!subject || !intro) return null;
	return { key, title, url, subject, intro, expiresAt };
}

export interface Recipient {
	email: string;
	userId: string | null;
}

/**
 * The recipients of a `supporters/queue` body: addresses, or
 * `{ email, userId? }`. Duplicates within the call are dropped (by address and
 * by user). Null when there are more than `QUEUE_LIMIT` or it isn't a list.
 */
export function readRecipients(
	value: unknown,
): { recipients: Recipient[]; invalid: number } | null {
	if (!Array.isArray(value) || value.length > QUEUE_LIMIT) return null;
	const recipients: Recipient[] = [];
	const emails = new Set<string>();
	const users = new Set<string>();
	let invalid = 0;
	for (const item of value) {
		const raw =
			typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
		const email = normalizeEmail(raw ? raw.email : item);
		const userId =
			raw && typeof raw.userId === "string" && raw.userId.length > 0 && raw.userId.length <= 200
				? raw.userId
				: null;
		if (!email) {
			invalid++;
			continue;
		}
		if (emails.has(email) || (userId && users.has(userId))) continue;
		emails.add(email);
		if (userId) users.add(userId);
		recipients.push({ email, userId });
	}
	return { recipients, invalid };
}

// ── Queueing ───────────────────────────────────────────────────────────────

export interface QueueResult {
	ok: true;
	queued: number;
	skipped: { duplicate: number; optedOut: number; invalid: number };
}

/**
 * Stores the message (or updates its text) and queues a delivery for each
 * recipient who hasn't had this message and hasn't opted out. Bridge calls:
 * seven at most, whatever the number of recipients.
 */
export async function queueSupporterMessage(
	stores: SupporterStores,
	input: {
		message: MessageInput;
		recipients: Recipient[];
		invalid: number;
		linkKey: string;
		absoluteUrl: (pathOrUrl: string) => string;
		now: Date;
	},
): Promise<QueueResult> {
	const { message, recipients, linkKey, now } = input;
	const iso = now.toISOString();
	const id = await messageId(message.key);
	const existing = await stores.messages.get(id);
	await stores.messages.put(id, {
		key: message.key,
		subject: message.subject,
		intro: message.intro,
		title: message.title,
		url: input.absoluteUrl(message.url),
		expiresAt: message.expiresAt,
		createdAt: existing?.createdAt ?? iso,
		updatedAt: iso,
	});
	const skipped = { duplicate: 0, optedOut: 0, invalid: input.invalid };
	if (recipients.length === 0) return { ok: true, queued: 0, skipped };

	// Opt-outs: the address's `supporters` record (unsubscribed, bounced,
	// complained), or, for an address without one, an opt-out kept when an
	// account was deleted.
	const subscriptionIds = await Promise.all(
		recipients.map((recipient) => subscriptionId(recipient.email, SUPPORTERS_SCOPE)),
	);
	const records = await stores.subscriptions.getMany(subscriptionIds);
	const unknown = recipients.filter((_, index) => !records.has(subscriptionIds[index] ?? ""));
	const suppressionIds = new Map(
		await Promise.all(
			unknown.map(
				async (recipient) =>
					[recipient.email, await suppressionId(linkKey, recipient.email)] as const,
			),
		),
	);
	const suppressed =
		suppressionIds.size > 0
			? await stores.suppressions.getMany([...suppressionIds.values()])
			: new Map<string, Suppression>();
	const users = await Promise.all(
		recipients.map((recipient) => (recipient.userId ? userKey(linkKey, recipient.userId) : null)),
	);
	const ids = await Promise.all(
		recipients.map(async (recipient) => ({
			email: await deliveryId(linkKey, message.key, { email: recipient.email }),
			user: recipient.userId
				? await deliveryId(linkKey, message.key, { userId: recipient.userId })
				: null,
		})),
	);
	const known = await stores.deliveries.getMany(
		ids.flatMap((pair) => (pair.user ? [pair.email, pair.user] : [pair.email])),
	);

	const newRecords: Array<{ id: string; data: Subscription }> = [];
	const newDeliveries: Array<{ id: string; data: Delivery }> = [];
	for (const [index, recipient] of recipients.entries()) {
		const pair = ids[index];
		const recordId = subscriptionIds[index];
		if (!pair || !recordId) continue;
		const user = users[index] ?? null;
		const record = records.get(recordId);
		// Remember whose address it is, so account deletion finds it.
		if (record && user && record.user !== user) {
			newRecords.push({ id: recordId, data: { ...record, user } });
		}
		if (record && record.status !== "active") {
			skipped.optedOut++;
			continue;
		}
		const kept = suppressionIds.get(recipient.email);
		if (!record && kept && suppressed.has(kept)) {
			skipped.optedOut++;
			continue;
		}
		const alias = (aliasId: string) => ({
			id: aliasId,
			data: {
				message: id,
				email: null,
				status: "alias" as const,
				queuedAt: iso,
				finishedAt: iso,
				attempts: 0,
				lastError: null,
			},
		});
		if (known.has(pair.email) || (pair.user && known.has(pair.user))) {
			skipped.duplicate++;
			// Queued before without the user: remember the user now, so their
			// other addresses are skipped too.
			if (pair.user && !known.has(pair.user)) newDeliveries.push(alias(pair.user));
			continue;
		}
		if (!record) {
			newRecords.push({
				id: recordId,
				data: {
					email: recipient.email,
					scope: SUPPORTERS_SCOPE,
					status: "active",
					createdAt: iso,
					updatedAt: iso,
					confirmedAt: null,
					confirmationSentAt: null,
					user,
				},
			});
		}
		newDeliveries.push({
			id: pair.email,
			data: {
				message: id,
				email: recipient.email,
				user,
				status: "queued",
				queuedAt: iso,
				finishedAt: null,
				attempts: 0,
				lastError: null,
			},
		});
		if (pair.user) newDeliveries.push(alias(pair.user));
	}
	if (newRecords.length > 0) await stores.subscriptions.putMany(newRecords);
	if (newDeliveries.length > 0) await stores.deliveries.putMany(newDeliveries);
	return {
		ok: true,
		queued: newDeliveries.filter((item) => item.data.status === "queued").length,
		skipped,
	};
}

// ── Sending ────────────────────────────────────────────────────────────────

export interface SupporterDrainDeps {
	stores: SupporterStores;
	mailer: Mailer;
	settings: Pick<NotifySettings, "fromAddress" | "replyTo" | "managePath">;
	linkKey: () => Promise<string>;
	siteName: string;
	/** Absolute URL of a site page or path, with the token. */
	pageUrl: (pathOrUrl: string, token: string) => string;
	/** Absolute URL of the one-click unsubscribe route. */
	unsubscribeUrl: (token: string) => string;
	now: () => Date;
}

interface PageResult {
	state: "sent" | "partial" | "retrying" | "failed";
	sent: number;
	skipped: number;
	error?: string;
}

export type SupporterDrainResult = { state: "idle" } | PageResult;

type Queued = { id: string; data: Delivery };

/**
 * Sends the oldest queued deliveries: up to two Resend batches of 100, or up
 * to ten emails through the site's email, while the bridge calls left allow
 * saving each result. A delivery whose reader opted out since it was queued,
 * or whose message expired, is skipped. One run at a time: EmDash never runs
 * a cron task while it's already running.
 *
 * Nothing is sent twice when a run is cut off: through the site's email each
 * delivery is marked sent just before its email goes out (a run cut off
 * during the send skips that reader), and a Resend batch is marked with its
 * idempotency key before the request, so a retry sends exactly those
 * deliveries under the same key.
 */
export async function drainSupporters(
	deps: SupporterDrainDeps,
	budget: TimeBudget,
	calls: CallBudget = unlimited(),
): Promise<SupporterDrainResult> {
	const resend = Boolean(deps.mailer.sendBatch);
	let sent = 0;
	let skipped = 0;
	let key: string | null = null;
	for (let round = 0; round < (resend ? RESEND_BATCHES : 1); round++) {
		const needs = resend ? RESEND_ROUND_CALLS : SITE_ROUND_CALLS + 2;
		if (budget.exhausted(3000) || !calls.allows(needs + (key ? 0 : 1), RESERVE_CALLS)) break;
		const page = await deps.stores.deliveries.query({
			where: { status: "queued" },
			orderBy: { queuedAt: "asc" },
			limit: resend ? BATCH_LIMIT : SITE_SEND_LIMIT,
		});
		if (page.items.length === 0) {
			return round === 0 ? { state: "idle" } : { state: "sent", sent, skipped };
		}
		key ??= await deps.linkKey();
		// A Resend batch whose result never arrived goes again first, alone.
		const retry = resend ? (page.items.find((item) => item.data.batch)?.data.batch ?? null) : null;
		const items = retry ? page.items.filter((item) => item.data.batch === retry) : page.items;
		const result = await sendPage(deps, budget, calls, items, key, retry);
		sent += result.sent;
		skipped += result.skipped;
		if (result.state !== "sent") return { ...result, sent, skipped };
		if (!page.hasMore && items.length === page.items.length)
			return { state: "sent", sent, skipped };
	}
	return { state: "partial", sent, skipped };
}

async function sendPage(
	deps: SupporterDrainDeps,
	budget: TimeBudget,
	calls: CallBudget,
	items: Queued[],
	key: string,
	retry: string | null,
): Promise<PageResult> {
	const now = deps.now();
	const iso = now.toISOString();
	const messages = await deps.stores.messages.getMany([
		...new Set(items.map((item) => item.data.message)),
	]);
	const recordIds = new Map<string, string>();
	for (const item of items) {
		if (item.data.email) {
			recordIds.set(item.id, await subscriptionId(item.data.email, SUPPORTERS_SCOPE));
		}
	}
	const records = await deps.stores.subscriptions.getMany([...new Set(recordIds.values())]);
	const finished = (item: Queued, status: DeliveryStatus, error: string | null = null) => ({
		id: item.id,
		data: {
			...item.data,
			email: null,
			user: null,
			batch: null,
			status,
			finishedAt: iso,
			lastError: redactError(error),
		},
	});

	const toSkip: Array<{ id: string; data: Delivery }> = [];
	const toSend: Array<{ item: Queued; email: OutgoingEmail }> = [];
	for (const item of items) {
		const message = messages.get(item.data.message);
		const recordId = recordIds.get(item.id);
		const record = recordId ? records.get(recordId) : undefined;
		const expired = message?.expiresAt ? Date.parse(message.expiresAt) <= now.getTime() : false;
		if (!message || !item.data.email || !recordId || record?.status !== "active" || expired) {
			toSkip.push(finished(item, "skipped"));
			continue;
		}
		const token = await signToken(key, recordId);
		const content = supporterMessage({
			subject: fillTemplate(message.subject, { title: message.title, site: deps.siteName }),
			site: deps.siteName,
			intro: message.intro,
			title: message.title,
			url: message.url,
			manageUrl: deps.pageUrl(deps.settings.managePath, token),
		});
		toSend.push({
			item,
			email: {
				from: deps.settings.fromAddress,
				to: item.data.email,
				replyTo: deps.settings.replyTo || undefined,
				...content,
				headers: {
					"List-Unsubscribe": `<${deps.unsubscribeUrl(token)}>`,
					"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
				},
			},
		});
	}

	const failure = (
		item: Queued,
		result: Extract<SendResult, { ok: false }>,
		batch: string | null = null,
	) => {
		const attempts = item.data.attempts + 1;
		if (result.retry && attempts < MAX_ATTEMPTS) {
			return {
				id: item.id,
				data: { ...item.data, batch, attempts, lastError: redactError(result.error) },
			};
		}
		const done = finished(item, "failed", result.error);
		return { id: done.id, data: { ...done.data, attempts } };
	};

	const sendBatch = deps.mailer.sendBatch;
	if (sendBatch) {
		if (toSend.length === 0) {
			if (toSkip.length > 0) await deps.stores.deliveries.putMany(toSkip);
			return { state: "sent", sent: 0, skipped: toSkip.length };
		}
		// Keyed by the deliveries in it, and saved on them before the request:
		// a retry (the response was lost, or the run was cut off) sends these
		// deliveries alone under this key, so Resend sends nothing twice, and a
		// retry that lost readers who opted out meanwhile is refused as already
		// sent (see `resendMailer`).
		const idempotencyKey = retry ?? (await batchKey(toSend.map((entry) => entry.item.id)));
		const marked = retry
			? []
			: toSend.map((entry) => ({
					id: entry.item.id,
					data: { ...entry.item.data, batch: idempotencyKey },
				}));
		if (toSkip.length > 0 || marked.length > 0) {
			await deps.stores.deliveries.putMany([...toSkip, ...marked]);
		}
		const result = await sendBatch(
			toSend.map((entry) => entry.email),
			idempotencyKey,
		);
		if (!result.ok) {
			const updates = toSend.map((entry) => failure(entry.item, result, idempotencyKey));
			await deps.stores.deliveries.putMany(updates);
			const gaveUp = updates.some((update) => update.data.status === "failed");
			return {
				state: gaveUp ? "failed" : "retrying",
				sent: 0,
				skipped: toSkip.length,
				error: redactError(result.error),
			};
		}
		await deps.stores.deliveries.putMany(toSend.map((entry) => finished(entry.item, "sent")));
		return { state: "sent", sent: toSend.length, skipped: toSkip.length };
	}

	// The site's email: one at a time, each marked sent just before it goes out.
	if (toSkip.length > 0) await deps.stores.deliveries.putMany(toSkip);
	let sent = 0;
	for (const entry of toSend) {
		if (budget.exhausted(SITE_SEND_MARGIN_MS) || !calls.allows(2, RESERVE_CALLS)) {
			return { state: "partial", sent, skipped: toSkip.length };
		}
		const done = finished(entry.item, "sent");
		await deps.stores.deliveries.put(done.id, done.data);
		const result = await deps.mailer.sendOne(entry.email, `supporters/${entry.item.id}`);
		if (!result.ok) {
			const update = failure(entry.item, result);
			await deps.stores.deliveries.put(update.id, update.data);
			return {
				state: update.data.status === "failed" ? "failed" : "retrying",
				sent,
				skipped: toSkip.length,
				error: redactError(result.error),
			};
		}
		sent++;
	}
	return { state: "sent", sent, skipped: toSkip.length };
}

/**
 * Deletes finished deliveries past `KEEP_MS`, 100 at a time, while it has
 * `PRUNE_CALLS` bridge calls (two per 100), and with `messages` also up to
 * 100 messages past it. Returns how many were deleted.
 */
export async function pruneSupporterEmails(
	stores: SupporterStores,
	now: number,
	calls: CallBudget = unlimited(),
	{ messages = true }: { messages?: boolean } = {},
): Promise<number> {
	const cutoff = new Date(now - KEEP_MS).toISOString();
	let deleted = 0;
	for (let spent = 0; spent + 2 <= PRUNE_CALLS && calls.allows(2); spent += 2) {
		const page = await stores.deliveries.query({
			where: { finishedAt: { lt: cutoff } },
			limit: 100,
		});
		if (page.items.length > 0) {
			deleted += await stores.deliveries.deleteMany(page.items.map((item) => item.id));
		}
		if (!page.hasMore) break;
	}
	if (messages && calls.allows(2)) {
		const page = await stores.messages.query({ where: { createdAt: { lt: cutoff } }, limit: 100 });
		if (page.items.length > 0) {
			deleted += await stores.messages.deleteMany(page.items.map((item) => item.id));
		}
	}
	return deleted;
}

// ── Opt-outs ───────────────────────────────────────────────────────────────

/**
 * Sets a status (bounced, complained) on every subscription of an address,
 * and on its `supporters` record, creating it if needed, so supporter emails
 * stop too. One write.
 */
export async function suppressAddress(
	subscriptions: TypedStore<Subscription>,
	items: ReadonlyArray<{ id: string; data: Subscription }>,
	email: string,
	status: SubscriptionStatus,
	now: Date,
): Promise<number> {
	const iso = now.toISOString();
	const changed = items
		.filter((item) => item.data.status !== status)
		.map((item) => ({ id: item.id, data: { ...item.data, status, updatedAt: iso } }));
	if (!items.some((item) => item.data.scope === SUPPORTERS_SCOPE)) {
		changed.push({
			id: await subscriptionId(email, SUPPORTERS_SCOPE),
			data: {
				email,
				scope: SUPPORTERS_SCOPE,
				status,
				createdAt: iso,
				updatedAt: iso,
				confirmedAt: null,
				confirmationSentAt: null,
			},
		});
	}
	if (changed.length > 0) await subscriptions.putMany(changed);
	return changed.length;
}

// ── The site task's progress ───────────────────────────────────────────────

export const TASK_KEY = "state:supporter-task";
/** How long a run holds the task unless it saves again. */
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_LEASE_MS = 15 * 60 * 1000;
/** Largest progress document the task may store. */
const MAX_TASK_BYTES = 16 * 1024;

interface TaskDoc {
	lease: string | null;
	leaseUntil: number;
	task: unknown;
	updatedAt: string;
}

export interface TaskKv {
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean }>;
}

export type TaskResult =
	| { ok: true; lease?: string; task: unknown; leaseUntil?: number }
	| { ok: false; error: "busy"; leaseUntil: number }
	| { ok: false; error: "lost-lease" | "invalid-task" | "invalid-action" };

function leaseMs(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.min(value, MAX_LEASE_MS)
		: DEFAULT_LEASE_MS;
}

function newLease(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return toHex(bytes);
}

/**
 * `take` starts a run: a lease and the stored progress, or `busy` while
 * another run holds it. `save` stores progress (renewing the lease, or ending
 * it with `release`) and fails with `lost-lease` once another run took over.
 * `read` returns the progress without a lease.
 */
export async function taskRoute(
	kv: TaskKv,
	input: Record<string, unknown>,
	now: number,
): Promise<TaskResult> {
	const current = await kv.getVersioned<TaskDoc>(TASK_KEY);
	const doc = current?.value ?? null;
	if (input.action === "read") {
		return { ok: true, task: doc?.task ?? null, leaseUntil: doc?.leaseUntil ?? 0 };
	}
	if (input.action === "take") {
		if (doc?.lease && doc.leaseUntil > now) {
			return { ok: false, error: "busy", leaseUntil: doc.leaseUntil };
		}
		const lease = newLease();
		const written = await kv.compareAndSet(TASK_KEY, current?.revision ?? null, {
			lease,
			leaseUntil: now + leaseMs(input.leaseMs),
			task: doc?.task ?? null,
			updatedAt: new Date(now).toISOString(),
		} satisfies TaskDoc);
		if (!written.applied) return { ok: false, error: "busy", leaseUntil: now };
		return { ok: true, lease, task: doc?.task ?? null };
	}
	if (input.action === "save") {
		if (!doc?.lease || doc.lease !== input.lease || !current) {
			return { ok: false, error: "lost-lease" };
		}
		const task = input.task ?? null;
		const size = JSON.stringify(task)?.length ?? 0;
		if ((task !== null && typeof task !== "object") || size > MAX_TASK_BYTES) {
			return { ok: false, error: "invalid-task" };
		}
		const release = input.release === true;
		const written = await kv.compareAndSet(TASK_KEY, current.revision, {
			lease: release ? null : doc.lease,
			leaseUntil: release ? 0 : now + leaseMs(input.leaseMs),
			task,
			updatedAt: new Date(now).toISOString(),
		} satisfies TaskDoc);
		return written.applied ? { ok: true, task } : { ok: false, error: "lost-lease" };
	}
	return { ok: false, error: "invalid-action" };
}
