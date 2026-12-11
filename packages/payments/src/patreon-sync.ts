/**
 * Patreon in the plugin: the webhook route, the nightly reconcile that pages
 * through the campaign's members (and renews the creator's token, and keeps
 * track of a broken connection), the task that runs after reconnecting, and
 * the admin helpers.
 *
 * Every write goes through the ledger's guards: a grant is only replaced by
 * state read from Patreon later than the stored one (`sourceUpdatedAt`), so a
 * late webhook and a reconcile running at the same time can't roll each other
 * back.
 */
import type { PluginContext } from "emdash/plugin";
import { Calls, errorMessage, stores, text } from "./context.js";
import {
	type Customer,
	customerChanges,
	customerKey,
	eventKey,
	failEvent,
	finishEvent,
	type Grant,
	grantChanges,
	grantKey,
	mergeDocument,
	recordEvent,
	writeGrant,
} from "./ledger.js";
import { connectionView, PatreonAuth, RENEWAL_CALLS, type RenewalOutcome } from "./patreon-auth.js";
import { alertDue, alertIfDue, endHold, noteFixed, noteRefused } from "./patreon-hold.js";
import {
	brokenNow,
	CONNECTION_KEY,
	CONNECTION_TASK,
	connectionStore,
	type PatreonConnection,
	readConnection,
} from "./patreon-record.js";
import {
	deletedGrant,
	isEventName,
	memberAccess,
	memberGrant,
	type PatreonClient,
	type PatreonMember,
	type PatreonWebhook,
	patreonAction,
	patreonClient,
	patreonEventId,
	readCampaigns,
	readMemberDocument,
	readMembersPage,
	readWebhooks,
	reconcileDecision,
	verifyPatreonSignature,
} from "./providers/patreon.js";
import { loadSettings, type PaymentsSettings } from "./settings.js";
import { type Revocation, revival, revocationsFor } from "./tombstones.js";

/** The nightly reconcile (recurring) and its continuations (one-shot). */
export const RECONCILE_TASK = "patreon-reconcile";
export const RECONCILE_NEXT_TASK = "patreon-reconcile-next";
export const RECONCILE_SCHEDULE = "15 3 * * *";
const RECONCILE_STATE = "state:patreon-reconcile";
/** Pages of members one run reads. */
const PAGES_PER_RUN = 5;
/**
 * Bridge calls one run may plan for. Sandboxed plugins get 30 per invocation
 * (P4); the rest is a margin for a rare retried write and one log line.
 */
const CALLS_PER_RUN = 26;
/**
 * Calls kept for the end of a run: saving the cursor; scheduling the next
 * run, or noting a break or the end of the hold; and, while the connection
 * is broken, scheduling the task that sends the day's alert.
 */
const END_CALLS = 3;
/**
 * A page is only started when it can make progress: fetch, grants, customers
 * (2), remembered revocations, one write.
 */
const PAGE_MIN_CALLS = 6;
/** The next run of an unfinished pass, and the retry after Patreon failed. */
const CONTINUE_AFTER_MS = 60_000;
const RETRY_AFTER_MS = 15 * 60_000;

const STALE_NOTE = "A newer state was already recorded.";

type Outcome = { state: "applied" | "ignored"; object: string | null; note: string };

/**
 * Bridge calls the token may use in a webhook delivery or an admin request:
 * reading the record, importing new values (a write and a re-read), one
 * renewal (`RENEWAL_CALLS`), and a re-read and a retried request after a 401.
 */
export const TOKEN_CALLS = 5 + RENEWAL_CALLS;

/**
 * A Patreon client for one invocation, with the creator's token (renewed
 * by the plugin when the site has the four renewal values; `patreon-auth.ts`).
 * Its token calls are counted on `calls`, keeping `reserve` for the caller.
 */
export function patreon(
	ctx: PluginContext,
	settings: PaymentsSettings,
	calls: Calls = new Calls(TOKEN_CALLS),
	reserve = 0,
): { client: PatreonClient; auth: PatreonAuth } | null {
	if (!settings.patreonAccessToken || !ctx.http) return null;
	const auth = new PatreonAuth(ctx, settings, calls, reserve);
	return { client: patreonClient(ctx.http, auth), auth };
}

