/**
 * Supporter-only comments (`comment:beforeCreate`). On the collections the
 * `supporterCommentCollections` setting lists, only readers who hold a tier
 * (`supporterCommentTier` or higher; any tier when unset) and staff may
 * comment. Everywhere else the hook changes nothing and, once the rule is
 * cached, makes no bridge calls at all.
 */
import type { CommentBeforeCreateEvent, PluginContext } from "emdash/plugin";
import { decideAccess } from "./access.js";
import { allTiers, readerLedger, stores } from "./context.js";
import { normalizeEmail } from "./ledger.js";
import { type CommentRule, commentRule } from "./settings.js";
import type { Tier } from "./tiers.js";

/** Contributors and above (EmDash's `Role.CONTRIBUTOR`) are never blocked. */
export const STAFF_ROLE = 20;

export type CommentDecision =
	/** The collection isn't listed: the hook changed nothing. */
	| "unlisted"
	/** Listed, and the commenter is staff. */
	| "staff"
	/** Listed, and the commenter holds the tier. */
	| "supporter"
	/** Listed, and nobody is signed in. */
	| "anonymous"
	/** Listed, and the commenter's account is gone. */
	| "no-user"
	/** Listed, and the commenter holds no tier that high. */
	| "not-supporter";

/** Whether the rule covers comments on `collection` (the hook's first test). */
export function ruleCovers(rule: CommentRule, collection: string): boolean {
	return rule.collections.includes(collection);
}

/** Whether a comment may go ahead, and why. */
export async function decideComment(
	comment: Pick<CommentBeforeCreateEvent["comment"], "collection" | "authorUserId">,
	ctx: PluginContext,
): Promise<{ allowed: boolean; decision: CommentDecision }> {
	const rule = await commentRule(ctx.settings);
	if (!ruleCovers(rule, comment.collection)) {
		return { allowed: true, decision: "unlisted" };
	}
	const userId = comment.authorUserId;
	if (!userId) return { allowed: false, decision: "anonymous" };
	// The manifest declares users:read; without it (an old install that hasn't
	// accepted the new capability) nobody can be checked, so nobody passes.
	if (!ctx.users) throw new Error("users:read is missing, so commenters can't be checked");
	const user = await ctx.users.get(userId);
	if (!user) return { allowed: false, decision: "no-user" };
	if (user.role >= STAFF_ROLE) return { allowed: true, decision: "staff" };
	const [ledger, tiers] = await Promise.all([
		readerLedger(ctx, { userId, email: normalizeEmail(user.email) }),
		allTiers(ctx),
	]);
	const access = decideAccess(ledger.grants, tiers, rule.tier, new Date());
	return access.allowed
		? { allowed: true, decision: "supporter" }
		: { allowed: false, decision: "not-supporter" };
}

/**
 * The hook's handler: `false` refuses the comment (EmDash answers
 * `403 COMMENT_REJECTED`); `undefined` lets it through unchanged. Errors are
 * thrown, and the hook's `errorPolicy: "abort"` turns them into a failed
 * submission, so a listed collection never fails open.
 */
export async function supporterCommentHook(
	event: CommentBeforeCreateEvent,
	ctx: PluginContext,
): Promise<false | undefined> {
	const { allowed } = await decideComment(event.comment, ctx);
	return allowed ? undefined : false;
}

// ---------------------------------------------------------------------------
// The rule as pages see it (`comments/rule`)

/** What the hook enforces on one collection, with nothing about any reader. */
export interface PublicCommentRule {
	/** Whether only supporters (and staff) may comment there. */
	supportersOnly: boolean;
	/**
	 * The tier they need (or a higher one); null for any tier, and when the
	 * setting names a tier that doesn't exist (`minRank` tells them apart).
	 */
	tier: Tier | null;
	/**
	 * The rank a commenter's best tier needs, counting a reader without a tier
	 * as 0: 0 when anyone may comment, 1 for any tier (ranks start at 1), the
	 * tier's rank, and null when the setting names a tier that doesn't exist,
	 * which lets nobody but staff through. Staff always may.
	 */
	minRank: number | null;
}

/** The lowest rank a tier can have (`tiers/save`), so "any tier" is a rank of at least 1. */
export const MIN_TIER_RANK = 1;

/**
 * The rule for `collection` from the cached rule and the required tier (when
 * the rule names one: `tier` is that tier, or null when it doesn't exist).
 * Matches `decideComment`: a reader whose best tier has rank `r` (0 without
 * one) gets through exactly when `r >= minRank`.
 */
export function publicCommentRule(
	rule: CommentRule,
	collection: string,
	tier: Tier | null,
): PublicCommentRule {
	if (!ruleCovers(rule, collection)) return { supportersOnly: false, tier: null, minRank: 0 };
	if (rule.tier === null) return { supportersOnly: true, tier: null, minRank: MIN_TIER_RANK };
	if (!tier || tier.slug !== rule.tier) return { supportersOnly: true, tier: null, minRank: null };
	return { supportersOnly: true, tier, minRank: tier.rank };
}

/**
 * Hub-only `comments/rule` `{ collection }`: whether comments there need a
 * supporter, and which tier, for pages (cached ones too: nothing in it is
 * about a reader). The same cached rule as the hook; at most two bridge
 * calls (the settings when the cache is cold, and the named tier).
 */
export async function commentRuleRoute(
	input: Record<string, unknown>,
	ctx: PluginContext,
): Promise<PublicCommentRule> {
	// The hook compares the event's collection slug as it is; anything else
	// (not a string) is a collection no rule lists.
	const collection = typeof input.collection === "string" ? input.collection : "";
	const rule = await commentRule(ctx.settings);
	if (!ruleCovers(rule, collection) || rule.tier === null) {
		return publicCommentRule(rule, collection, null);
	}
	const stored = await stores(ctx).tiers.get(rule.tier);
	return publicCommentRule(rule, collection, stored ? { ...stored, slug: rule.tier } : null);
}
