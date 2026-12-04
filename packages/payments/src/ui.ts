/**
 * Block Kit for the admin pages: small builders that return plain JSON, the
 * interaction parser, and formatting. The types below are the subset of
 * `@emdash-cms/blocks` (EmDash 1.7.0) the pages use, written out here so the
 * plugin needs no dependency for them; the host validates every response
 * against the real schema (the runtime tests go through it).
 *
 * Block Kit pages are stateless: every interaction re-renders the whole page
 * from what the interaction carries (form values, a button's value, a
 * table's cursor), and the admin replaces the page with the answer. Forms
 * keep their own state per `block_id`, so a form that should start afresh
 * gets a new `block_id` (`freshId`).
 */
import { currencyDigits } from "./providers/kofi.js";

// ---------------------------------------------------------------------------
// Types (a subset of @emdash-cms/blocks)

export type LinkTarget =
	| { kind: "content"; collection: string; id: string; locale?: string }
	| { kind: "plugin-page"; path: string }
	| { kind: "plugin-settings" }
	| { kind: "external"; url: string };

export interface ConfirmDialog {
	title: string;
	text: string;
	confirm: string;
	deny: string;
	style?: "danger";
}

export interface ButtonElement {
	type: "button";
	action_id: string;
	label: string;
	style?: "primary" | "danger" | "secondary";
	value?: unknown;
	confirm?: ConfirmDialog;
}

export interface LinkElement {
	type: "link";
	label: string;
	target: LinkTarget;
	appearance?: "inline" | "primary" | "secondary";
}

export type ActionElement = ButtonElement | LinkElement;

export type Option = { label: string; value: string };

/** Form fields: no links, menus or repeaters (EmDash 1.7.0 refuses repeaters in forms). */
export type FormField =
	| ButtonElement
	| {
			type: "text_input";
			action_id: string;
			label: string;
			placeholder?: string;
			initial_value?: string;
			multiline?: boolean;
	  }
	| {
			type: "number_input";
			action_id: string;
			label: string;
			initial_value?: number;
			min?: number;
			max?: number;
	  }
	| {
			type: "select";
			action_id: string;
			label: string;
			options: Option[];
			initial_value?: string;
	  }
	| {
			type: "checkbox";
			action_id: string;
			label: string;
			options: Option[];
			initial_value?: string[];
	  }
	| {
			type: "date_input";
			action_id: string;
			label: string;
			initial_value?: string;
			placeholder?: string;
	  };

export interface TableColumn {
	key: string;
	label: string;
	format?: "text" | "badge" | "relative_time" | "number" | "code" | "element";
	sortable?: boolean;
}

export interface StatItem {
	label: string;
	value: string | number;
	description?: string;
	trend?: "up" | "down" | "neutral";
}

export type Block = { block_id?: string } & (
	| { type: "header"; text: string }
	| { type: "section"; text: string; accessory?: ActionElement }
	| { type: "context"; text: string }
	| { type: "divider" }
	| { type: "code"; code: string }
	| { type: "fields"; fields: Array<{ label: string; value: string }> }
	| { type: "stats"; items: StatItem[] }
	| { type: "actions"; elements: ActionElement[] }
	| {
			type: "banner";
			title?: string;
			description?: string;
			variant?: "default" | "alert" | "error";
	  }
	| {
			type: "empty";
			title: string;
			description?: string;
			size?: "sm" | "base" | "lg";
			actions?: ActionElement[];
	  }
	| { type: "accordion"; label: string; blocks: Block[]; default_open?: boolean }
	| { type: "tab"; panels: Array<{ label: string; blocks: Block[] }>; default_tab?: number }
	| {
			type: "table";
			columns: TableColumn[];
			rows: Array<Record<string, unknown>>;
			page_action_id: string;
			next_cursor?: string;
			empty_text?: string;
	  }
	| { type: "form"; fields: FormField[]; submit: { label: string; action_id: string } }
);

export interface BlockResponse {
	blocks: Block[];
	toast?: { message: string; type: "success" | "error" | "info" };
}

// ---------------------------------------------------------------------------
// Interactions

