/**
 * The webhook log: every delivery from Stripe, Patreon and Ko-fi (kept 90
 * days), newest first, filtered by provider and state, with attempts and the
 * last error.
 */
import { listEvents } from "../admin.js";
import { isRecord } from "../context.js";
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
	select,
	table,
	text,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

type Filters = { provider: string; state: string };
const PROVIDERS = ["stripe", "patreon", "kofi"];
const STATES = ["received", "applied", "ignored"];

function filtersFrom(value: unknown): Filters {
	const raw = isRecord(value) ? value : {};
	const provider = text(raw.provider, 20);
	const state = text(raw.state, 20);
	return {
		provider: PROVIDERS.includes(provider) ? provider : "all",
		state: STATES.includes(state) ? state : "all",
	};
}

async function render(env: PageEnv, filters: Filters, cursor: string | null) {
	const result = await listEvents(
		{
			...(filters.provider !== "all" ? { provider: filters.provider } : {}),
			...(filters.state !== "all" ? { state: filters.state } : {}),
			...(cursor ? { cursor } : {}),
		},
		env.ctx,
	);
	const rows = result.events.map((event) => ({
		receivedAt: event.receivedAt,
		provider: event.provider,
		type: event.type,
		state: event.state === "received" && event.lastError ? "failing" : event.state,
		attempts: event.attempts,
		object: event.object ?? "",
		detail: event.lastError ?? event.note ?? "",
	}));
	return [
		header("Webhook log"),
		nav(PAGES.webhooks),
		context(
			"Every delivery from Stripe, Patreon and Ko-fi, kept for 90 days. Received: waiting (a failing one is retried by the provider). Applied: it changed the ledger. Ignored: nothing to do, with the reason.",
		),
		form(
			freshId("webhooks-filter"),
			[
				select(
					"provider",
					"Provider",
					[
						{ label: "Any provider", value: "all" },
						{ label: "Stripe", value: "stripe" },
						{ label: "Patreon", value: "patreon" },
						{ label: "Ko-fi", value: "kofi" },
					],
					filters.provider,
				),
				select(
					"state",
					"State",
					[
						{ label: "Any state", value: "all" },
						{ label: "Received (waiting or failing)", value: "received" },
						{ label: "Applied", value: "applied" },
						{ label: "Ignored", value: "ignored" },
					],
					filters.state,
				),
			],
			["Filter", "webhooks:filter"],
		),
		table({
			columns: [
				{ key: "receivedAt", label: "Received", format: "relative_time" },
				{ key: "provider", label: "Provider", format: "badge" },
				{ key: "type", label: "Event", format: "code" },
				{ key: "state", label: "State", format: "badge" },
				{ key: "attempts", label: "Attempts", format: "number" },
				{ key: "object", label: "Object", format: "code" },
				{ key: "detail", label: "Note or last error" },
			],
			rows,
			pageAction: "webhooks:page",
			nextCursor: result.cursor ? encodeCursor(filters, result.cursor) : null,
			emptyText: "No deliveries match.",
		}),
		...(cursor ? [actions([button("webhooks:first", "First page", { value: filters })])] : []),
	];
}

export async function webhooksPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	if (interaction.type === "form_submit") {
		return { blocks: await render(env, filtersFrom(interaction.values), null) };
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	if (action === "webhooks:page") {
		const decoded = decodeCursor(value, ["provider", "state"]);
		if (decoded) return { blocks: await render(env, filtersFrom(decoded.filters), decoded.cursor) };
	}
	if (action === "webhooks:first") return { blocks: await render(env, filtersFrom(value), null) };
	return { blocks: await render(env, filtersFrom({}), null) };
}