function newCustomer(member: PatreonMember & { userId: string }, stamp: string): Customer {
	return {
		provider: "patreon",
		providerId: member.userId,
		email: member.email,
		userId: null,
		createdAt: stamp,
		updatedAt: stamp,
	};
}

function hasUser(member: PatreonMember): member is PatreonMember & { userId: string } {
	return member.userId !== null;
}

// ---------------------------------------------------------------------------
// Webhooks

/** Re-reads a member from Patreon and writes its customer and grant. */
async function syncMember(
	ctx: PluginContext,
	settings: PaymentsSettings,
	memberId: string,
	now: Date,
): Promise<Outcome> {
	const api = patreon(ctx, settings);
	if (!api) throw new Error("No Patreon access token, so the member can't be read.");
	const fetched = await api.client.getMember(memberId);
	const readAt = Date.now();
	const { customers, grants } = stores(ctx);
	const key = grantKey("patreon", memberId);
	if (!fetched.ok) {
		if (fetched.status !== 404) throw new Error(`Patreon: ${fetched.message}`);
		// Patreon deletes memberships that never paid.
		const stored = await grants.get(key);
		if (!stored) return { state: "ignored", object: memberId, note: "Patreon has no such member." };
		const written = await writeGrant(grants, key, deletedGrant(stored, readAt, now));
		return {
			state: "applied",
			object: memberId,
			note: written === "stale" ? STALE_NOTE : "Deleted on Patreon: access ended.",
		};
	}
	const member = readMemberDocument(fetched.data);
	if (!member) return { state: "ignored", object: memberId, note: "Unreadable member." };
	if (
		settings.patreonCampaignId &&
		member.campaignId &&
		member.campaignId !== settings.patreonCampaignId
	) {
		return { state: "ignored", object: member.id, note: "A member of another campaign." };
	}
	if (!hasUser(member)) {
		return { state: "ignored", object: member.id, note: "No Patreon user on the member." };
	}
	const access = memberAccess(member, { graceDays: settings.graceDays, now });
	if (member.patronStatus === null && access.status === "ended" && !(await grants.get(key))) {
		// Free members give no access; keep no records for them.
		return { state: "ignored", object: member.id, note: "Not a paying member." };
	}
	const stamp = now.toISOString();
	await mergeDocument(
		customers,
		customerKey("patreon", member.userId),
		newCustomer({ ...member, email: null }, stamp),
		customerChanges({ email: member.email }, now),
	);
	const written = await writeGrant(
		grants,
		key,
		memberGrant(member, access, readAt, now),
		revival(stores(ctx).tombstones),
	);
	const status = member.patronStatus ?? "free member";
	return {
		state: "applied",
		object: member.id,
		note:
			written === "stale"
				? STALE_NOTE
				: `${status}: access ${access.status === "active" ? `until ${access.validUntil}` : "ended"}.`,
	};
}

export async function patreonWebhook(
	input: unknown,
	headers: { signature: string | undefined; event: string | undefined },
	ctx: PluginContext,
) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.patreonWebhookSecret) return text(503, "Patreon isn't set up on this site.");
	const body = input instanceof Uint8Array ? input : new Uint8Array();
	if (!verifyPatreonSignature(settings.patreonWebhookSecret, headers.signature, body)) {
		return text(400, "Invalid signature.");
	}
	const event = headers.event?.trim();
	if (!isEventName(event)) return text(400, "Missing X-Patreon-Event.");
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return text(400, "Not a Patreon event.");
	}

	const { events } = stores(ctx);
	const eventId = await patreonEventId(event, body);
	const key = eventKey("patreon", eventId);
	const action = patreonAction(event, payload);
	const now = new Date();
	const seen = await recordEvent(events, key, {
		provider: "patreon",
		eventId,
		type: event,
		state: "received",
		receivedAt: now.toISOString(),
		appliedAt: null,
		attempts: 1,
		object: action.kind === "member" ? action.memberId : null,
		note: null,
		lastError: null,
	});
	if (seen === "done") return text(200, "Already handled.");

	try {
		const outcome: Outcome =
			action.kind === "ignore"
				? { state: "ignored", object: null, note: action.note }
				: await syncMember(ctx, settings, action.memberId, now);
		await finishEvent(events, key, outcome.state, outcome, new Date());
		return text(200, outcome.state === "applied" ? "Applied." : "Ignored.");
	} catch (error) {
		const message = errorMessage(error);
		ctx.log.error(`Patreon ${event} delivery ${eventId} failed: ${message}`);
		try {
			await failEvent(events, key, message);
		} catch {
			// The delivery is retried either way.
		}
		return text(500, "Couldn't apply the event; Patreon will retry.");
	}
}

