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
