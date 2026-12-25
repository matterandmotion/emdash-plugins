/**
 * Supporters: memberships and purchases (grants) with filters, a detail view
 * of one reader (their customers, grants, orders and linked emails), granting
 * access by hand, and revoking and clearing revocations.
 */

import type { StoreWhereValue } from "@matterandmotion/emdash-plugin-toolkit";
import { isActive, productsOf, tiersOf } from "../access.js";
import { clearRevocation, revokeGrantRoute } from "../admin.js";
import { allProducts, allTiers, isRecord, readerLedger, stores } from "../context.js";
import type { Customer, Grant, Order } from "../ledger.js";
import { type ManualError, parseManualGrant, writeManualGrant } from "../manual.js";
import type { Product } from "../products.js";
import type { Tier } from "../tiers.js";
import {
	accordion,
	actionOf,
	actions,
	type Block,
	type BlockResponse,
	banner,
	button,
	confirm,
	context,
	dateInput,
	decodeCursor,
	encodeCursor,
	fields,
	form,
	freshId,
	header,
	type Interaction,
	idPrefix,
	money,
	type Option,
	select,
	table,
	text,
	textInput,
	toast,
	when,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

const FILTER_KEYS = ["provider", "status", "tier"] as const;
type Filters = { provider: string; status: string; tier: string };
const DEFAULT_FILTERS: Filters = { provider: "all", status: "current", tier: "all" };
/** Grants read per query, queries per page at most, and the rows a page aims for. */
const QUERY_SIZE = 50;
const QUERIES_PER_PAGE = 3;
const ROWS_PER_PAGE = 25;
const PROVIDERS = ["stripe", "patreon", "kofi", "manual"];
const STATUSES = ["current", "ended", "revoked", "all"];
const GRANT_FORM = "grant-form";

function filtersFrom(value: unknown): Filters {
	const raw = isRecord(value) ? value : {};
	const provider = text(raw.provider, 20);
	const status = text(raw.status, 20);
	const tier = text(raw.tier, 100);
	return {
		provider: PROVIDERS.includes(provider) ? provider : "all",
		status: STATUSES.includes(status) ? status : DEFAULT_FILTERS.status,
		tier: tier === "" ? "all" : tier,
	};
}

/** The grant's state as the admin sees it. */
export function grantState(grant: Grant, now: Date): string {
	if (grant.revokedReason) return `revoked (${grant.revokedReason})`;
	if (isActive(grant, now)) return grant.cancelAtPeriodEnd ? "active (won't renew)" : "active";
	return "ended";
}

function gives(grant: Grant, tiers: readonly Tier[], products: readonly Product[]): string {
	const names = [
		...tiersOf(grant, tiers).map((tier) => tier.name),
		...productsOf(grant, products).map((product) => product.name),
	];
	return names.length > 0 ? names.join(", ") : `nothing (${grant.refs.join(", ") || "no refs"})`;
}

function who(customer: Customer | undefined): string {
	if (!customer) return "(customer not found)";
	return customer.email ?? (customer.userId ? `user ${customer.userId}` : "(no email)");
}

// ---------------------------------------------------------------------------
// Granting by hand

const MANUAL_ERRORS: Record<ManualError, string> = {
	"no-reader": "Enter a user ID or an email address.",
	"invalid-user": "That isn't a user ID (letters, digits, - and _).",
	"invalid-email": "That isn't an email address.",
	"no-item": "Choose a tier or a product.",
	"unknown-tier": "That tier doesn't exist any more.",
	"unknown-product": "That product doesn't exist any more.",
	"invalid-end-date": "The end date must be a date (YYYY-MM-DD), today or later.",
};

interface GrantFormValues {
	who: string;
	item: string;
	endsOn: string;
	note: string;
}

function itemOptions(tiers: readonly Tier[], products: readonly Product[]): Option[] {
	return [
		...tiers.map((tier) => ({ label: `Tier: ${tier.name}`, value: `tier:${tier.slug}` })),
		...products.map((product) => ({
			label: `Product: ${product.name}`,
			value: `product:${product.slug}`,
		})),
	];
}

function grantForm(
	tiers: readonly Tier[],
	products: readonly Product[],
	values: GrantFormValues,
	from: string,
): Block[] {
	const options = itemOptions(tiers, products);
	if (options.length === 0) {
		return [context("Add a tier or a product first, then grant it here.")];
	}
	return [
		context(
			"A user ID gives that account access. An email gives access to whoever proves the address: a reader's account email, or an address they linked. Granting the same tier or product to the same reader again replaces the earlier grant.",
		),
		form(
			freshId(`${GRANT_FORM}:${from}`),
			[
				textInput("who", "User ID or email", { value: values.who }),
				select("item", "Tier or product", options, values.item),
				dateInput(
					"endsOn",
					"Ends after (optional; access lasts to the end of that day, UTC)",
					values.endsOn,
				),
				textInput("note", "Note (optional; shown to admins and in the reader's data export)", {
					value: values.note,
				}),
			],
			["Grant access", "supporters:grant"],
		),
	];
}

// ---------------------------------------------------------------------------
// The list

function filterForm(filters: Filters, tiers: readonly Tier[]): Block {
	return form(
		freshId("supporters-filter"),
		[
			select(
				"provider",
				"Provider",
				[
					{ label: "Any provider", value: "all" },
					{ label: "Stripe", value: "stripe" },
					{ label: "Patreon", value: "patreon" },
					{ label: "Ko-fi", value: "kofi" },
					{ label: "Manual", value: "manual" },
				],
				filters.provider,
			),
			select(
				"status",
				"Status",
				[
					{ label: "Current (gives access now)", value: "current" },
					{ label: "Ended", value: "ended" },
					{ label: "Revoked", value: "revoked" },
					{ label: "Any status", value: "all" },
				],
				filters.status,
			),
			select(
				"tier",
				"Tier",
				[
					{ label: "Any tier or product", value: "all" },
					...tiers.map((tier) => ({ label: tier.name, value: tier.slug })),
				],
				filters.tier,
			),
		],
		["Filter", "supporters:filter"],
	);
}

async function listView(
	env: PageEnv,
	filters: Filters,
	cursor: string | null,
	extra: Block[] = [],
	grantValues?: GrantFormValues,
): Promise<Block[]> {
	const { grants, customers } = stores(env.ctx);
	const [tiers, products] = await Promise.all([allTiers(env.ctx), allProducts(env.ctx)]);
	const tier = tiers.find((item) => item.slug === filters.tier) ?? null;
	const where: Record<string, StoreWhereValue> = {};
	if (filters.provider !== "all") where.provider = filters.provider;
	// Current: active and not past its end (purchases have no end, so the end
	// is checked here rather than in the query, which a null never passes).
	if (filters.status === "current") {
		where.status = "active";
	} else if (filters.status === "ended") {
		where.status = "ended";
	} else if (filters.status === "revoked") {
		where.revokedAt = { gt: "" };
	}
	const found: Array<{ id: string; data: Grant }> = [];
	let next: string | null = cursor;
	let more = true;
	for (let query = 0; query < QUERIES_PER_PAGE && more && found.length < ROWS_PER_PAGE; query++) {
		const page = await grants.query({
			...(Object.keys(where).length > 0 ? { where } : {}),
			orderBy: { createdAt: "desc" },
			limit: QUERY_SIZE,
			...(next ? { cursor: next } : {}),
		});
		for (const item of page.items) {
			if (filters.status === "current" && !isActive(item.data, env.now)) continue;
			if (tier && tiersOf(item.data, [tier]).length === 0) continue;
			found.push(item);
		}
		more = page.hasMore && Boolean(page.cursor);
		next = more ? (page.cursor ?? null) : null;
	}
	const ids = [...new Set(found.map((item) => item.data.customer))];
	const people = ids.length > 0 ? await customers.getMany(ids) : new Map<string, Customer>();
	const rows = found.map(({ id, data }) => {
		const customer = people.get(data.customer);
		return {
			who: who(customer),
			user: customer?.userId ?? "",
			provider: data.provider,
			gives: gives(data, tiers, products),
			state: grantState(data, env.now),
			until: data.validUntil ? when(data.validUntil) : "no end",
			since: data.createdAt,
			open: button("supporters:open", "Open", {
				value: { customer: data.customer, back: filters },
			}),
			key: id,
		};
	});
	return [
		header("Supporters"),
		nav(PAGES.supporters),
		...extra,
		filterForm(filters, tiers),
		table({
			columns: [
				{ key: "who", label: "Supporter" },
				{ key: "provider", label: "Provider", format: "badge" },
				{ key: "gives", label: "Gives" },
				{ key: "state", label: "Status" },
				{ key: "until", label: "Until" },
				{ key: "since", label: "Since", format: "relative_time" },
				{ key: "open", label: "", format: "element" },
			],
			rows,
			pageAction: "supporters:page",
			nextCursor: next ? encodeCursor(filters, next) : null,
			emptyText: "No memberships or purchases match.",
		}),
		...(cursor
			? [actions([button("supporters:filter-again", "First page", { value: filters })])]
			: []),
		accordion(
			"Grant access manually",
			grantForm(
				tiers,
				products,
				grantValues ?? { who: "", item: "", endsOn: "", note: "" },
				"list",
			),
			grantValues !== undefined,
		),
	];
}

// ---------------------------------------------------------------------------
// One reader

async function detailView(
	env: PageEnv,
	customerKey: string,
	back: Filters,
	extra: Block[] = [],
	grantValues?: GrantFormValues,
): Promise<Block[] | null> {
	const { customers, grants, orders } = stores(env.ctx);
	const customer = await customers.get(customerKey);
	if (!customer) return null;
	const [ledger, tiers, products] = await Promise.all([
		readerLedger(env.ctx, { userId: customer.userId, email: customer.email }, { grants: "all" }),
		allTiers(env.ctx),
		allProducts(env.ctx),
	]);
	const people = new Map(ledger.customers.map((item) => [item.id, item.data]));
	let held = ledger.grants;
	if (!people.has(customerKey)) {
		// Neither linked to a user nor with an address: its own grants only.
		people.set(customerKey, customer);
		const own = await grants.query({ where: { customer: customerKey }, limit: 100 });
		held = [...held, ...own.items.map((item) => item.data)];
	}
	const ids = [...people.keys()];
	const paid = await orders.query({
		where: { customer: ids.length === 1 ? (ids[0] as string) : { in: ids } },
		limit: 20,
	});
	const emails = [
		...new Set([...people.values()].map((item) => item.email).filter((e): e is string => !!e)),
	];
	const title = customer.email ?? (customer.userId ? `User ${customer.userId}` : customerKey);
	const value = (grantKey: string) => ({ grant: grantKey, customer: customerKey, back });
	const grantRows = held
		.map((grant) => {
			const key = `${grant.provider}:${grant.sourceId}`;
			return {
				key,
				provider: grant.provider,
				gives: gives(grant, tiers, products),
				state: grantState(grant, env.now),
				providerStatus: grant.providerStatus,
				until: grant.validUntil ? when(grant.validUntil) : "no end",
				note: grant.note ?? grant.revokedReason ?? "",
				since: grant.createdAt,
				action: grant.revokedReason
					? button("supporters:clear", "Clear revocation", {
							value: value(key),
							confirm: {
								title: "Clear the revocation?",
								text: "The grant's own dates apply again, so it gives access if it's still current.",
								confirm: "Clear",
								deny: "Cancel",
							},
						})
					: button("supporters:revoke", "Revoke", {
							style: "danger",
							value: value(key),
							confirm: confirm(
								"Revoke this access?",
								"Access ends at once and stays revoked, whatever the provider sends later, until an admin clears it.",
								"Revoke",
							),
						}),
			};
		})
		.sort((a, b) => b.since.localeCompare(a.since));
	const orderRows = paid.items
		.map((item) => item.data as Order)
		.sort((a, b) => b.paidAt.localeCompare(a.paidAt))
		.map((order) => ({
			paidAt: order.paidAt,
			kind: order.kind,
			provider: order.provider,
			amount: money(order.amount, order.currency),
			status: order.status,
			refunded: order.amountRefunded > 0 ? money(order.amountRefunded, order.currency) : "",
		}));
	return [
		header(`Supporter: ${title}`),
		actions([button("supporters:back", "Back to the list", { value: back })]),
		...extra,
		fields([
			["Emails", emails.join(", ")],
			["User", customer.userId ?? "Not linked to an account"],
			[
				"Customers",
				[...people.entries()]
					.map(([id, item]) => `${id}${item.userId ? "" : " (by email)"}`)
					.join(", "),
			],
			["Linked emails", ledger.linkedEmails.map((item) => item.data.email).join(", ")],
		]),
		header("Access"),
		table({
			columns: [
				{ key: "gives", label: "Gives" },
				{ key: "provider", label: "Provider", format: "badge" },
				{ key: "state", label: "Status" },
				{ key: "providerStatus", label: "Provider status", format: "code" },
				{ key: "until", label: "Until" },
				{ key: "note", label: "Note" },
				{ key: "key", label: "Grant", format: "code" },
				{ key: "action", label: "", format: "element" },
			],
			rows: grantRows,
			pageAction: "supporters:grants-page",
			emptyText: "No memberships or purchases.",
		}),
		header("Orders"),
		table({
			columns: [
				{ key: "paidAt", label: "Paid", format: "relative_time" },
				{ key: "kind", label: "Kind", format: "badge" },
				{ key: "provider", label: "Provider" },
				{ key: "amount", label: "Amount" },
				{ key: "status", label: "Status" },
				{ key: "refunded", label: "Refunded" },
			],
			rows: orderRows,
			pageAction: "supporters:orders-page",
			emptyText: "No one-off payments.",
		}),
		accordion(
			"Grant access manually",
			grantForm(
				tiers,
				products,
				grantValues ?? {
					who: customer.userId ?? customer.email ?? "",
					item: "",
					endsOn: "",
					note: "",
				},
				`detail:${customerKey}`,
			),
			grantValues !== undefined,
		),
	];
}

// ---------------------------------------------------------------------------

async function grantAction(
	interaction: Extract<Interaction, { type: "form_submit" }>,
	env: PageEnv,
): Promise<BlockResponse> {
	const prefix = idPrefix(interaction.blockId);
	const from = prefix.startsWith(`${GRANT_FORM}:detail:`)
		? prefix.slice(`${GRANT_FORM}:detail:`.length)
		: null;
	const values: GrantFormValues = {
		who: text(interaction.values.who, 254),
		item: text(interaction.values.item, 200),
		endsOn: text(interaction.values.endsOn, 20),
		note: text(interaction.values.note, 500),
	};
	const [tiers, products] = await Promise.all([allTiers(env.ctx), allProducts(env.ctx)]);
	const [kind, ...rest] = values.item.split(":");
	const slug = rest.join(":");
	const parsed = parseManualGrant(
		{
			...(values.who.includes("@") ? { email: values.who } : { userId: values.who }),
			...(kind === "tier" ? { tier: slug } : kind === "product" ? { product: slug } : {}),
			endsOn: values.endsOn,
			note: values.note,
		},
		tiers,
		products,
		env.now,
	);
	if (!parsed.ok) {
		const message = MANUAL_ERRORS[parsed.error];
		const blocks =
			(from &&
				(await detailView(env, from, DEFAULT_FILTERS, [banner("error", message)], values))) ||
			(await listView(env, DEFAULT_FILTERS, null, [banner("error", message)], values));
		return toast(blocks, message, "error");
	}
	const written = await writeManualGrant(env.ctx, parsed.grant, env.user?.id ?? null, env.now);
	const item = parsed.grant.item;
	const name =
		item.kind === "tier"
			? (tiers.find((tier) => tier.slug === item.slug)?.name ?? item.slug)
			: (products.find((product) => product.slug === item.slug)?.name ?? item.slug);
	const customer = written.key.slice(0, written.key.lastIndexOf("."));
	const blocks = await detailView(env, from ?? customer, DEFAULT_FILTERS);
	return toast(
		blocks ?? (await listView(env, DEFAULT_FILTERS, null)),
		`${written.created ? "Granted" : "Updated"} ${name}${parsed.grant.validUntil ? ` through ${values.endsOn}` : ""}.`,
	);
}

async function revocation(
	action: "supporters:revoke" | "supporters:clear",
	value: unknown,
	env: PageEnv,
): Promise<BlockResponse> {
	const raw = isRecord(value) ? value : {};
	const back = filtersFrom(raw.back);
	const result =
		action === "supporters:revoke"
			? await revokeGrantRoute({ grant: raw.grant }, env.ctx)
			: await clearRevocation({ grant: raw.grant }, env.ctx);
	const message = result.ok
		? action === "supporters:revoke"
			? "Access revoked."
			: "Revocation cleared."
		: "That grant is gone.";
	const blocks =
		(await detailView(env, text(raw.customer, 300), back)) ?? (await listView(env, back, null));
	return toast(blocks, message, result.ok ? "success" : "error");
}

export async function supportersPage(
	interaction: Interaction,
	env: PageEnv,
): Promise<BlockResponse> {
	if (interaction.type === "form_submit") {
		if (interaction.action === "supporters:grant") return grantAction(interaction, env);
		return { blocks: await listView(env, filtersFrom(interaction.values), null) };
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	switch (action) {
		case "supporters:page": {
			const decoded = decodeCursor(value, FILTER_KEYS);
			return decoded
				? { blocks: await listView(env, filtersFrom(decoded.filters), decoded.cursor) }
				: { blocks: await listView(env, DEFAULT_FILTERS, null) };
		}
		case "supporters:back":
		case "supporters:filter-again":
			return { blocks: await listView(env, filtersFrom(value), null) };
		case "supporters:open": {
			const raw = isRecord(value) ? value : {};
			const blocks = await detailView(env, text(raw.customer, 300), filtersFrom(raw.back));
			return blocks
				? { blocks }
				: toast(await listView(env, DEFAULT_FILTERS, null), "That supporter is gone.", "error");
		}
		case "supporters:revoke":
		case "supporters:clear":
			return revocation(action, value, env);
		default:
			return { blocks: await listView(env, DEFAULT_FILTERS, null) };
	}
}