// ---------------------------------------------------------------------------
// Nightly reconcile

interface PassCounts {
	pages: number;
	members: number;
	written: number;
	closed: number;
}

export interface ReconcileState {
	/** The pass in progress: the page to read next (null: the first) and members to skip on it. */
	pass: (PassCounts & { startedAt: string; cursor: string | null; skip: number }) | null;
	lastRun: { at: string; error: string | null } | null;
	lastPass: (PassCounts & { startedAt: string; finishedAt: string }) | null;
}

export async function readReconcileState(ctx: PluginContext): Promise<ReconcileState> {
	const stored = await ctx.kv.get<ReconcileState>(RECONCILE_STATE);
	return {
		pass: stored?.pass ?? null,
		lastRun: stored?.lastRun ?? null,
		lastPass: stored?.lastPass ?? null,
	};
}

function newPass(now: Date): NonNullable<ReconcileState["pass"]> {
	return {
		startedAt: now.toISOString(),
		cursor: null,
		skip: 0,
		pages: 0,
		members: 0,
		written: 0,
		closed: 0,
	};
}

interface PageResult {
	members: number;
	written: number;
	closed: number;
	/** Index on the page where the run stopped; null when the page is done. */
	stoppedAt: number | null;
}

/**
 * Applies one page of members, from `skip` on: reads their stored grants in
 * one call, then writes only what changed (customers in one batch, grants one
 * by one behind the `sourceUpdatedAt` guard) for as long as the call budget
 * lasts.
 */
