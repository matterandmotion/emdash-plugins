/**
 * Sample Patreon API v2 documents (JSON:API), shaped like the examples on
 * docs.patreon.com:
 * - "Webhooks" → "Webhook Payloads": the `members:*` payload example (a
 *   `member` resource with `campaign` and `user` in `included`);
 * - "API Reference" → "GET /api/oauth2/v2/campaigns/{campaign_id}/members":
 *   the example response (`data[]`, `included` tiers,
 *   `meta.pagination.cursors.next` and `meta.pagination.total`);
 * - "GET /api/oauth2/v2/members/{id}" and "Resources" → "Member": the
 *   attributes (`patron_status`, `last_charge_status`, `last_charge_date`,
 *   `next_charge_date`, `pledge_cadence`, `is_free_trial`, `is_gifted`, `email`).
 *
 * IDs, names and amounts are made up.
 */

export const CAMPAIGN_ID = "123456";
export const TIER_BASIC = "54321";
export const TIER_PLUS = "54322";

/** The `members:*` webhook example from the docs, as published (a free member). */
export const DOCS_WEBHOOK_EXAMPLE = {
	data: {
		attributes: {
			currently_entitled_amount_cents: null,
			full_name: "Platform",
			is_follower: true,
			last_charge_date: null,
			last_charge_status: null,
			lifetime_support_cents: 0,
			note: "",
			patron_status: null,
			pledge_relationship_start: null,
		},
		id: "d485d5ac-6c82-42c6-9c08-c50cf01b73d7",
		relationships: {
			address: { data: null },
			campaign: { data: { id: CAMPAIGN_ID, type: "campaign" } },
			currently_entitled_tiers: { data: [] },
			user: { data: { id: "987654321", type: "user" } },
		},
		type: "member",
	},
	included: [
		{ type: "campaign", id: CAMPAIGN_ID, attributes: {} },
		{ type: "user", id: "987654321", attributes: {} },
	],
};

/** The campaign members example response from the docs (address left out). */
export const DOCS_MEMBERS_EXAMPLE = {
	data: [
		{
			attributes: {
				full_name: "Platform Team",
				is_follower: false,
				last_charge_date: "2018-04-01T21:28:06+00:00",
				last_charge_status: "Paid",
				lifetime_support_cents: 400,
				currently_entitled_amount_cents: 400,
				patron_status: "active_patron",
			},
			id: "03ca69c3-ebea-4b9a-8fac-e4a837873254",
			relationships: {
				currently_entitled_tiers: { data: [{ id: TIER_BASIC, type: "tier" }] },
			},
			type: "member",
		},
	],
	included: [
		{
			attributes: {
				amount_cents: 100,
				created_at: "2018-04-01T04:15:41.403645+00:00",
				description: "A tier",
				edited_at: "2018-04-01T02:55:36.963334+00:00",
				patron_count: 32,
				published: true,
				published_at: "2018-04-01T02:55:36.938342+00:00",
				requires_shipping: false,
				title: "Patron",
				url: "/bePatron?c=1231345&rid=54512321",
			},
			id: TIER_BASIC,
			type: "tier",
		},
	],
	meta: { pagination: { cursors: { next: "12345678ab1231cdefg" }, total: 100 } },
};

export interface MemberShape {
	id?: string;
	userId?: string | null;
	campaignId?: string;
	email?: string | null;
	patronStatus?: string | null;
	lastChargeStatus?: string | null;
	lastChargeDate?: number | null;
	nextChargeDate?: number | null;
	cadence?: number | null;
	tiers?: string[];
	isFreeTrial?: boolean;
	isGifted?: boolean;
}

const DAY = 86_400_000;
export const MEMBER_A = "0b1f6a2e-4c3d-4e5f-8a9b-0c1d2e3f4a5b";

