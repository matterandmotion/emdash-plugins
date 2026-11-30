import type { TimeBudget } from "@matterandmotion/emdash-plugin-toolkit";
import { fillTemplate, notificationMessage } from "./messages.js";
import {
	BATCH_LIMIT,
	type HttpClient,
	type OutgoingEmail,
	sendBatch,
	wasAlreadySent,
} from "./resend.js";
import { describeScope } from "./scopes.js";
import type { NotifySettings } from "./settings.js";
import type { Store } from "./store.js";
import type { Subscription } from "./subscriptions.js";
import { signToken } from "./tokens.js";

/**
 * One notice per published entry. The publish hook creates it (insert-if-absent,
 * so republishing never sends twice); a cron task sends it in batches, saving
 * its place after each batch.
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
	lastError: string | null;
	finishedAt: string | null;
}

export const MAX_FAILURES = 5;
const LEASE_MS = 2 * 60 * 1000;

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
	};
}

export interface DrainDeps {
	notices: Store<Notice>;
	subscriptions: Store<Subscription>;
	content: { get(collection: string, id: string): Promise<{ status: string } | null> };
	http: HttpClient;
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
 * Sends the oldest queued notice, up to `maxBatches` batches of 100 or until the
 * time budget runs low. Progress is saved after every batch, so a later run
 * picks up where this one stopped.
 */
export async function drainOnce(
	deps: DrainDeps,
	budget: TimeBudget,
	maxBatches: number,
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
	const notice: Notice = { ...next.data, leaseUntil: now.getTime() + LEASE_MS };
	const finish = async (status: NoticeStatus, extra: Partial<Notice> = {}) => {
		await deps.notices.put(id, {
			...notice,
			...extra,
			status,
			leaseUntil: 0,
			finishedAt: status === "queued" ? null : deps.now().toISOString(),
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

	const key = await deps.linkKey();
	for (let batch = 0; batch < maxBatches && !budget.exhausted(3000); batch++) {
		const page = await deps.subscriptions.query({
			where: { scope: { in: notice.scopes }, status: "active" },
			orderBy: { email: "asc" },
			limit: BATCH_LIMIT,
			...(notice.cursor ? { cursor: notice.cursor } : {}),
		});
		const recipients: Array<{ id: string; data: Subscription }> = [];
		let lastEmail = notice.lastEmail;
		for (const item of page.items) {
			if (item.data.email === lastEmail) continue;
			lastEmail = item.data.email;
			recipients.push(item);
		}

		if (recipients.length > 0) {
			const emails = await Promise.all(recipients.map((r) => emailFor(deps, notice, key, r)));
			const result = await sendBatch(
				deps.http,
				deps.settings.resendApiKey,
				emails,
				`notice/${id}/${notice.batches}`,
			);
			if (!result.ok && !wasAlreadySent(result)) {
				notice.failures += 1;
				notice.lastError = result.error;
				const status = !result.retry || notice.failures >= MAX_FAILURES ? "failed" : "queued";
				await finish(status);
				return { state: status === "failed" ? "failed" : "retrying", id, sent: notice.sent };
			}
			notice.sent += recipients.length;
		}

		notice.batches += 1;
		notice.cursor = page.cursor ?? null;
		notice.lastEmail = lastEmail;
		notice.failures = 0;
		if (!page.hasMore || !page.cursor) {
			await finish("sent");
			return { state: "sent", id, sent: notice.sent };
		}
		await deps.notices.put(id, notice);
	}
	await finish("queued");
	return { state: "partial", id, sent: notice.sent };
}
