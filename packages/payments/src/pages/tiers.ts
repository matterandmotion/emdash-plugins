/**
 * Tiers: the list, and a form to add or edit one with the Stripe prices,
 * Patreon tiers (a picker when Patreon is set up) and Ko-fi tier names that
 * give it. One field per list of references (Block Kit forms can't hold
 * repeaters since EmDash 1.7.0).
 */
import { deleteTier, saveTier } from "../admin.js";
import { allTiers } from "../context.js";
import { listCampaigns } from "../patreon-sync.js";
import { loadSettings } from "../settings.js";
import {
	kofiTiers,
	patreonTiers,
	stripePrices,
	type Tier,
	type TierPrice,
	tierProblems,
} from "../tiers.js";
import {
	actionOf,
	actions,
	type Block,
	type BlockResponse,
	banner,
	button,
	checkboxes,
	confirm,
	context,
	type FormField,
	form,
	freshId,
	header,
	type Interaction,
	idPrefix,
	money,
	numberInput,
	type Option,
	table,
	text,
	textInput,
	toast,
} from "../ui.js";
import { nav, PAGES, type PageEnv } from "./common.js";

const NEW = "tier-form:new";
const EDIT = "tier-form:edit:";

/** A friendly message for a `tiers/save` error. */
export function tierError(result: { error: string; detail?: string }): string {
	const detail = result.detail ?? "";
	switch (result.error) {
		case "invalid-slug":
			return "The slug takes lowercase letters, digits, - and _ (up to 64), starting with a letter or digit.";
		case "invalid-name":
			return "Give the tier a name (up to 100 characters).";
		case "invalid-rank":
			return "The rank is a whole number from 1 to 1000.";
		case "invalid-price":
			return `"${detail}" isn't a Stripe price ID (price_…).`;
		case "too-many-prices":
		case "too-many-patreon-tiers":
		case "too-many-kofi-tiers":
			return "A tier takes up to 20 references of each kind.";
		case "price-in-use":
			return `That Stripe price already gives the tier "${detail}".`;
		case "invalid-patreon-tier":
			return `"${detail}" isn't a Patreon tier ID (digits).`;
		case "patreon-tier-in-use":
			return `That Patreon tier already gives the tier "${detail}".`;
		case "invalid-kofi-tier":
			return `"${detail}" isn't a Ko-fi tier name.`;
		case "kofi-tier-in-use":
			return `That Ko-fi tier already gives the tier "${detail}".`;
		case "used-by-product":
			return `A reference is already used by the product "${detail}".`;
		case "too-many-tiers":
			return "The site has the most tiers it can have (50).";
		case "unknown-price":
			return `Stripe has no price ${detail} (check the ID, and test or live mode).`;
		case "not-recurring":
			return `${detail} is a one-time price; tiers need recurring prices (one-time prices belong to products).`;
		default:
			return `Couldn't save the tier (${result.error}).`;
	}
}

const INTERVAL: Record<string, string> = { day: "day", week: "week", month: "month", year: "year" };

/** A price as the list shows it: `price_123 (5.00 USD a month)`. */
export function priceLabel(id: string, price: TierPrice | undefined): string {
	if (!price || price.amount === null || !price.currency || !price.interval) return id;
	const unit = INTERVAL[price.interval] ?? price.interval;
	const every =
		(price.intervalCount ?? 1) === 1 ? `a ${unit}` : `every ${price.intervalCount} ${unit}s`;
	return `${id} (${money(price.amount, price.currency)} ${every})`;
}

/** A slug from a name, for new tiers saved without one. */
export function slugify(name: string): string {
	return name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
}

function tierRows(tiers: Tier[]) {
	return tiers.map((tier) => ({
		name: tier.name,
		slug: tier.slug,
		rank: tier.rank,
		stripe: stripePrices(tier)
			.map((id) => priceLabel(id, tier.prices?.[id]))
			.join(", "),
		patreon: patreonTiers(tier).join(", "),
		kofi: kofiTiers(tier).join(", "),
		edit: button("tiers:edit", "Edit", { value: tier.slug }),
		remove: button("tiers:delete", "Delete", {
			style: "danger",
			value: tier.slug,
			confirm: confirm(
				`Delete the tier "${tier.name}"?`,
				"Its prices and Patreon and Ko-fi tiers stop giving access at once, and manual grants of it stop counting. Memberships themselves stay in the ledger: re-create the tier with the same slug and they count again.",
				"Delete",
			),
		}),
	}));
}