async function applyPage(
	ctx: PluginContext,
	settings: PaymentsSettings,
	members: readonly PatreonMember[],
	skip: number,
	readAt: number,
	calls: Calls,
): Promise<PageResult> {
	const { customers, grants } = stores(ctx);
	const now = new Date(readAt);
	const candidates = members
		.map((member, index) => ({ member, index }))
		.filter(
			(item): item is { member: PatreonMember & { userId: string }; index: number } =>
				item.index >= skip && hasUser(item.member),
		);
	if (candidates.length === 0) return { members: 0, written: 0, closed: 0, stoppedAt: null };

	calls.use();
	const stored = await grants.getMany(
		candidates.map(({ member }) => grantKey("patreon", member.id)),
	);
	const work: Array<{
		member: PatreonMember & { userId: string };
		index: number;
		key: string;
		desired: Grant;
		existing: Grant | null;
		decision: "create" | "update";
	}> = [];
	for (const { member, index } of candidates) {
		const key = grantKey("patreon", member.id);
		const access = memberAccess(member, { graceDays: settings.graceDays, now });
		const desired = memberGrant(member, access, readAt, now);
		const existing = stored.get(key) ?? null;
		const decision = reconcileDecision(existing, desired, now);
		if (decision !== "skip") work.push({ member, index, key, desired, existing, decision });
	}
	if (work.length === 0) {
		return { members: candidates.length, written: 0, closed: 0, stoppedAt: null };
	}

	// Two calls for customers, one for remembered revocations.
	const affordable = Math.max(0, calls.left - END_CALLS - 3);
	const doing = work.slice(0, affordable);
	let stoppedAt = doing.length < work.length ? (work[doing.length]?.index ?? null) : null;
	const seenBefore = (stop: number | null) =>
		stop === null ? candidates.length : candidates.filter((item) => item.index < stop).length;
	if (doing.length === 0)
		return { members: seenBefore(stoppedAt), written: 0, closed: 0, stoppedAt };

	// Customers of members who get access: new ones, and changed addresses.
	const stamp = now.toISOString();
	const active = doing.filter((item) => item.desired.status === "active");
	if (active.length > 0) {
		calls.use();
		const current = await customers.getMany([
			...new Set(active.map((item) => item.desired.customer)),
		]);
		const writes = new Map<string, Customer>();
		for (const { member, desired } of active) {
			const existing = current.get(desired.customer);
			if (!existing) writes.set(desired.customer, newCustomer(member, stamp));
			else if (member.email && existing.email !== member.email) {
				writes.set(desired.customer, { ...existing, email: member.email, updatedAt: stamp });
			}
		}
		if (writes.size > 0) {
			calls.use();
			await customers.putMany([...writes].map(([id, data]) => ({ id, data })));
		}
	}

	// Grants created anew keep the revocation a deleted account's grant had.
	const creating = doing.filter((item) => item.decision === "create").map((item) => item.key);
	let revocations = new Map<string, Revocation>();
	if (creating.length > 0) {
		calls.use();
		revocations = await revocationsFor(stores(ctx).tombstones, creating);
	}

	let written = 0;
	let closed = 0;
	for (const item of doing) {
		// A create that lost to a webhook's write took three more calls than planned.
		if (calls.left - END_CALLS < 1) {
			stoppedAt = item.index;
			break;
		}
		calls.use();
		let applied = false;
		if (item.decision === "create") {
			const revocation = revocations.get(item.key) ?? null;
			const desired = revocation
				? { ...item.desired, revokedReason: revocation.reason, revokedAt: revocation.at }
				: item.desired;
			const created = await grants.compareAndSet(item.key, null, desired);
			if (created.applied) applied = true;
			else {
				// A webhook wrote it meanwhile: replace it only with newer state
				// (updateIf, then at worst another compareAndSet and a get).
				calls.use(3);
				applied =
					(await writeGrant(grants, item.key, item.desired, { known: revocation })) !== "stale";
			}
		} else {
			const updated = await grants.updateIf(item.key, {
				where: { sourceUpdatedAt: { lt: item.desired.sourceUpdatedAt } },
				set: grantChanges(item.desired),
			});
			applied = updated.applied;
		}
		if (!applied) continue;
		written++;
		if (item.existing?.status === "active" && item.desired.status === "ended") closed++;
	}
	return { members: seenBefore(stoppedAt), written, closed, stoppedAt };
}

/**
 * One reconcile run: up to five pages of the campaign's members, from the
 * cursor kept in KV. An unfinished pass schedules its next run a minute
 * later; a failed one, after 15 minutes when Patreon may recover, otherwise
 * at the next nightly run.
 *
 * - `nightly`: continue the pass in progress, or start one; renew the
 *   creator's token first when under 7 days remain;
 * - `continue`: continue the pass in progress, if any.
 *
 * It also keeps track of the connection (`patreon-hold.ts`): a members read
 * refused for good starts a break; one that works again while broken marks
 * it fixed and starts the pass over, and the first full pass after the fix
 * ends the hold. While broken, it has the connection task send the day's
 * alert.
 */
