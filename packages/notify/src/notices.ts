import type { TypedStore as Store, TimeBudget } from "@matterandmotion/emdash-plugin-toolkit";
import { type CallBudget, unlimited } from "./budget.js";
import type { Mailer } from "./mailer.js";
import { fillTemplate, notificationMessage } from "./messages.js";
import { redactError } from "./redact.js";
import { BATCH_LIMIT, type OutgoingEmail, type SendResult } from "./resend.js";
import { describeScope } from "./scopes.js";
import type { NotifySettings } from "./settings.js";
import type { Subscription } from "./subscriptions.js";
import { signToken } from "./tokens.js";

/**
 * One notice per published entry. The publish hook creates it (insert-if-absent,
 * so republishing never sends twice); a cron task sends it in batches, saving
 * its place before each batch or email goes out.
 */

export type NoticeStatus = "queued" | "sent" | "cancelled" | "expired" | "failed";

export interface Notice {
	collection: string;
	entryId: string;
	title: string;
	url: string;
	series: string | null;
	scopes: string[];
	status: NoticeStatus;
	createdAt: string;
	/** Epoch ms until which a drain run owns this notice. */
	leaseUntil: number;
	cursor: string | null;
	/** The last address emailed, to skip a reader subscribed to several matching scopes. */
	lastEmail: string | null;
	sent: number;
	batches: number;
	failures: number;
	/** The last error, without email addresses. */
	lastError: string | null;
	finishedAt: string | null;
	/**
	 * Resend only: the batch being sent, saved before it goes out. A retry sends
	 * the readers up to `last` again under the same idempotency key, so Resend
	 * never sends them twice; readers further on wait for the next batch.
	 * Absent on notices created before 0.3.
	 */
	attempt?: { key: string; last: string } | null;
}

export const MAX_FAILURES = 5;
/** Readers fetched at a time when the site's email sends one email at a time. */
const SITE_PAGE = 20;
/**
 * Time left that the site's email needs to start another email. A send that
 * outlasts the run's timeout can be emailed again by the next run, so at most
 * one reader per cut-off run gets a duplicate.
 */
const SITE_SEND_MARGIN_MS = 5000;
const LEASE_MS = 2 * 60 * 1000;
/** Bridge calls kept for the end of a run: the notice's last save and one log line. */
const RESERVE_CALLS = 2;

export function noticeId(collection: string, entryId: string): string {
	return `${collection}:${entryId}`;
}

/** Whether an entry published at `publishedAt` is new enough to announce. */
export function isRecent(publishedAt: unknown, now: number, hours: number): boolean {
	if (publishedAt === null || publishedAt === undefined || publishedAt === "") return true;
	const time =
		publishedAt instanceof Date ? publishedAt.getTime() : Date.parse(String(publishedAt));
	if (Number.isNaN(time)) return true;
	return now - time <= hours * 60 * 60 * 1000;
}

export function newNotice(input: {
	collection: string;
	entryId: string;
	title: string;
	url: string;
	series: string | null;
	scopes: string[];
	now: Date;
}): Notice {
	return {
		collection: input.collection,
		entryId: input.entryId,
		title: input.title,
		url: input.url,
		series: input.series,
		scopes: input.scopes,
		status: "queued",
		createdAt: input.now.toISOString(),
		leaseUntil: 0,
		cursor: null,
		lastEmail: null,
		sent: 0,
		batches: 0,
		failures: 0,
		lastError: null,
		finishedAt: null,
		attempt: null,
	};
}

export interface DrainDeps {
	notices: Store<Notice>;
	subscriptions: Store<Subscription>;
	content: { get(collection: string, id: string): Promise<{ status: string } | null> };
	mailer: Mailer;
	settings: NotifySettings;
	linkKey: () => Promise<string>;
	siteName: string;
	/** Absolute URL of a site page or path. */
	pageUrl: (pathOrUrl: string, token: string) => string;
	/** Absolute URL of this plugin's one-click unsubscribe route. */
	unsubscribeUrl: (token: string) => string;
	now: () => Date;
}