export type Interaction =
	| { type: "page_load"; page: string }
	| {
			type: "block_action";
			page: string;
			action: string;
			blockId: string | null;
			value: unknown;
	  }
	| {
			type: "form_submit";
			page: string;
			action: string;
			blockId: string | null;
			values: Record<string, unknown>;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a Block Kit interaction from the admin route's input; null when it isn't one. */
export function parseInteraction(input: unknown): Interaction | null {
	if (!isRecord(input) || typeof input.page !== "string" || input.page.length > 200) return null;
	const page = input.page;
	const blockId = typeof input.block_id === "string" ? input.block_id.slice(0, 200) : null;
	switch (input.type) {
		case "page_load":
			return { type: "page_load", page };
		case "block_action":
			if (typeof input.action_id !== "string") return null;
			return { type: "block_action", page, action: input.action_id, blockId, value: input.value };
		case "form_submit":
			if (typeof input.action_id !== "string") return null;
			return {
				type: "form_submit",
				page,
				action: input.action_id,
				blockId,
				values: isRecord(input.values) ? input.values : {},
			};
		default:
			return null;
	}
}

/** The action an interaction asks for, or null for a page load. */
export function actionOf(interaction: Interaction): string | null {
	return interaction.type === "page_load" ? null : interaction.action;
}

/** A string from form values or a button value. */
export function text(value: unknown, max = 500): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** A `block_id` that makes the admin mount the form afresh (forms keep their state per ID). */
export function freshId(prefix: string): string {
	const random = crypto.getRandomValues(new Uint8Array(4));
	return `${prefix}:${Date.now().toString(36)}${[...random].map((b) => b.toString(16)).join("")}`;
}

/** The part of a `freshId` before the random suffix. */
export function idPrefix(blockId: string | null): string {
	if (!blockId) return "";
	const at = blockId.lastIndexOf(":");
	return at === -1 ? blockId : blockId.slice(0, at);
}

/**
 * Table cursors carry the filters along with the storage cursor, because
 * "Load more" sends only the cursor back.
 */
export function encodeCursor(filters: Record<string, string>, cursor: string): string {
	return JSON.stringify({ f: filters, c: cursor });
}

export function decodeCursor(
	value: unknown,
	keys: readonly string[],
): { filters: Record<string, string>; cursor: string } | null {
	const raw = isRecord(value) ? value.cursor : value;
	if (typeof raw !== "string" || raw.length > 2000) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!isRecord(parsed) || typeof parsed.c !== "string" || !isRecord(parsed.f)) return null;
		const filters: Record<string, string> = {};
		for (const key of keys) {
			const item = parsed.f[key];
			if (typeof item === "string") filters[key] = item.slice(0, 200);
		}
		return { filters, cursor: parsed.c };
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Blocks

export const header = (text: string): Block => ({ type: "header", text });
export const section = (text: string, accessory?: ActionElement): Block =>
	accessory ? { type: "section", text, accessory } : { type: "section", text };
export const context = (text: string): Block => ({ type: "context", text });
export const divider = (): Block => ({ type: "divider" });
export const code = (code: string): Block => ({ type: "code", code });
export const fields = (items: Array<[string, string]>): Block => ({
	type: "fields",
	fields: items.map(([label, value]) => ({ label, value: value === "" ? "—" : value })),
});
export const stats = (items: StatItem[]): Block => ({ type: "stats", items });
export const actions = (elements: ActionElement[]): Block => ({ type: "actions", elements });
export const banner = (
	variant: "default" | "alert" | "error",
	title: string,
	description?: string,
): Block => ({ type: "banner", variant, title, ...(description ? { description } : {}) });
export const empty = (title: string, description?: string, items?: ActionElement[]): Block => ({
	type: "empty",
	title,
	size: "sm",
	...(description ? { description } : {}),
	...(items && items.length > 0 ? { actions: items } : {}),
});
export const accordion = (label: string, blocks: Block[], open = false): Block => ({
	type: "accordion",
	label,
	blocks,
	...(open ? { default_open: true } : {}),
});
export const tabs = (panels: Array<{ label: string; blocks: Block[] }>, defaultTab = 0): Block => ({
	type: "tab",
	panels,
	...(defaultTab > 0 ? { default_tab: defaultTab } : {}),
});

export function table(options: {
	columns: TableColumn[];
	rows: Array<Record<string, unknown>>;
	pageAction: string;
	nextCursor?: string | null;
	emptyText: string;
	blockId?: string;
}): Block {
	return {
		type: "table",
		columns: options.columns,
		rows: options.rows,
		page_action_id: options.pageAction,
		empty_text: options.emptyText,
		...(options.nextCursor ? { next_cursor: options.nextCursor } : {}),
		...(options.blockId ? { block_id: options.blockId } : {}),
	};
}

export function form(blockId: string, fieldList: FormField[], submit: [string, string]): Block {
	return {
		type: "form",
		block_id: blockId,
		fields: fieldList,
		submit: { label: submit[0], action_id: submit[1] },
	};
}

// ---------------------------------------------------------------------------
// Elements

export function button(
	action: string,
	label: string,
	options: { style?: ButtonElement["style"]; value?: unknown; confirm?: ConfirmDialog } = {},
): ButtonElement {
	return {
		type: "button",
		action_id: action,
		label,
		...(options.style ? { style: options.style } : {}),
		...(options.value !== undefined ? { value: options.value } : {}),
		...(options.confirm ? { confirm: options.confirm } : {}),
	};
}

export function confirm(title: string, textValue: string, yes: string): ConfirmDialog {
	return { title, text: textValue, confirm: yes, deny: "Cancel", style: "danger" };
}

export function link(
	label: string,
	target: LinkTarget,
	appearance: LinkElement["appearance"] = "inline",
): LinkElement {
	return { type: "link", label, target, appearance };
}

export const pageLink = (label: string, path: string, appearance?: LinkElement["appearance"]) =>
	link(label, { kind: "plugin-page", path }, appearance);

export function textInput(
	action: string,
	label: string,
	options: { value?: string; placeholder?: string; multiline?: boolean } = {},
): FormField {
	return {
		type: "text_input",
		action_id: action,
		label,
		...(options.value ? { initial_value: options.value } : {}),
		...(options.placeholder ? { placeholder: options.placeholder } : {}),
		...(options.multiline ? { multiline: true } : {}),
	};
}

export function numberInput(
	action: string,
	label: string,
	options: { value?: number; min?: number; max?: number } = {},
): FormField {
	return {
		type: "number_input",
		action_id: action,
		label,
		...(options.value !== undefined ? { initial_value: options.value } : {}),
		...(options.min !== undefined ? { min: options.min } : {}),
		...(options.max !== undefined ? { max: options.max } : {}),
	};
}

/** A select; the initial value falls back to the first option when it isn't one. */
export function select(
	action: string,
	label: string,
	options: Option[],
	value?: string,
): FormField {
	const initial = options.some((option) => option.value === value) ? value : options[0]?.value;
	return {
		type: "select",
		action_id: action,
		label,
		options,
		...(initial !== undefined ? { initial_value: initial } : {}),
	};
}

export function checkboxes(
	action: string,
	label: string,
	options: Option[],
	values: string[],
): FormField {
	const known = values.filter((value) => options.some((option) => option.value === value));
	return {
		type: "checkbox",
		action_id: action,
		label,
		options,
		...(known.length > 0 ? { initial_value: known } : {}),
	};
}

export function dateInput(action: string, label: string, value?: string): FormField {
	return {
		type: "date_input",
		action_id: action,
		label,
		...(value ? { initial_value: value } : {}),
		placeholder: "YYYY-MM-DD",
	};
}

// ---------------------------------------------------------------------------
// Responses

export function toast(
	blocks: Block[],
	message: string,
	type: "success" | "error" | "info" = "success",
): BlockResponse {
	return { blocks, toast: { message, type } };
}

// ---------------------------------------------------------------------------
// Formatting

/** An amount in the currency's smallest unit, such as `12.50 USD`. */
export function money(amount: number, currency: string): string {
	const digits = currencyDigits(currency);
	const value = amount / 10 ** digits;
	const formatted = value.toLocaleString("en-US", {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	});
	return `${formatted} ${currency.toUpperCase()}`;
}

/** Amounts by currency, such as `12.50 USD, 3.00 EUR`, or `—`. */
export function moneyList(amounts: Record<string, number>): string {
	const entries = Object.entries(amounts).filter(([, amount]) => amount !== 0);
	if (entries.length === 0) return "—";
	return entries
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([currency, amount]) => money(Math.round(amount), currency))
		.join(", ");
}

/** An ISO time as `2026-12-05 14:03 UTC`; empty for null. */
export function when(iso: string | null | undefined): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	if (date.getUTCFullYear() >= 9999) return "no end";
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The day of an ISO time (`2026-12-05`), for date inputs. */
export function day(iso: string | null | undefined): string {
	if (!iso) return "";
	return iso.slice(0, 10);
}

export function plural(count: number, one: string, many: string): string {
	return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

export function clip(value: string, max = 120): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