export async function runReconcile(
	ctx: PluginContext,
	mode: "nightly" | "continue",
): Promise<void> {
	const settings = await loadSettings(ctx.settings);
	const calls = new Calls(CALLS_PER_RUN - 2);
	// A renewal after a 401 leaves enough to read the stored grants and end the run.
	const api = patreon(ctx, settings, calls, END_CALLS + 1);
	const campaignId = settings.patreonCampaignId;
	if (!api || !campaignId) return;
	const { client, auth } = api;
	const state = await readReconcileState(ctx);
	// Imports newly pasted values, recovers a lost lease, renews when due.
	if (mode === "nightly") await auth.renewIfDue();
	else await auth.load();
	const started = new Date();
	// The hold ends after a full pass that started once the connection worked again.
	const fixedAt = auth.doc?.fixedAt ?? null;
	if (fixedAt && (!state.pass || state.pass.startedAt < fixedAt)) state.pass = newPass(started);
	if (!state.pass) {
		if (mode === "continue") return;
		state.pass = newPass(started);
	}
	let pass = state.pass;
	let pages = 0;
	let finished = false;
	let error: string | null = null;
	let retryable = false;
	let refused = false;
	while (pages < PAGES_PER_RUN && calls.left >= PAGE_MIN_CALLS + END_CALLS) {
		calls.use();
		const fetched = await client.listMembers(campaignId, pass.cursor);
		if (!fetched.ok) {
			error = `Patreon: ${fetched.message}`;
			retryable = fetched.retryable;
			refused = fetched.refused === true;
			break;
		}
		const readAt = Date.now();
		const doc = auth.doc;
		if (doc && brokenNow(doc) && (!auth.renews || doc.state !== "needs_reconnect")) {
			// It works again. Pages read before now don't count towards ending the hold.
			calls.use(2);
			auth.doc = await noteFixed(ctx, doc, new Date(readAt));
			await ctx.cron?.schedule(CONNECTION_TASK, { schedule: new Date(readAt).toISOString() });
			const restartAt = new Date(auth.doc.fixedAt ?? readAt);
			if (pass.cursor !== null || pass.skip > 0) {
				state.pass = pass = newPass(restartAt);
				continue;
			}
			state.pass = pass = newPass(restartAt);
		}
		const page = readMembersPage(fetched.data);
		if (!page) {
			error = "Patreon sent an unreadable page of members.";
			break;
		}
		pages++;
		const result = await applyPage(ctx, settings, page.members, pass.skip, readAt, calls);
		pass.members += result.members;
		pass.written += result.written;
		pass.closed += result.closed;
		if (result.stoppedAt !== null) {
			pass.skip = result.stoppedAt;
			break;
		}
		pass.pages++;
		pass.skip = 0;
		if (!page.next) {
			finished = true;
			break;
		}
		pass.cursor = page.next;
	}

	const now = new Date();
	const stamp = now.toISOString();
	state.lastRun = { at: stamp, error };
	if (finished) {
		const { cursor: _cursor, skip: _skip, ...counts } = pass;
		state.lastPass = { ...counts, finishedAt: stamp };
		state.pass = null;
		const doc = auth.doc;
		if (doc?.fixedAt && pass.startedAt >= doc.fixedAt) auth.doc = await endHold(ctx, doc, now);
	}
	await ctx.kv.set(RECONCILE_STATE, state);
	if (state.pass && (!error || retryable)) {
		const delay = error ? RETRY_AFTER_MS : CONTINUE_AFTER_MS;
		await ctx.cron?.schedule(RECONCILE_NEXT_TASK, {
			schedule: new Date(Date.now() + delay).toISOString(),
		});
	}
	if (refused) auth.doc = await noteRefused(ctx, auth.doc, now);
	if (alertDue(auth.doc, now)) await ctx.cron?.schedule(CONNECTION_TASK, { schedule: stamp });
	if (error) ctx.log.warn(`Patreon reconcile stopped: ${error}`);
}

/**
 * The one-shot task that follows a change of the connection. While it's
 * broken: the day's alert. Once it works again: unpauses the site's Patreon
 * webhook if Patreon paused it (Patreon then sends what it held back), and
 * starts a full pass, which ends the hold.
 */
export async function connectionFollowUp(ctx: PluginContext): Promise<void> {
	const settings = await loadSettings(ctx.settings);
	const calls = new Calls(CALLS_PER_RUN - 1);
	const api = patreon(ctx, settings, calls);
	let doc: PatreonConnection | null;
	if (api) {
		await api.auth.load();
		doc = api.auth.doc;
	} else {
		calls.use();
		doc = await readConnection(ctx);
	}
	if (!doc) return;
	if (brokenNow(doc)) {
		await alertIfDue(ctx, settings, doc, new Date(), calls);
		return;
	}
	const fixedAt = doc.fixedAt;
	if (!api || !fixedAt) return;
	if (!doc.webhookCheck || doc.webhookCheck.at < fixedAt) {
		const result = await resumeOurWebhook(ctx, api.client, calls);
		const stamp = new Date().toISOString();
		calls.use();
		await connectionStore(ctx).updateIf(CONNECTION_KEY, {
			where: { fixedAt },
			set: { webhookCheck: { at: stamp, result } },
		});
	}
	if (!settings.patreonCampaignId) return;
	// A pass that started after the fix ends the hold; start one unless it's under way.
	const state = await readReconcileState(ctx);
	if (state.pass && state.pass.startedAt >= fixedAt) return;
	state.pass = newPass(new Date());
	await ctx.kv.set(RECONCILE_STATE, state);
	await ctx.cron?.schedule(RECONCILE_NEXT_TASK, { schedule: new Date().toISOString() });
}

