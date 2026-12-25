/**
 * The dashboard widget: active memberships per tier and the recurring
 * revenue the plugin knows, from the last count (`src/stats.ts`).
 */
import { allTiers } from "../context.js";
import { brokenNow, holdOf, readConnection, rememberHold } from "../patreon-record.js";
import { readStats, runStats, type StatsFigures, saveStats, statsStep } from "../stats.js";
import type { Tier } from "../tiers.js";
import {
	actionOf,
	actions,
	type Block,
	type BlockResponse,
	banner,
	button,
	context,
	type Interaction,
	moneyList,
	pageLink,
	plural,
	stats,
	when,
} from "../ui.js";
import { PAGES, type PageEnv } from "./common.js";

function figureBlocks(figures: StatsFigures, tiers: Tier[]): Block[] {
	const total: Record<string, number> = {};
	let unpriced = 0;
	let renewing = 0;
	for (const item of Object.values(figures.tiers)) {
		for (const [currency, amount] of Object.entries(item.monthly)) {
			total[currency] = (total[currency] ?? 0) + amount;
		}
		unpriced += item.unpriced;
		renewing += item.renewing;
	}
	const monthlyTotal = moneyList(total);
	const revenue =
		monthlyTotal !== "—"
			? `≈ ${monthlyTotal} a month`
			: renewing === 0
				? "none now (no membership renews)"
				: "not known yet";
	const items = tiers.map((tier) => {
		const item = figures.tiers[tier.slug];
		const monthly = item ? moneyList(item.monthly) : "—";
		return {
			label: tier.name,
			value: item?.memberships ?? 0,
			...(monthly !== "—" ? { description: `≈ ${monthly} a month` } : {}),
		};
	});
	return [
		stats(
			items.length > 0
				? items
				: [
						{
							label: "Active memberships",
							value: figures.memberships,
							description: "No tiers yet",
						},
					],
		),
		context(
			`Recurring revenue: ${revenue}, from the list prices of renewing Stripe memberships (before discounts, taxes and fees).${unpriced > 0 ? ` ${plural(unpriced, "renewing membership", "renewing memberships")} without a known amount (Patreon, Ko-fi, or a price Stripe couldn't be read for) ${unpriced === 1 ? "isn't" : "aren't"} included.` : ""}`,
		),
	];
}

export async function supportersWidget(
	interaction: Interaction,
	env: PageEnv,
): Promise<BlockResponse> {
	const refresh = actionOf(interaction) === "widget:refresh";
	let state = refresh ? await runStats(env.ctx, "fresh") : await readStats(env.ctx);
	const tiers = await allTiers(env.ctx);
	if (!refresh && !state.snapshot && !state.pass) {
		// The first time: count now rather than wait for the hourly run.
		state = await statsStep(env.ctx, state, tiers, env.now);
		await saveStats(env.ctx, state);
	}
	const blocks: Block[] = [];
	// A broken Patreon connection: say so, and how long patrons keep access.
	const connection = await readConnection(env.ctx);
	rememberHold(connection, env.now.getTime());
	if (brokenNow(connection)) {
		const hold = holdOf(connection, env.now.getTime());
		blocks.push(
			banner(
				"error",
				"Patreon needs reconnecting.",
				`New pledges and cancellations aren't recorded until it's fixed. ${hold ? `Patreon supporters keep the access they had until ${when(hold.until)} at the latest.` : "Patreon supporters' access ends as usual."} See the Payments overview.`,
			),
		);
	}
	if (state.snapshot) {
		blocks.push(...figureBlocks(state.snapshot, tiers));
		blocks.push(
			context(
				`Counted ${when(state.snapshot.finishedAt)}${state.pass ? "; counting again now" : ""}. A reader with two memberships of a tier counts twice.`,
			),
		);
	} else if (state.pass) {
		blocks.push(
			context(
				`Counting: ${plural(state.pass.scanned, "membership", "memberships")} read so far. The figures appear within a few minutes.`,
			),
		);
	}
	blocks.push(
		actions([
			button("widget:refresh", "Count again"),
			pageLink("Supporters", PAGES.supporters, "secondary"),
		]),
	);
	return { blocks };
}
