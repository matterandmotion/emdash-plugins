/**
 * Patreon, through `fetch` (API v2, JSON:API documents): webhook signatures,
 * reading members, the access a membership gives, and the few API calls the
 * plugin makes. Webhook payloads only say which member changed; the member is
 * always re-read from the API, so late or repeated deliveries can't roll
 * anything back.
 */
import {
	hmacMd5,
	sha256,
	timingSafeEqualStrings,
	toHex,
	utf8,
} from "@matterandmotion/emdash-plugin-toolkit";
import { RENEWAL_LEEWAY_MS } from "../access.js";
import type { Grant, GrantStatus } from "../ledger.js";

export const PATREON_API = "https://www.patreon.com/api/oauth2/v2";
/** Patreon drops API calls without a User-Agent. */
export const PATREON_USER_AGENT = "emdash-payments";
/** Members per page in the nightly reconcile. */
export const MEMBERS_PAGE_SIZE = 100;
const DAY = 86_400_000;
/**
 * Access for an active membership with no charge dates (a gift, a trial or a
 * pledge not charged yet): this long from the read. The nightly reconcile
 * renews it while the membership lasts.
 */
export const UNDATED_WINDOW_MS = 35 * DAY;
/** The reconcile renews an undated grant once it ends within this time. */
export const UNDATED_REFRESH_MS = 14 * DAY;

/** Triggers to choose for the webhook (shown in the overview and README). */
export const PATREON_WEBHOOK_EVENTS = [
	"members:create",
	"members:update",
	"members:delete",
	"members:pledge:create",
	"members:pledge:update",
	"members:pledge:delete",
];

/** Member attributes the plugin reads. */
const MEMBER_FIELDS = [
	"email",
	"patron_status",
	"last_charge_date",
	"last_charge_status",
	"next_charge_date",
	"pledge_cadence",
	"is_free_trial",
	"is_gifted",
	"currently_entitled_amount_cents",
].join(",");

/** Last charge results that take access away at once. */
const REVOKING_CHARGES = new Set(["Fraud", "Refunded", "Refunded by Patreon"]);

const MEMBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID = /^\d{1,20}$/;
const EVENT_NAME = /^[a-z_]{1,32}(?::[a-z_]{1,32}){1,3}$/;
const SIGNATURE = /^[0-9a-f]{32}$/;
const CURSOR = /^[A-Za-z0-9_\-.~+/=]{1,500}$/;

export function isMemberId(value: unknown): value is string {
	return typeof value === "string" && MEMBER_ID.test(value);
}

/** Patreon user, campaign and tier IDs are decimal strings. */
export function isPatreonId(value: unknown): value is string {
	return typeof value === "string" && NUMERIC_ID.test(value);
}