/** The path every site's Patreon webhook URL ends with. */
function webhookPath(ctx: PluginContext): string {
	return `/_emdash/api/plugins/${ctx.plugin.id}/webhooks/patreon`;
}

/** Finds this site's webhook among the client's and unpauses it when paused. */
async function resumeOurWebhook(
	ctx: PluginContext,
	client: PatreonClient,
	calls: Calls,
): Promise<string> {
	calls.use();
	const listed = await client.listWebhooks();
	if (!listed.ok) {
		return listed.status === 401 || listed.status === 403
			? `Patreon didn't let the plugin read its webhooks (${listed.status}); if Patreon paused the webhook, unpause it on Patreon's client page.`
			: `Couldn't read the webhooks: ${listed.message}`;
	}
	const path = webhookPath(ctx);
	const exact = ctx.url(path);
	const ours = readWebhooks(listed.data).filter(
		(webhook: PatreonWebhook) => webhook.uri === exact || webhook.uri.endsWith(path),
	);
	if (ours.length === 0) {
		return "Patreon lists no webhook for this site made with this client; if you made it on Patreon's page and it's paused, unpause it there.";
	}
	const paused = ours.filter((webhook) => webhook.paused).slice(0, 2);
	if (paused.length === 0) return "The webhook wasn't paused.";
	let resumed = 0;
	let failed: string | null = null;
	for (const webhook of paused) {
		calls.use();
		const patched = await client.resumeWebhook(webhook);
		if (patched.ok) resumed++;
		else failed = `${patched.status}: ${patched.message}`;
	}
	if (failed) {
		return `Patreon refused to unpause the webhook (${failed}); unpause it on Patreon's client page.`;
	}
	return resumed === 1
		? "The webhook was paused; it was unpaused, and Patreon sends what it held back."
		: `${resumed} webhooks were paused; they were unpaused, and Patreon sends what it held back.`;
}

/** Admin "Renew now": renews the creator's token whatever its expiry. */
export async function renewPatreonToken(ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	const api = patreon(ctx, settings);
	if (!api) return { ok: false, error: "not-configured" };
	if (!api.auth.renews) {
		return {
			ok: false,
			error: "renewal-not-set-up",
			connection: connectionView(settings, api.auth.doc),
		};
	}
	const outcome: RenewalOutcome = await api.auth.renewNow();
	return {
		ok: outcome === "renewed",
		outcome,
		connection: connectionView(settings, api.auth.doc),
	};
}

/** The connection as the overview shows it (imports newly pasted values, so they're used at once). */
export async function patreonConnection(ctx: PluginContext, settings: PaymentsSettings) {
	const api = patreon(ctx, settings);
	if (!api) return connectionView(settings, await readConnection(ctx));
	await api.auth.load();
	return connectionView(settings, api.auth.doc);
}

/** Admin: starts a pass now (or continues the one in progress) without waiting for the night. */
export async function startReconcile(ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.patreonAccessToken || !settings.patreonCampaignId) {
		return { ok: false, error: "not-configured" };
	}
	const state = await readReconcileState(ctx);
	if (!state.pass) {
		state.pass = newPass(new Date());
		await ctx.kv.set(RECONCILE_STATE, state);
	}
	await ctx.cron?.schedule(RECONCILE_NEXT_TASK, { schedule: new Date().toISOString() });
	return { ok: true, pass: state.pass };
}

/** Admin: the creator's campaigns and their tiers, to find the IDs the settings and tiers need. */
export async function listCampaigns(ctx: PluginContext) {
	const api = patreon(ctx, await loadSettings(ctx.settings));
	if (!api) return { ok: false, error: "not-configured" };
	const fetched = await api.client.listCampaigns();
	if (!fetched.ok) {
		return { ok: false, error: "patreon-error", status: fetched.status, message: fetched.message };
	}
	return { ok: true, campaigns: readCampaigns(fetched.data) };
}
