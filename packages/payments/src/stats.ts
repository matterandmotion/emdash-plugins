/**
 * Supporter figures for the admin dashboard widget: active memberships per
 * tier and, where the plugin knows the amounts, recurring revenue.
 *
 * Counting needs every active grant, and a sandboxed invocation gets 30
 * bridge calls (100 grants a query), so the figures are counted in passes of
 * up to ten pages a run and kept in KV (`state:supporter-stats`): an hourly
 * cron task starts a pass and continues it a minute later until it ends; the
 * widget shows the last finished pass, counts inline the first time, and has
 * a button to count again.
 *
 * Revenue is the list price of renewing Stripe memberships, normalised to a
 * month: tiers keep their Stripe prices' amounts when they are saved. It
 * leaves out discounts, taxes and fees, Patreon and Ko-fi (whose amounts the
 * plugin doesn't keep) and manual grants.
 */
import type { PluginContext } from "emdash/plugin";
import { isActive, tiersOf } from "./access.js";
import { allTiers, stores } from "./context.js";
import type { Grant } from "./ledger.js";
import type { Tier, TierPrice } from "./tiers.js";

export const STATS_TASK = "stats";
export const STATS_NEXT_TASK = "stats-next";
export const STATS_SCHEDULE = "40 * * * *";
const STATS_STATE = "state:supporter-stats";
/** Grants a query reads (the storage maximum). */
const PAGE_SIZE = 100;
/** Pages one run reads: about 14 bridge calls with the state, tiers and scheduling. */
export const PAGES_PER_STEP = 10;
const CONTINUE_AFTER_MS = 60_000;

export interface TierFigures {
	/** Active memberships that give the tier. */
	memberships: number;
	/** Of those, the ones that renew (not cancelled at the period end, not manual). */
	renewing: number;
	/** Renewing Stripe memberships' list prices per month, by currency, in the smallest unit. */
	monthly: Record<string, number>;
	/** Renewing memberships whose amount isn't known (Patreon, Ko-fi, unread prices). */
	unpriced: number;
}

export interface StatsFigures {
	tiers: Record<string, TierFigures>;
	/** Active memberships that give any tier. */
	memberships: number;
	/** Grants read. */
	scanned: number;
}

export interface StatsState {
	/** The last finished pass. */
	snapshot: (StatsFigures & { startedAt: string; finishedAt: string }) | null;
	/** The pass in progress: the next page to read, and the figures so far. */
	pass: (StatsFigures & { startedAt: string; cursor: string | null }) | null;
}

function emptyFigures(): StatsFigures {
	return { tiers: {}, memberships: 0, scanned: 0 };
}

const PER_MONTH: Record<NonNullable<TierPrice["interval"]>, number> = {
	day: 365.25 / 12,
	week: 365.25 / 7 / 12,
	month: 1,
	year: 1 / 12,
};

/** A price's amount per month, in the smallest unit; null when unknown. */
export function monthlyAmount(price: TierPrice | undefined): number | null {
	if (!price || price.amount === null || !price.currency || !price.interval) return null;
	return (price.amount * PER_MONTH[price.interval]) / (price.intervalCount ?? 1);
}

/** Adds one grant to the figures. */
export function addGrant(
	figures: StatsFigures,
	grant: Grant,
	tiers: readonly Tier[],
	now: Date,
): void {
	figures.scanned++;
	if (!isActive(grant, now)) return;
	const held = tiersOf(grant, tiers);
	if (held.length === 0) return;
	figures.memberships++;
	const renews = grant.provider !== "manual" && !grant.cancelAtPeriodEnd;
	for (const tier of held) {
		figures.tiers[tier.slug] ??= { memberships: 0, renewing: 0, monthly: {}, unpriced: 0 };
		const item = figures.tiers[tier.slug] as TierFigures;
		item.memberships++;
		if (!renews) continue;
		item.renewing++;
		let priced = false;
		for (const ref of grant.refs) {
			if (!ref.startsWith("stripe:") || !tier.refs.includes(ref)) continue;
			const price = tier.prices?.[ref.slice("stripe:".length)];
			const monthly = monthlyAmount(price);
			if (monthly === null || !price?.currency) continue;
			item.monthly[price.currency] = (item.monthly[price.currency] ?? 0) + monthly;
			priced = true;
		}
		if (!priced) item.unpriced++;
	}
}

export async function readStats(ctx: PluginContext): Promise<StatsState> {
	const stored = await ctx.kv.get<StatsState>(STATS_STATE);
	return { snapshot: stored?.snapshot ?? null, pass: stored?.pass ?? null };
}

/**
 * Reads up to `PAGES_PER_STEP` pages of active grants into the pass in
 * progress (starting one when there is none), and finishes it when the last
 * page is read. The caller saves the state.
 */
export async function statsStep(
	ctx: PluginContext,
	state: StatsState,
	tiers: readonly Tier[],
	now: Date,
): Promise<StatsState> {
	const pass = state.pass ?? {
		...emptyFigures(),
		startedAt: now.toISOString(),
		cursor: null,
	};
	const { grants } = stores(ctx);
	const at = new Date(pass.startedAt);
	for (let page = 0; page < PAGES_PER_STEP; page++) {
		const result = await grants.query({
			where: { status: "active", validUntil: { gt: pass.startedAt } },
			limit: PAGE_SIZE,
			...(pass.cursor ? { cursor: pass.cursor } : {}),
		});
		for (const item of result.items) addGrant(pass, item.data, tiers, at);
		if (!result.hasMore || !result.cursor) {
			const { cursor: _cursor, ...figures } = pass;
			return { snapshot: { ...figures, finishedAt: new Date().toISOString() }, pass: null };
		}
		pass.cursor = result.cursor;
	}
	return { snapshot: state.snapshot, pass };
}

export async function saveStats(ctx: PluginContext, state: StatsState): Promise<void> {
	await ctx.kv.set(STATS_STATE, state);
	if (state.pass) {
		await ctx.cron?.schedule(STATS_NEXT_TASK, {
			schedule: new Date(Date.now() + CONTINUE_AFTER_MS).toISOString(),
		});
	}
}

/**
 * One counting run: `fresh` starts a new pass (dropping one in progress),
 * `hourly` starts one unless one is in progress, `continue` only continues.
 */
export async function runStats(
	ctx: PluginContext,
	mode: "fresh" | "hourly" | "continue",
): Promise<StatsState> {
	const [stored, tiers] = await Promise.all([readStats(ctx), allTiers(ctx)]);
	if (mode === "continue" && !stored.pass) return stored;
	const state = mode === "fresh" ? { snapshot: stored.snapshot, pass: null } : stored;
	const next = await statsStep(ctx, state, tiers, new Date());
	await saveStats(ctx, next);
	return next;
}