export type DrainResult =
	| { state: "idle" | "busy" }
	| {
			state: "sent" | "partial" | "cancelled" | "expired" | "failed" | "retrying";
			id: string;
			sent: number;
	  };

async function emailFor(
	deps: DrainDeps,
	notice: Notice,
	key: string,
	recipient: { id: string; data: Subscription },
): Promise<OutgoingEmail> {
	const token = await signToken(key, recipient.id);
	const manageUrl = deps.pageUrl(deps.settings.managePath, token);
	const message = notificationMessage({
		subject: fillTemplate(deps.settings.subjectTemplate, {
			title: notice.title,
			site: deps.siteName,
			series: notice.series ?? "",
		}),
		site: deps.siteName,
		title: notice.title,
		url: notice.url,
		scopeLabel: describeScope(recipient.data.scope),
		manageUrl,
	});
	return {
		from: deps.settings.fromAddress,
		to: recipient.data.email,
		replyTo: deps.settings.replyTo || undefined,
		...message,
		headers: {
			"List-Unsubscribe": `<${deps.unsubscribeUrl(token)}>`,
			"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
		},
	};
}

/**
 * Orders addresses as the storage does (SQLite compares UTF-8 bytes), so
 * "skip everyone up to the last address emailed" agrees with the query order.
 */
