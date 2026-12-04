/**
 * Linked emails: the addresses readers proved they own (and requests still
 * waiting for confirmation), with a search by address or user ID, and
 * removal.
 */
import { isRecord, stores } from "../context.js";
import { normalizeEmail } from "../ledger.js";
import { type LinkedEmail, linkedEmailKey } from "../links.js";
import {
	actionOf,
	actions,
	type BlockResponse,
	button,
	confirm,
	context,
	decodeCursor,
	encodeCursor,
	form,
	freshId,
	header,
	type Interaction,
	select,
	table,
	text,
	textInput,
	toast,
	when,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

type Filters = { status: string; search: string };
const STATUSES = ["confirmed", "pending"];
const PAGE_SIZE = 50;

function filtersFrom(value: unknown): Filters {
	const raw = isRecord(value) ? value : {};
	const status = text(raw.status, 20);
	return {
		status: STATUSES.includes(status) ? status : "all",
		search: text(raw.search, 254),
	};
}

async function find(
	env: PageEnv,
	filters: Filters,
	cursor: string | null,
): Promise<{ items: Array<{ id: string; data: LinkedEmail }>; next: string | null }> {
	const { linkedEmails } = stores(env.ctx);
	if (filters.search.includes("@")) {
		const email = normalizeEmail(filters.search);
		if (!email) return { items: [], next: null };
		const key = await linkedEmailKey(email);
		const doc = await linkedEmails.get(key);
		return { items: doc ? [{ id: key, data: doc }] : [], next: null };
	}
	const where: Record<string, string> = {};
	if (filters.search !== "") where.userId = filters.search;
	if (filters.status !== "all") where.status = filters.status;
	const page = await linkedEmails.query({
		...(Object.keys(where).length > 0 ? { where } : {}),
		limit: PAGE_SIZE,
		...(cursor ? { cursor } : {}),
	});
	return { items: page.items, next: page.hasMore ? (page.cursor ?? null) : null };
}

async function render(env: PageEnv, filters: Filters, cursor: string | null) {
	const { items, next } = await find(env, filters, cursor);
	const rows = items
		.filter((item) => filters.status === "all" || item.data.status === filters.status)
		.map(({ id, data }) => ({
			email: data.email,
			status: data.status,
			user: data.status === "confirmed" ? (data.userId ?? "") : `${data.requestedBy ?? ""} (asked)`,
			requestedAt: data.requestedAt,
			confirmedAt: when(data.confirmedAt),
			expiresAt: data.status === "pending" ? when(data.expiresAt) : "",
			remove: button("emails:remove", data.status === "pending" ? "Cancel request" : "Remove", {
				style: "danger",
				value: { key: id, filters },
				confirm: confirm(
					`Remove ${data.email}?`,
					data.status === "confirmed"
						? "Memberships paid with this address stop counting for that account until the reader links it again."
						: "The confirmation link stops working.",
					"Remove",
				),
			}),
		}));
	return [
		header("Linked emails"),
		nav(PAGES.emails),
		context(
			"Readers link other addresses they pay with (on Patreon, or in a checkout made without signing in) by opening a link sent to them. Confirmed addresses count in access checks like the account email.",
		),
		form(
			freshId("emails-filter"),
			[
				textInput("search", "Email or user ID", { value: filters.search }),
				select(
					"status",
					"Status",
					[
						{ label: "Any status", value: "all" },
						{ label: "Confirmed", value: "confirmed" },
						{ label: "Waiting for confirmation", value: "pending" },
					],
					filters.status,
				),
			],
			["Search", "emails:filter"],
		),
		table({
			columns: [
				{ key: "email", label: "Email" },
				{ key: "status", label: "Status", format: "badge" },
				{ key: "user", label: "User", format: "code" },
				{ key: "requestedAt", label: "Asked", format: "relative_time" },
				{ key: "confirmedAt", label: "Confirmed" },
				{ key: "expiresAt", label: "Link expires" },
				{ key: "remove", label: "", format: "element" },
			],
			rows,
			pageAction: "emails:page",
			nextCursor: next ? encodeCursor(filters, next) : null,
			emptyText: "No linked emails match.",
		}),
		...(cursor ? [actions([button("emails:first", "First page", { value: filters })])] : []),
	];
}

export async function emailsPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	if (interaction.type === "form_submit") {
		return { blocks: await render(env, filtersFrom(interaction.values), null) };
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	if (action === "emails:remove") {
		const raw = isRecord(value) ? value : {};
		const key = text(raw.key, 100);
		const filters = filtersFrom(raw.filters);
		const removed = /^[0-9a-f]{64}$/.test(key)
			? await stores(env.ctx).linkedEmails.deleteMany([key])
			: 0;
		return toast(
			await render(env, filters, null),
			removed > 0 ? "Removed." : "That address was already removed.",
			removed > 0 ? "success" : "error",
		);
	}
	if (action === "emails:page") {
		const decoded = decodeCursor(value, ["status", "search"]);
		if (decoded) return { blocks: await render(env, filtersFrom(decoded.filters), decoded.cursor) };
	}
	if (action === "emails:first") return { blocks: await render(env, filtersFrom(value), null) };
	return { blocks: await render(env, filtersFrom({}), null) };
}