function listBlocks(tiers: Tier[]): Block[] {
	return [
		table({
			columns: [
				{ key: "name", label: "Tier" },
				{ key: "slug", label: "Slug", format: "code" },
				{ key: "rank", label: "Rank", format: "number" },
				{ key: "stripe", label: "Stripe prices" },
				{ key: "patreon", label: "Patreon tiers" },
				{ key: "kofi", label: "Ko-fi tiers" },
				{ key: "edit", label: "", format: "element" },
				{ key: "remove", label: "", format: "element" },
			],
			rows: tierRows(tiers),
			pageAction: "tiers:page",
			emptyText: "No tiers yet. Add one to start taking memberships.",
		}),
	];
}

/** The Patreon tier field: a picker from the campaign's tiers, or a text field. */
async function patreonField(env: PageEnv, selected: string[]): Promise<FormField> {
	const settings = await loadSettings(env.ctx.settings);
	if (settings.patreonAccessToken) {
		const result = await listCampaigns(env.ctx);
		if (result.ok && "campaigns" in result) {
			const campaigns = settings.patreonCampaignId
				? result.campaigns.filter((campaign) => campaign.id === settings.patreonCampaignId)
				: result.campaigns;
			const options: Option[] = campaigns.flatMap((campaign) =>
				campaign.tiers.map((tier) => ({
					label: `${tier.title ?? "Untitled tier"} (${tier.id})${tier.published ? "" : ", unpublished"}`,
					value: tier.id,
				})),
			);
			for (const id of selected) {
				if (!options.some((option) => option.value === id)) {
					options.push({ label: `${id} (not on Patreon now)`, value: id });
				}
			}
			if (options.length > 0) {
				return checkboxes("patreonTiers", "Patreon tiers that give it", options, selected);
			}
		}
	}
	return textInput("patreonTiers", "Patreon tier IDs (optional)", {
		value: selected.join(", "),
		placeholder: "1234567, 7654321",
	});
}

interface FormValues {
	name: string;
	slug: string;
	rank: number | undefined;
	description: string;
	stripePrices: string;
	patreonTiers: string[];
	kofiTiers: string;
}

function valuesOf(tier: Tier): FormValues {
	return {
		name: tier.name,
		slug: tier.slug,
		rank: tier.rank,
		description: tier.description ?? "",
		stripePrices: stripePrices(tier).join(", "),
		patreonTiers: patreonTiers(tier),
		kofiTiers: kofiTiers(tier).join("\n"),
	};
}

function submitted(values: Record<string, unknown>): FormValues {
	const patreon = values.patreonTiers;
	const raw = values.rank;
	const rank =
		typeof raw === "number"
			? raw
			: typeof raw === "string" && raw.trim() !== ""
				? Number(raw)
				: NaN;
	return {
		name: text(values.name, 200),
		slug: text(values.slug, 100),
		rank: Number.isFinite(rank) ? rank : undefined,
		description: text(values.description, 1000),
		stripePrices: text(values.stripePrices, 5000),
		patreonTiers: Array.isArray(patreon)
			? patreon.filter((item): item is string => typeof item === "string")
			: text(patreon, 2000)
					.split(/[\s,]+/)
					.filter(Boolean),
		kofiTiers: text(values.kofiTiers, 5000),
	};
}

async function formBlocks(
	env: PageEnv,
	editing: Tier | null,
	values: FormValues,
	nextRank: number,
): Promise<Block[]> {
	const fieldList: FormField[] = [textInput("name", "Name", { value: values.name })];
	if (!editing) {
		fieldList.push(
			textInput("slug", "Slug (optional)", {
				value: values.slug,
				placeholder: "made from the name; pages ask for the tier by it",
			}),
		);
	}
	fieldList.push(
		numberInput("rank", "Rank (higher ranks include lower ones)", {
			value: values.rank ?? nextRank,
			min: 1,
			max: 1000,
		}),
		textInput("description", "Description (optional)", {
			value: values.description,
			multiline: true,
		}),
		textInput("stripePrices", "Stripe price IDs (recurring), separated by commas", {
			value: values.stripePrices,
			placeholder: "price_1Abc…, price_1Def…",
		}),
		await patreonField(env, values.patreonTiers),
		textInput("kofiTiers", "Ko-fi tier names, one per line", {
			value: values.kofiTiers,
			multiline: true,
		}),
	);
	return [
		header(editing ? `Edit "${editing.name}"` : "Add a tier"),
		...(editing
			? [context(`Slug: ${editing.slug} (pages ask for the tier by it, so it can't change).`)]
			: []),
		form(freshId(editing ? `${EDIT}${editing.slug}` : NEW), fieldList, ["Save tier", "tiers:save"]),
		actions([button("tiers:cancel", "Cancel")]),
	];
}

