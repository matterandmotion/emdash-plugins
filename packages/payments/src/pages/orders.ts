/**
 * Orders: one-off payments (tips, purchases, Ko-fi donations and shop
 * orders), newest first, with filters by kind and status, and totals.
 */
import { productsOf } from "../access.js";
import { allProducts, isRecord, stores } from "../context.js";
import type { Order } from "../ledger.js";
import {
	actionOf,
	actions,
	type BlockResponse,
	button,
	context,
	decodeCursor,
	encodeCursor,
	form,
	freshId,
	header,
	type Interaction,
	money,
	moneyList,
	plural,
	select,
	stats,
	table,
	text,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

const KINDS = ["tip", "product", "donation", "shop", "commission"];
const STATUSES = ["paid", "partially_refunded", "refunded", "disputed"];
type Filters = { kind: string; status: string };
const PAGE_SIZE = 50;
/** Orders the totals add up at most: ten queries of 100. */
const TOTAL_QUERIES = 10;

function filtersFrom(value: unknown): Filters {
	const raw = isRecord(value) ? value : {};
	const kind = text(raw.kind, 20);
	const status = text(raw.status, 30);
	return {
		kind: KINDS.includes(kind) ? kind : "all",
		status: STATUSES.includes(status) ? status : "all",
	};
}

function whereOf(filters: Filters): Record<string, string> {
	const where: Record<string, string> = {};
	if (filters.kind !== "all") where.kind = filters.kind;
	if (filters.status !== "all") where.status = filters.status;
	return where;
}

export interface OrderTotals {
	count: number;
	paid: Record<string, number>;
	refunded: Record<string, number>;
	/** True when there were more orders than the totals read. */
	partial: boolean;
}

export function addOrder(totals: OrderTotals, order: Order): void {
	totals.count++;
	totals.paid[order.currency] = (totals.paid[order.currency] ?? 0) + order.amount;
	if (order.amountRefunded > 0) {
		totals.refunded[order.currency] = (totals.refunded[order.currency] ?? 0) + order.amountRefunded;
	}
}

async function totalsOf(env: PageEnv, filters: Filters): Promise<OrderTotals> {
	const { orders } = stores(env.ctx);
	const totals: OrderTotals = { count: 0, paid: {}, refunded: {}, partial: false };
	const where = whereOf(filters);
	let cursor: string | undefined;
	for (let query = 0; query < TOTAL_QUERIES; query++) {
		const page = await orders.query({
			...(Object.keys(where).length > 0 ? { where } : {}),
			orderBy: { paidAt: "desc" },
			limit: 100,
			...(cursor ? { cursor } : {}),
		});
		for (const item of page.items) addOrder(totals, item.data);
		if (!page.hasMore || !page.cursor) return totals;
		cursor = page.cursor;
	}
	totals.partial = true;
	return totals;
}

async function render(env: PageEnv, filters: Filters, cursor: string | null) {
	const { orders } = stores(env.ctx);
	const where = whereOf(filters);
	const [page, totals, products] = await Promise.all([
		orders.query({
			...(Object.keys(where).length > 0 ? { where } : {}),
			orderBy: { paidAt: "desc" },
			limit: PAGE_SIZE,
			...(cursor ? { cursor } : {}),
		}),
		totalsOf(env, filters),
		allProducts(env.ctx),
	]);
	const rows = page.items.map(({ data }) => ({
		paidAt: data.paidAt,
		kind: data.kind,
		provider: data.provider,
		amount: money(data.amount, data.currency),
		status: data.status,
		refunded: data.amountRefunded > 0 ? money(data.amountRefunded, data.currency) : "",
		who: data.anonymised ? "(deleted account)" : (data.email ?? data.name ?? ""),
		what:
			data.kind === "product" || data.kind === "shop"
				? productsOf(data, products)
						.map((product) => product.name)
						.join(", ") || data.refs.join(", ")
				: // A tip's message (Stripe), or a Ko-fi supporter's.
					(data.message ?? ""),
	}));
	const net: Record<string, number> = {};
	for (const [currency, amount] of Object.entries(totals.paid)) {
		net[currency] = amount - (totals.refunded[currency] ?? 0);
	}
	const next = page.hasMore && page.cursor ? encodeCursor(filters, page.cursor) : null;
	return [
		header("Orders"),
		nav(PAGES.orders),
		form(
			freshId("orders-filter"),
			[
				select(
					"kind",
					"Kind",
					[
						{ label: "Any kind", value: "all" },
						{ label: "Tips", value: "tip" },
						{ label: "Purchases (Stripe)", value: "product" },
						{ label: "Donations (Ko-fi)", value: "donation" },
						{ label: "Shop orders (Ko-fi)", value: "shop" },
						{ label: "Commissions (Ko-fi)", value: "commission" },
					],
					filters.kind,
				),
				select(
					"status",
					"Status",
					[
						{ label: "Any status", value: "all" },
						{ label: "Paid", value: "paid" },
						{ label: "Partly refunded", value: "partially_refunded" },
						{ label: "Refunded", value: "refunded" },
						{ label: "Disputed", value: "disputed" },
					],
					filters.status,
				),
			],
			["Filter", "orders:filter"],
		),
		stats([
			{ label: "Orders", value: totals.partial ? `${totals.count}+` : totals.count },
			{ label: "Paid", value: moneyList(totals.paid) },
			{ label: "Refunded", value: moneyList(totals.refunded) },
			{ label: "Net", value: moneyList(net) },
		]),
		context(
			`${totals.partial ? `Totals of the latest ${plural(totals.count, "order", "orders")} that match; older ones aren't added up here.` : "Totals of every order that matches."} Amounts are what was paid, before the provider's fees; subscription renewals aren't orders.`,
		),
		table({
			columns: [
				{ key: "paidAt", label: "Paid", format: "relative_time" },
				{ key: "kind", label: "Kind", format: "badge" },
				{ key: "provider", label: "Provider" },
				{ key: "amount", label: "Amount" },
				{ key: "status", label: "Status", format: "badge" },
				{ key: "refunded", label: "Refunded" },
				{ key: "who", label: "Paid by" },
				{ key: "what", label: "Bought, or message" },
			],
			rows,
			pageAction: "orders:page",
			nextCursor: next,
			emptyText: "No orders match.",
		}),
		...(cursor ? [actions([button("orders:first", "First page", { value: filters })])] : []),
	];
}

export async function ordersPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	if (interaction.type === "form_submit") {
		return { blocks: await render(env, filtersFrom(interaction.values), null) };
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	if (action === "orders:page") {
		const decoded = decodeCursor(value, ["kind", "status"]);
		if (decoded) return { blocks: await render(env, filtersFrom(decoded.filters), decoded.cursor) };
	}
	if (action === "orders:first") return { blocks: await render(env, filtersFrom(value), null) };
	return { blocks: await render(env, filtersFrom({}), null) };
}