export function isEventName(value: unknown): value is string {
	return typeof value === "string" && EVENT_NAME.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function time(value: unknown): number | null {
	if (typeof value !== "string" || value.length > 64) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function emailOf(value: unknown): string | null {
	return typeof value === "string" && value.includes("@") ? value.trim().toLowerCase() : null;
}

function stringOf(value: unknown, max = 64): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** A relationship's single ID (`relationships.<name>.data.id`). */
function relatedId(relationships: Record<string, unknown> | null, name: string): string | null {
	const data = record(record(relationships?.[name])?.data);
	return isPatreonId(data?.id) ? data.id : null;
}

/** A relationship's IDs (`relationships.<name>.data[].id`). */
function relatedIds(relationships: Record<string, unknown> | null, name: string): string[] {
	const data = record(relationships?.[name])?.data;
	if (!Array.isArray(data)) return [];
	const ids = data.map((item) => record(item)?.id).filter(isPatreonId);
	return [...new Set(ids)].sort();
}

// ---------------------------------------------------------------------------
// Webhook signatures

/**
 * Checks a webhook: `X-Patreon-Signature` is the hex HMAC-MD5 of the raw body,
 * keyed with the webhook's secret. MD5 is pure JavaScript (the toolkit's),
 * because Node's WebCrypto has none.
 */
export function verifyPatreonSignature(
	secret: string,
	header: string | undefined,
	body: Uint8Array,
): boolean {
	if (!secret || !header) return false;
	const given = header.trim().toLowerCase();
	if (!SIGNATURE.test(given)) return false;
	return timingSafeEqualStrings(given, toHex(hmacMd5(utf8(secret), body)));
}

/**
 * Patreon sends no event ID, so a delivery is identified by its trigger and
 * its exact body: the first 32 hex digits of SHA-256(`<trigger>\n<body>`).
 * Patreon's retries resend the same body, so they find the same record.
 */
export async function patreonEventId(event: string, body: Uint8Array): Promise<string> {
	const prefix = utf8(`${event}\n`);
	const bytes = new Uint8Array(prefix.length + body.length);
	bytes.set(prefix);
	bytes.set(body, prefix.length);
	return toHex(await sha256(bytes)).slice(0, 32);
}

// ---------------------------------------------------------------------------
// Events

export type PatreonAction =
	/** Something changed on a membership: re-read the member. */
	{ kind: "member"; memberId: string } | { kind: "ignore"; note: string };

/** What the plugin does about a delivery of trigger `event`. */
export function patreonAction(event: string, payload: unknown): PatreonAction {
	if (!event.startsWith("members:")) return { kind: "ignore", note: `Not used: ${event}.` };
	const data = record(record(payload)?.data);
	if (data?.type !== "member" || !isMemberId(data.id)) {
		return { kind: "ignore", note: "No member in the payload." };
	}
	return { kind: "member", memberId: data.id.toLowerCase() };
}

// ---------------------------------------------------------------------------
// Members

export interface PatreonMember {
	id: string;
	userId: string | null;
	campaignId: string | null;
	/** Lowercased; null without the `campaigns.members[email]` scope or when the patron hides it. */
	email: string | null;
	/** `active_patron`, `declined_patron`, `former_patron` or null (never paid: a free member). */
	patronStatus: string | null;
	/** `Paid`, `Declined`, `Pending`, `Refunded`, `Fraud` and others; null if never charged. */
	lastChargeStatus: string | null;
	/** Milliseconds. */
	lastChargeDate: number | null;
	nextChargeDate: number | null;
	/** Months between charges (1 monthly, 12 yearly). */
	cadenceMonths: number | null;
	isFreeTrial: boolean;
	isGifted: boolean;
	/** Tier IDs the member is entitled to now (`currently_entitled_tiers`), sorted. */
	tierIds: string[];
}

/** Reads a member resource (`{ type: "member", id, attributes, relationships }`). */
export function readMember(value: unknown): PatreonMember | null {
	const resource = record(value);
	if (resource?.type !== "member" || !isMemberId(resource.id)) return null;
	const attributes = record(resource.attributes) ?? {};
	const relationships = record(resource.relationships);
	const cadence =
		typeof attributes.pledge_cadence === "string"
			? Number(attributes.pledge_cadence)
			: attributes.pledge_cadence;
	return {
		id: resource.id.toLowerCase(),
		userId: relatedId(relationships, "user"),
		campaignId: relatedId(relationships, "campaign"),
		email: emailOf(attributes.email),
		patronStatus: stringOf(attributes.patron_status),
		lastChargeStatus: stringOf(attributes.last_charge_status),
		lastChargeDate: time(attributes.last_charge_date),
		nextChargeDate: time(attributes.next_charge_date),
		cadenceMonths:
			typeof cadence === "number" && Number.isInteger(cadence) && cadence > 0 && cadence <= 24
				? cadence
				: null,
		isFreeTrial: attributes.is_free_trial === true,
		isGifted: attributes.is_gifted === true,
		tierIds: relatedIds(relationships, "currently_entitled_tiers"),
	};
}

/** The member in a single-member document (`GET /members/{id}`). */
export function readMemberDocument(body: unknown): PatreonMember | null {
	return readMember(record(body)?.data);
}

export interface MembersPage {
	members: PatreonMember[];
	/** Cursor of the next page; null on the last one. */
	next: string | null;
	total: number | null;
}

/** A page of `GET /campaigns/{id}/members`. Unreadable members are skipped. */
export function readMembersPage(body: unknown): MembersPage | null {
	const document = record(body);
	if (!document || !Array.isArray(document.data)) return null;
	const members = document.data.map(readMember).filter((member) => member !== null);
	const pagination = record(record(document.meta)?.pagination);
	const next = record(pagination?.cursors)?.next;
	const total = pagination?.total;
	return {
		members,
		next: typeof next === "string" && CURSOR.test(next) ? next : null,
		total: typeof total === "number" && Number.isFinite(total) ? total : null,
	};
}

/** `ms` plus whole calendar months (UTC), keeping the day where the month has it. */
export function addMonths(ms: number, months: number): number {
	const date = new Date(ms);
	const day = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() + months);
	const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	date.setUTCDate(Math.min(day, lastDay));
	return date.getTime();
}

export interface MembershipAccess {
	status: GrantStatus;
	validUntil: string;
	/** End of the paid period, for "renews on" and "ends on". */
	periodEnd: string | null;
	/** True when the patron left and access ends with the paid period. */
	cancelAtPeriodEnd: boolean;
}

/**
 * How long a membership gives access (the README has the table):
 * - `active_patron`: to the next charge date (or the last charge plus the
 *   pledge cadence) plus two days for the renewal; with no dates at all (a
 *   gift, a trial), 35 days from the read, renewed by the nightly reconcile;
 * - a declined charge (`declined_patron`, or `Declined` as the last charge):
 *   `graceDays` from that charge, while Patreon retries it;
 * - `former_patron` still entitled to a tier (left with a paid period
 *   running): to the end of that period;
 * - a last charge that was refunded or flagged as fraud, `former_patron`
 *   otherwise, and free members (no patron status): no access.
 */
export function memberAccess(
	member: PatreonMember,
	options: { graceDays: number; now: Date },
): MembershipAccess {
	const now = options.now.getTime();
	const charged = member.lastChargeDate;
	const cadence = member.cadenceMonths ?? 1;
	const periodEnd =
		member.nextChargeDate ?? (charged !== null ? addMonths(charged, cadence) : null);
	const revoked = member.lastChargeStatus !== null && REVOKING_CHARGES.has(member.lastChargeStatus);
	const declined =
		member.patronStatus === "declined_patron" || member.lastChargeStatus === "Declined";
	let until = now;
	let cancelAtPeriodEnd = false;
	if (revoked) {
		// No access.
	} else if (
		declined &&
		(member.patronStatus === "active_patron" || member.patronStatus === "declined_patron")
	) {
		if (charged !== null) until = charged + options.graceDays * DAY;
	} else if (member.patronStatus === "active_patron") {
		until = periodEnd !== null ? periodEnd + RENEWAL_LEEWAY_MS : now + UNDATED_WINDOW_MS;
	} else if (member.patronStatus === "former_patron") {
		if (member.tierIds.length > 0 && charged !== null) {
			until = addMonths(charged, cadence);
			cancelAtPeriodEnd = true;
		}
	}
	return {
		status: until > now ? "active" : "ended",
		validUntil: new Date(until).toISOString(),
		periodEnd: periodEnd === null ? null : new Date(periodEnd).toISOString(),
		cancelAtPeriodEnd,
	};
}

export function patreonRef(tierId: string): string {
	return `patreon:${tierId}`;
}

/** The grant a member's state gives (`grants` key `patreon:<member id>`). */
export function memberGrant(
	member: PatreonMember & { userId: string },
	access: MembershipAccess,
	readAt: number,
	now: Date,
): Grant {
	const stamp = now.toISOString();
	return {
		provider: "patreon",
		kind: "membership",
		sourceId: member.id,
		customer: `patreon:${member.userId}`,
		refs: member.tierIds.map(patreonRef),
		status: access.status,
		providerStatus: member.patronStatus ?? "none",
		validUntil: access.validUntil,
		periodEnd: access.periodEnd,
		cancelAtPeriodEnd: access.cancelAtPeriodEnd,
		sourceUpdatedAt: readAt,
		createdAt: stamp,
		updatedAt: stamp,
	};
}

/** The grant of a member Patreon no longer has (deleted). */
export function deletedGrant(stored: Grant, readAt: number, now: Date): Grant {
	const stamp = now.toISOString();
	return {
		...stored,
		status: "ended",
		providerStatus: "deleted",
		validUntil: stamp,
		cancelAtPeriodEnd: false,
		sourceUpdatedAt: readAt,
		updatedAt: stamp,
	};
}

/**
 * What the reconcile does with a member: write a grant it hasn't got (only
 * one that gives access, so a campaign's past patrons aren't copied in),
 * update one that changed, or leave it. An undated grant is renewed only once
 * it ends within two weeks, so a reconcile doesn't rewrite it every night.
 */
export function reconcileDecision(
	stored: Grant | null,
	desired: Grant,
	now: Date,
): "create" | "update" | "skip" {
	if (!stored) return desired.status === "active" ? "create" : "skip";
	if (stored.sourceUpdatedAt >= desired.sourceUpdatedAt) return "skip";
	const same =
		stored.status === desired.status &&
		stored.providerStatus === desired.providerStatus &&
		stored.customer === desired.customer &&
		stored.cancelAtPeriodEnd === desired.cancelAtPeriodEnd &&
		stored.periodEnd === desired.periodEnd &&
		[...stored.refs].sort().join(" ") === [...desired.refs].sort().join(" ");
	if (!same) return "update";
	if (stored.validUntil === desired.validUntil) return "skip";
	if (desired.periodEnd !== null) return "update";
	const storedUntil =
		stored.validUntil === null ? Number.POSITIVE_INFINITY : Date.parse(stored.validUntil);
	return storedUntil - now.getTime() < UNDATED_REFRESH_MS ? "update" : "skip";
}

// ---------------------------------------------------------------------------
// API

export function memberUrl(memberId: string): string {
	return `${PATREON_API}/members/${memberId}?include=currently_entitled_tiers,user,campaign&fields%5Bmember%5D=${MEMBER_FIELDS}`;
}

export function campaignMembersUrl(campaignId: string, cursor: string | null): string {
	const page = cursor ? `&page%5Bcursor%5D=${encodeURIComponent(cursor)}` : "";
	return `${PATREON_API}/campaigns/${campaignId}/members?include=currently_entitled_tiers,user&fields%5Bmember%5D=${MEMBER_FIELDS}&page%5Bcount%5D=${MEMBERS_PAGE_SIZE}${page}`;
}

export function campaignsUrl(): string {
	return `${PATREON_API}/campaigns?include=tiers&fields%5Bcampaign%5D=creation_name,vanity,url&fields%5Btier%5D=title,amount_cents,published`;
}

export interface PatreonCampaign {
	id: string;
	name: string | null;
	url: string | null;
	tiers: Array<{
		id: string;
		title: string | null;
		amountCents: number | null;
		published: boolean;
	}>;
}

/** The creator's campaigns and their tiers (`GET /campaigns?include=tiers`). */
export function readCampaigns(body: unknown): PatreonCampaign[] {
	const document = record(body);
	if (!document || !Array.isArray(document.data)) return [];
	const included = Array.isArray(document.included) ? document.included.map(record) : [];
	const tiers = new Map<string, PatreonCampaign["tiers"][number]>();
	for (const item of included) {
		if (item?.type !== "tier" || !isPatreonId(item.id)) continue;
		const attributes = record(item.attributes) ?? {};
		tiers.set(item.id, {
			id: item.id,
			title: stringOf(attributes.title, 200),
			amountCents: typeof attributes.amount_cents === "number" ? attributes.amount_cents : null,
			published: attributes.published === true,
		});
	}
	const campaigns: PatreonCampaign[] = [];
	for (const value of document.data) {
		const campaign = record(value);
		if (campaign?.type !== "campaign" || !isPatreonId(campaign.id)) continue;
		const attributes = record(campaign.attributes) ?? {};
		const tierIds = relatedIds(record(campaign.relationships), "tiers");
		campaigns.push({
			id: campaign.id,
			name: stringOf(attributes.creation_name, 200) ?? stringOf(attributes.vanity, 200),
			url: stringOf(attributes.url, 500),
			tiers: tierIds.map(
				(id) => tiers.get(id) ?? { id, title: null, amountCents: null, published: false },
			),
		});
	}
	return campaigns;
}

export type PatreonResult<T> =
	| { ok: true; data: T }
	| {
			ok: false;
			status: number;
			message: string;
			retryable: boolean;
			/**
			 * A 401 or 403 that a renewed token couldn't fix (or no renewal was
			 * possible): the token is refused, and only the creator can fix it.
			 * False for answers worth retrying soon (another run was renewing,
			 * Patreon was busy).
			 */
			refused?: boolean;
	  };

export interface Fetcher {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** What a request does after Patreon refused its access token (401). */
export type RefusalDecision =
	/** Retry once with this token (renewed now, or by another run). */
	| { retry: string }
	/** Don't retry; `conclusive` when the token is refused for good (not worth retrying soon). */
	| { conclusive: boolean };

/**
 * Where a client gets its access token, and what it does after a 401. A
 * plain string is a token used as is (no renewal).
 */
export interface TokenSource {
	/** The access token to send; null when there's none to use. */
	current(): Promise<string | null>;
	/** Called after a 401 with the token Patreon refused. */
	refused(token: string): Promise<RefusalDecision>;
}

function fixedToken(token: string): TokenSource {
	return {
		current: async () => token,
		refused: async () => ({ conclusive: true }),
	};
}

async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

function failure(status: number, body: unknown): Extract<PatreonResult<never>, { ok: false }> {
	const errors = record(body)?.errors;
	const first = Array.isArray(errors) ? record(errors[0]) : null;
	const detail = stringOf(first?.detail, 300) ?? stringOf(first?.title, 300);
	return {
		ok: false,
		status,
		message: detail ?? `Patreon answered ${status}.`,
		retryable: status === 429 || status >= 500,
		...(status === 401 || status === 403 ? { refused: true } : {}),
	};
}

export function patreonClient(http: Fetcher, tokens: TokenSource | string) {
	const source = typeof tokens === "string" ? fixedToken(tokens) : tokens;

	async function send(
		url: string,
		token: string,
		init: { method: "GET" | "PATCH"; body?: string },
	): Promise<{ response: Response } | { error: string }> {
		try {
			const response = await http.fetch(url, {
				method: init.method,
				headers: {
					Authorization: `Bearer ${token}`,
					"User-Agent": PATREON_USER_AGENT,
					...(init.body ? { "Content-Type": "application/json" } : {}),
				},
				...(init.body ? { body: init.body } : {}),
			});
			return { response };
		} catch (error) {
			return {
				error: `Couldn't reach Patreon: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	/**
	 * One API call. After a 401 the token source decides: retry once with a
	 * renewed token, or give up (and whether for good).
	 */
	async function call(
		url: string,
		init: { method: "GET" | "PATCH"; body?: string } = { method: "GET" },
	): Promise<PatreonResult<unknown>> {
		const token = await source.current();
		if (!token) {
			return { ok: false, status: 0, message: "No Patreon access token.", retryable: false };
		}
		let sent = await send(url, token, init);
		if ("response" in sent && sent.response.status === 401) {
			const decision = await source.refused(token);
			if ("retry" in decision) {
				sent = await send(url, decision.retry, init);
			} else {
				const result = failure(401, await readJson(sent.response));
				return decision.conclusive ? result : { ...result, retryable: true, refused: false };
			}
		}
		if ("error" in sent) return { ok: false, status: 0, message: sent.error, retryable: true };
		const body = await readJson(sent.response);
		if (sent.response.ok && record(body)) return { ok: true, data: body };
		return failure(sent.response.status, body);
	}

	return {
		/** The member as Patreon has it now. */
		getMember: (memberId: string) => call(memberUrl(memberId)),
		/** One page of the campaign's members. */
		listMembers: (campaignId: string, cursor: string | null) =>
			call(campaignMembersUrl(campaignId, cursor)),
		/** The creator's campaigns with their tiers. */
		listCampaigns: () => call(campaignsUrl()),
		/** This client's webhooks (`w:campaigns.webhook`). */
		listWebhooks: () => call(webhooksUrl()),
		/**
		 * Unpauses a webhook; Patreon then sends what it queued while paused.
		 * Its URI and triggers are sent back unchanged.
		 */
		resumeWebhook: (webhook: PatreonWebhook) =>
			call(webhookUrl(webhook.id), {
				method: "PATCH",
				body: JSON.stringify({
					data: {
						type: "webhook",
						id: webhook.id,
						attributes: { paused: false, uri: webhook.uri, triggers: webhook.triggers },
					},
				}),
			}),
	};
}

export type PatreonClient = ReturnType<typeof patreonClient>;

// ---------------------------------------------------------------------------
// Webhooks API

/** Fields asked for: never the webhook's secret. */
const WEBHOOK_FIELDS = "paused,uri,triggers,num_consecutive_times_failed,last_attempted_at";

export function webhooksUrl(): string {
	return `${PATREON_API}/webhooks?fields%5Bwebhook%5D=${WEBHOOK_FIELDS}`;
}

export function webhookUrl(id: string): string {
	return `${PATREON_API}/webhooks/${id}`;
}

export interface PatreonWebhook {
	id: string;
	uri: string;
	paused: boolean;
	triggers: string[];
	/** Deliveries that failed in a row (events waiting when paused). */
	failures: number;
}

/** `GET /webhooks`: the webhooks this client made. */
export function readWebhooks(body: unknown): PatreonWebhook[] {
	const data = record(body)?.data;
	if (!Array.isArray(data)) return [];
	const webhooks: PatreonWebhook[] = [];
	for (const value of data) {
		const item = record(value);
		if (item?.type !== "webhook" || !isPatreonId(item.id)) continue;
		const attributes = record(item.attributes) ?? {};
		const uri = stringOf(attributes.uri, 1000);
		if (!uri) continue;
		const triggers = Array.isArray(attributes.triggers)
			? attributes.triggers.filter(isEventName)
			: [];
		const failures = attributes.num_consecutive_times_failed;
		webhooks.push({
			id: item.id,
			uri,
			// The docs' PATCH example sends the string "false"; accept both forms.
			paused: attributes.paused === true || attributes.paused === "true",
			triggers,
			failures: typeof failures === "number" && Number.isFinite(failures) ? failures : 0,
		});
	}
	return webhooks;
}

// ---------------------------------------------------------------------------
// Token renewal

/** Patreon's token endpoint (form-encoded `POST`; secrets in the body, never the URL). */
export const PATREON_TOKEN_URL = "https://www.patreon.com/api/oauth2/token";

export interface RenewalRequest {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}

export type RenewalResult =
	| {
			ok: true;
			accessToken: string;
			/** Null when Patreon sent none: keep the old one. */
			refreshToken: string | null;
			/** Seconds the new access token lasts; null when Patreon didn't say. */
			expiresIn: number | null;
	  }
	| {
			ok: false;
			/**
			 * `refused`: a 400 or 401, such as `invalid_grant` (the refresh
			 * token is spent or replaced) or `invalid_client`: only new values
			 * fix it. `retry`: a 429, a 5xx, a network error or an unreadable
			 * answer: try again at the next run.
			 */
			kind: "refused" | "retry";
			status: number;
			/** Patreon's error code (`invalid_grant`, …) when it sent a plain one. */
			code: string | null;
			/** From a 429's `retry_after_seconds`. */
			retryAfterSeconds: number | null;
	  };

const TOKEN = /^[A-Za-z0-9_\-.~+/=]{10,512}$/;
const ERROR_CODE = /^[a-z_]{1,40}$/;
/** Longest lifetime believed (a hundred years); longer or odd values count as unknown. */
const MAX_EXPIRES_IN = 100 * 366 * 86_400;

function retryAfter(body: unknown): number | null {
	const document = record(body);
	const errors = document?.errors;
	const first = Array.isArray(errors) ? record(errors[0]) : null;
	const value = first?.retry_after_seconds ?? document?.retry_after_seconds;
	const seconds = typeof value === "string" ? Number(value) : value;
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
		? Math.min(Math.ceil(seconds), 86_400)
		: null;
}

/**
 * Renews the creator's tokens (`grant_type=refresh_token`). Patreon answers
 * with a new access token and a new refresh token; the old refresh token
 * stops working. The answer's body is read here and never logged or
 * returned: only the tokens, the lifetime and a plain error code leave.
 */
export async function renewTokens(http: Fetcher, request: RenewalRequest): Promise<RenewalResult> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: request.refreshToken,
		client_id: request.clientId,
		client_secret: request.clientSecret,
	}).toString();
	let response: Response;
	try {
		response = await http.fetch(PATREON_TOKEN_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				"User-Agent": PATREON_USER_AGENT,
			},
			body,
		});
	} catch {
		return { ok: false, kind: "retry", status: 0, code: null, retryAfterSeconds: null };
	}
	const json = await readJson(response);
	const document = record(json);
	if (response.ok) {
		const accessToken = document?.access_token;
		if (typeof accessToken !== "string" || !TOKEN.test(accessToken)) {
			return {
				ok: false,
				kind: "retry",
				status: response.status,
				code: null,
				retryAfterSeconds: null,
			};
		}
		const refreshToken = document?.refresh_token;
		const expires =
			typeof document?.expires_in === "string" ? Number(document.expires_in) : document?.expires_in;
		return {
			ok: true,
			accessToken,
			refreshToken:
				typeof refreshToken === "string" && TOKEN.test(refreshToken) ? refreshToken : null,
			expiresIn:
				typeof expires === "number" &&
				Number.isInteger(expires) &&
				expires > 0 &&
				expires <= MAX_EXPIRES_IN
					? expires
					: null,
		};
	}
	const code =
		typeof document?.error === "string" && ERROR_CODE.test(document.error) ? document.error : null;
	if (response.status === 400 || response.status === 401) {
		return { ok: false, kind: "refused", status: response.status, code, retryAfterSeconds: null };
	}
	return {
		ok: false,
		kind: "retry",
		status: response.status,
		code,
		retryAfterSeconds: response.status === 429 ? retryAfter(json) : null,
	};
}