function render(
	tiers: Tier[],
	extra: Block[],
	options: { showAdd: boolean } = { showAdd: true },
): Block[] {
	return [
		header("Tiers"),
		nav(PAGES.tiers),
		context(
			"A tier has a rank (higher ranks include lower ones) and the Stripe prices, Patreon tiers and Ko-fi tiers that give it. Changes apply to existing supporters at once.",
		),
		...tierProblems(tiers).map((problem) => banner("alert", problem)),
		...listBlocks(tiers),
		...(options.showAdd
			? [actions([button("tiers:new", "Add a tier", { style: "primary" })])]
			: []),
		...extra,
	];
}

const nextRankOf = (tiers: Tier[]) => Math.min(1000, Math.max(0, ...tiers.map((t) => t.rank)) + 1);

async function save(
	interaction: Extract<Interaction, { type: "form_submit" }>,
	env: PageEnv,
): Promise<BlockResponse> {
	const prefix = idPrefix(interaction.blockId);
	const editSlug = prefix.startsWith(EDIT) ? prefix.slice(EDIT.length) : null;
	const values = submitted(interaction.values);
	const slug = editSlug ?? (values.slug || slugify(values.name));
	// Without a name there's no slug to make either; say what's missing.
	const result =
		values.name === ""
			? ({ ok: false, error: "invalid-name" } as const)
			: await saveTier(
					{
						slug,
						name: values.name,
						rank: values.rank,
						description: values.description,
						stripePrices: values.stripePrices,
						patreonTiers: values.patreonTiers,
						kofiTiers: values.kofiTiers,
					},
					env.ctx,
				);
	const tiers = await allTiers(env.ctx);
	if (!result.ok) {
		const editing = editSlug ? (tiers.find((tier) => tier.slug === editSlug) ?? null) : null;
		const message = tierError(result as { error: string; detail?: string });
		return toast(
			render(
				tiers,
				[banner("error", message), ...(await formBlocks(env, editing, values, nextRankOf(tiers)))],
				{ showAdd: false },
			),
			message,
			"error",
		);
	}
	const name = values.name;
	if ("warning" in result && result.warning) {
		const unread = result.unread ?? [];
		return toast(
			render(tiers, [
				banner(
					"alert",
					`Saved "${name}", but Stripe couldn't be read for ${unread.join(", ")}.`,
					`Their amounts are unknown until the tier is saved again${result.message ? ` (${result.message})` : ""}.`,
				),
			]),
			`Saved "${name}".`,
			"info",
		);
	}
	return toast(render(tiers, []), `Saved "${name}".`);
}

export async function tiersPage(interaction: Interaction, env: PageEnv): Promise<BlockResponse> {
	if (interaction.type === "form_submit" && interaction.action === "tiers:save") {
		return save(interaction, env);
	}
	const action = actionOf(interaction);
	const value = interaction.type === "block_action" ? interaction.value : undefined;
	if (action === "tiers:delete") {
		const slug = text(value, 100);
		const result = await deleteTier({ slug }, env.ctx);
		const tiers = await allTiers(env.ctx);
		return result.ok && result.deleted
			? toast(render(tiers, []), `Deleted the tier "${slug}".`)
			: toast(render(tiers, []), "That tier is already gone.", "error");
	}
	const tiers = await allTiers(env.ctx);
	if (action === "tiers:edit") {
		const tier = tiers.find((item) => item.slug === text(value, 100));
		if (!tier) return toast(render(tiers, []), "That tier is gone.", "error");
		return {
			blocks: render(tiers, await formBlocks(env, tier, valuesOf(tier), tier.rank), {
				showAdd: false,
			}),
		};
	}
	if (action === "tiers:new") {
		const blank: FormValues = {
			name: "",
			slug: "",
			rank: undefined,
			description: "",
			stripePrices: "",
			patreonTiers: [],
			kofiTiers: "",
		};
		return {
			blocks: render(tiers, await formBlocks(env, null, blank, nextRankOf(tiers)), {
				showAdd: false,
			}),
		};
	}
	return { blocks: render(tiers, []) };
}