export function compareEmails(a: string, b: string): number {
	const left = new TextEncoder().encode(a);
	const right = new TextEncoder().encode(b);
	const length = Math.min(left.length, right.length);
	for (let i = 0; i < length; i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return left.length - right.length;
}

/**
 * Sends the oldest queued notice, up to `maxBatches` pages of readers, until
 * the time budget runs low or the bridge calls left are needed to save its
 * place. The place is saved before each Resend batch and before each email
 * through the site's email, so a later run picks up where this one stopped
 * and nobody is emailed twice: a run cut off during a send skips that reader
 * (the site's email), or sends the same batch again under the same
 * idempotency key, which Resend doesn't send twice.
 *
 * Bridge calls: four to start (the notice, its lease, the entry, the link
 * key), then per page one query plus, with Resend, one save and one request,
 * or, with the site's email, one save and one send per reader; one save at
 * the end.
 */
export async function drainOnce(
	deps: DrainDeps,
	budget: TimeBudget,
	maxBatches: number,
	calls: CallBudget = unlimited(),
): Promise<DrainResult> {
	const { items } = await deps.notices.query({
		where: { status: "queued" },
		orderBy: { createdAt: "asc" },
		limit: 1,
	});
	const next = items[0];
	if (!next) return { state: "idle" };
	const id = next.id;
	const now = deps.now();

	const lease = await deps.notices.updateIf(id, {
		where: { leaseUntil: { lt: now.getTime() } },
		set: { leaseUntil: now.getTime() + LEASE_MS },
	});
	if (!lease.applied) return { state: "busy" };
	const notice: Notice = {
		...next.data,
		// Saved before 0.3, an error could still hold the address it failed for.
		lastError: redactError(next.data.lastError ?? null),
		attempt: next.data.attempt ?? null,
		leaseUntil: now.getTime() + LEASE_MS,
	};
	const finish = async (status: NoticeStatus, extra: Partial<Notice> = {}) => {
		const done = status !== "queued";
		await deps.notices.put(id, {
			...notice,
			...extra,
			// A finished notice keeps no address: the place it saved (the last
			// address emailed, and a storage cursor over addresses) is only
			// needed while sending.
			...(done ? { cursor: null, lastEmail: null, attempt: null } : {}),
			status,
			leaseUntil: 0,
			finishedAt: done ? deps.now().toISOString() : null,
		});
		return status;
	};

	// Announce only recent entries: a notice that waited too long (sending was
	// not set up, or kept failing) is dropped rather than sent late.
	if (!isRecent(notice.createdAt, now.getTime(), deps.settings.recencyHours)) {
		await finish("expired");
		return { state: "expired", id, sent: notice.sent };
	}
	const entry = await deps.content.get(notice.collection, notice.entryId);
	if (entry?.status !== "published") {
		await finish("cancelled");
		return { state: "cancelled", id, sent: notice.sent };
	}

	const fail = async (result: Extract<SendResult, { ok: false }>): Promise<DrainResult> => {
		notice.failures += 1;
		notice.lastError = redactError(result.error);
		const status = !result.retry || notice.failures >= MAX_FAILURES ? "failed" : "queued";
		await finish(status);
		return { state: status === "failed" ? "failed" : "retrying", id, sent: notice.sent };
	};

	const key = await deps.linkKey();
	const sendBatch = deps.mailer.sendBatch;
	// The batch being retried belongs to Resend; the site's email sends one by one.
	if (!sendBatch) notice.attempt = null;
	for (let batch = 0; batch < maxBatches; batch++) {
		// A page costs a query and at least two more calls (a save and a send).
		if (budget.exhausted(3000) || !calls.allows(3, RESERVE_CALLS)) break;
		const page = await deps.subscriptions.query({
			where: { scope: { in: notice.scopes }, status: "active" },
			orderBy: { email: "asc" },
			limit: sendBatch ? BATCH_LIMIT : SITE_PAGE,
			...(notice.cursor ? { cursor: notice.cursor } : {}),
		});
		// Readers come in address order, so skipping everyone up to the last
		// address emailed covers a reader in several matching scopes and a page
		// that a previous run left half sent.
		const attempt = notice.attempt ?? null;
		const recipients: Array<{ id: string; data: Subscription }> = [];
		let lastEmail = notice.lastEmail;
		// The page goes on past the batch being retried: those readers wait.
		let cut = false;
		for (const item of page.items) {
			if (lastEmail !== null && compareEmails(item.data.email, lastEmail) <= 0) continue;
			if (attempt && compareEmails(item.data.email, attempt.last) > 0) {
				cut = true;
				break;
			}
			lastEmail = item.data.email;
			recipients.push(item);
		}

		if (sendBatch) {
			if (recipients.length > 0 && lastEmail !== null) {
				let current = attempt;
				if (!current) {
					current = { key: `notice/${id}/${notice.batches}`, last: lastEmail };
					notice.attempt = current;
					await deps.notices.put(id, notice);
				}
				const emails = await Promise.all(recipients.map((r) => emailFor(deps, notice, key, r)));
				// A retry whose readers changed (someone unsubscribed) is refused
				// with 409 as already sent: the key names this batch alone.
				const result = await sendBatch(emails, current.key);
				if (!result.ok) return fail(result);
				notice.sent += recipients.length;
			}
			// Everyone up to the retried batch's last reader had it.
			if (attempt && (lastEmail === null || compareEmails(attempt.last, lastEmail) > 0)) {
				lastEmail = attempt.last;
			}
			notice.attempt = null;
			notice.lastEmail = lastEmail;
		} else {
			for (const recipient of recipients) {
				if (budget.exhausted(SITE_SEND_MARGIN_MS) || !calls.allows(2, RESERVE_CALLS)) {
					// Out of time or calls mid-page: the next run re-reads this page.
					await finish("queued");
					return { state: "partial", id, sent: notice.sent };
				}
				const before = { lastEmail: notice.lastEmail, sent: notice.sent };
				// Saved before sending: a run cut off during the send skips this
				// reader rather than emailing them twice.
				notice.lastEmail = recipient.data.email;
				notice.sent += 1;
				await deps.notices.put(id, notice);
				const email = await emailFor(deps, notice, key, recipient);
				const result = await deps.mailer.sendOne(email, `notice/${id}/${recipient.id}`);
				if (!result.ok) {
					notice.lastEmail = before.lastEmail;
					notice.sent = before.sent;
					return fail(result);
				}
				notice.failures = 0;
			}
		}

		notice.batches += 1;
		notice.failures = 0;
		if (cut) continue;
		notice.cursor = page.cursor ?? null;
		if (!page.hasMore || !page.cursor) {
			await finish("sent");
			return { state: "sent", id, sent: notice.sent };
		}
		// No save here: the next batch's save, or the run's last one, keeps it.
	}
	await finish("queued");
	return { state: "partial", id, sent: notice.sent };
}