function iso(ms: number | null | undefined): string | null {
	return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

/** A member resource as the API returns it with our includes and fields. */
export function memberResource(shape: MemberShape = {}, withCampaign = true) {
	const now = Date.now();
	const status = shape.patronStatus === undefined ? "active_patron" : shape.patronStatus;
	const tiers = shape.tiers ?? [TIER_BASIC];
	return {
		type: "member",
		id: shape.id ?? MEMBER_A,
		attributes: {
			email: shape.email === undefined ? "Patron@Example.com" : shape.email,
			patron_status: status,
			last_charge_status: shape.lastChargeStatus === undefined ? "Paid" : shape.lastChargeStatus,
			last_charge_date: iso(
				shape.lastChargeDate === undefined ? now - 5 * DAY : shape.lastChargeDate,
			),
			next_charge_date: iso(
				shape.nextChargeDate === undefined ? now + 25 * DAY : shape.nextChargeDate,
			),
			pledge_cadence: shape.cadence === undefined ? 1 : shape.cadence,
			is_free_trial: shape.isFreeTrial ?? false,
			is_gifted: shape.isGifted ?? false,
			currently_entitled_amount_cents: tiers.length > 0 ? 500 : 0,
		},
		relationships: {
			currently_entitled_tiers: { data: tiers.map((id) => ({ id, type: "tier" })) },
			user: { data: shape.userId === null ? null : { id: shape.userId ?? "1001", type: "user" } },
			...(withCampaign
				? { campaign: { data: { id: shape.campaignId ?? CAMPAIGN_ID, type: "campaign" } } }
				: {}),
		},
	};
}

/** `GET /members/{id}` with `include=currently_entitled_tiers,user,campaign`. */
export function memberDocument(shape: MemberShape = {}) {
	const resource = memberResource(shape);
	return {
		data: resource,
		included: [
			{ type: "campaign", id: shape.campaignId ?? CAMPAIGN_ID },
			...(shape.userId === null ? [] : [{ type: "user", id: shape.userId ?? "1001" }]),
			...(shape.tiers ?? [TIER_BASIC]).map((id) => ({ type: "tier", id })),
		],
		links: { self: `https://www.patreon.com/api/oauth2/v2/members/${resource.id}` },
	};
}

/** A page of `GET /campaigns/{id}/members` with `include=currently_entitled_tiers,user`. */
export function membersPage(shapes: MemberShape[], next: string | null, total?: number) {
	return {
		data: shapes.map((shape) => memberResource(shape, false)),
		included: [],
		meta: {
			pagination: {
				...(next ? { cursors: { next } } : { cursors: {} }),
				total: total ?? shapes.length,
			},
		},
	};
}

/** A `members:*` webhook payload for a member, like the docs example. */
export function webhookPayload(shape: MemberShape = {}) {
	const resource = memberResource(shape);
	return {
		data: {
			...resource,
			attributes: {
				...resource.attributes,
				full_name: "A Patron",
				is_follower: false,
				lifetime_support_cents: 500,
				note: "",
				pledge_relationship_start: new Date(Date.now() - 40 * DAY).toISOString(),
			},
		},
		included: [
			{ type: "campaign", id: CAMPAIGN_ID, attributes: {} },
			{ type: "user", id: shape.userId ?? "1001", attributes: {} },
		],
	};
}

/** A JSON:API error document, as Patreon sends with 4xx answers. */
export function patreonError(status: number, detail: string) {
	return {
		errors: [
			{ code: 1, code_name: "Error", detail, id: "e1", status: String(status), title: detail },
		],
	};
}

// ---------------------------------------------------------------------------
// Token renewal and webhooks (made-up values)
//
// - "Authorization" → "Step 7 - Keeping up to date": the refresh request
//   (`grant_type=refresh_token`, `refresh_token`, `client_id`,
//   `client_secret`, form-encoded) and its answer (`access_token`,
//   `refresh_token`, `expires_in`, `scope`, `token_type`);
// - "Rate Limits": a 429 carries `retry_after_seconds` in its error;
// - "Webhooks" → "GET /api/oauth2/v2/webhooks" and "PATCH
//   /api/oauth2/v2/webhooks/{id}": the webhook resource's attributes.

/** Made-up renewal values (a client and its creator tokens); none is real. */
export const RENEWAL = {
	clientId: "clientId_madeUp0123456789",
	clientSecret: "clientSecret_madeUp0123456789",
	accessToken: "accessToken_pasted000000001",
	refreshToken: "refreshToken_pasted00000001",
};

/** The four renewal values as settings entries. */
export const RENEWAL_SETTINGS = {
	patreonClientId: RENEWAL.clientId,
	patreonClientSecret: RENEWAL.clientSecret,
	patreonAccessToken: RENEWAL.accessToken,
	patreonRefreshToken: RENEWAL.refreshToken,
};

/** The `n`th pair Patreon hands out (made up). */
export function renewedPair(n: number) {
	return {
		accessToken: `accessToken_renewed${String(n).padStart(8, "0")}`,
		refreshToken: `refreshToken_renewed${String(n).padStart(8, "0")}`,
	};
}

/** Patreon's answer to a renewal: the `n`th pair, valid for `days` days. */
export function tokenAnswer(n: number, days = 31) {
	const pair = renewedPair(n);
	return {
		access_token: pair.accessToken,
		refresh_token: pair.refreshToken,
		expires_in: days * 86_400,
		scope: "identity campaigns campaigns.members w:campaigns.webhook",
		token_type: "Bearer",
	};
}

/** An OAuth error answer, such as `invalid_grant`. */
export function tokenError(code: string) {
	return { error: code };
}

/** A 429 answer that asks to wait `seconds`. */
export function rateLimited(seconds: number) {
	return {
		errors: [
			{
				code: 1,
				code_name: "RequestThrottled",
				detail: "You have made too many attempts. Please try again later.",
				retry_after_seconds: seconds,
				status: "429",
				title: "Request was throttled.",
			},
		],
	};
}

/** `GET /webhooks`: the client's webhooks. */
export function webhooksList(
	hooks: Array<{ id: string; uri: string; paused: boolean | string; failures?: number }>,
) {
	return {
		data: hooks.map((hook) => ({
			type: "webhook",
			id: hook.id,
			attributes: {
				uri: hook.uri,
				paused: hook.paused,
				triggers: ["members:pledge:create", "members:update"],
				num_consecutive_times_failed: hook.failures ?? 0,
				last_attempted_at: new Date().toISOString(),
			},
		})),
	};
}
