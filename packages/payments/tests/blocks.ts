/**
 * Helpers to read Block Kit responses in tests: find blocks of a type
 * (inside tabs and accordions too), a form's fields, a table's rows, and all
 * the text a response shows.
 */

type Json = Record<string, unknown>;

export interface Response {
	blocks: unknown[];
	toast?: { message: string; type: string };
}

function children(block: Json): Json[] {
	if (block.type === "tab" && Array.isArray(block.panels)) {
		return (block.panels as Json[]).flatMap((panel) => (panel.blocks as Json[]) ?? []);
	}
	if ((block.type === "accordion" || block.type === "columns") && Array.isArray(block.blocks)) {
		return block.blocks as Json[];
	}
	return [];
}

/** Every block, depth first. */
export function allBlocks(response: Response): Json[] {
	const out: Json[] = [];
	const walk = (blocks: Json[]) => {
		for (const block of blocks) {
			out.push(block);
			walk(children(block));
		}
	};
	walk(response.blocks as Json[]);
	return out;
}

export function blocksOf(response: Response, type: string): Json[] {
	return allBlocks(response).filter((block) => block.type === type);
}

/** The form whose submit action is `action`. */
export function formOf(response: Response, action: string): Json & { block_id: string } {
	const found = blocksOf(response, "form").find(
		(block) => (block.submit as Json | undefined)?.action_id === action,
	);
	if (!found) throw new Error(`No form submitting ${action}`);
	return found as Json & { block_id: string };
}

export function fieldOf(form: Json, actionId: string): Json {
	const field = (form.fields as Json[]).find((item) => item.action_id === actionId);
	if (!field) throw new Error(`No field ${actionId}`);
	return field;
}

/** The rows of the table whose page action is `action`. */
export function rowsOf(response: Response, action: string): Json[] {
	const found = blocksOf(response, "table").find((block) => block.page_action_id === action);
	if (!found) throw new Error(`No table paging with ${action}`);
	return found.rows as Json[];
}

export function tableOf(response: Response, action: string): Json {
	const found = blocksOf(response, "table").find((block) => block.page_action_id === action);
	if (!found) throw new Error(`No table paging with ${action}`);
	return found;
}

/** All the strings in a response, joined, for `toContain` checks. */
export function textOf(response: unknown): string {
	const parts: string[] = [];
	const walk = (value: unknown) => {
		if (typeof value === "string") parts.push(value);
		else if (Array.isArray(value)) value.forEach(walk);
		else if (value && typeof value === "object") Object.values(value).forEach(walk);
	};
	walk(response);
	return parts.join("\n");
}

/** The value of the button with `action` in a row whose `column` cell is that button. */
export function buttonValue(row: Json, column: string): unknown {
	return (row[column] as Json | undefined)?.value;
}

/** The stat items of every stats block. */
export function statsOf(response: Response): Array<{ label: string; value: unknown }> {
	return blocksOf(response, "stats").flatMap((block) => block.items as Json[]) as Array<{
		label: string;
		value: unknown;
	}>;
}
