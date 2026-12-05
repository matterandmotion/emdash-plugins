/**
 * Supporter-only comments (`comment:beforeCreate`). On the collections the
 * `supporterCommentCollections` setting lists, only readers who hold a tier
 * (`supporterCommentTier` or higher; any tier when unset) and staff may
 * comment. Everywhere else the hook changes nothing and, once the rule is
 * cached, makes no bridge calls at all.
 */
import type { CommentBeforeCreateEvent, PluginContext } from "emdash/plugin";
import { decideAccess } from "./access.js";
import { allTiers, readerLedger } from "./context.js";
import { normalizeEmail } from "./ledger.js";
import { commentRule } from "./settings.js";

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

/** Whether a comment may go ahead, and why. */
export async function decideComment(
	comment: Pick<CommentBeforeCreateEvent["comment"], "collection" | "authorUserId">,
	ctx: PluginContext,
): Promise<{ allowed: boolean; decision: CommentDecision }> {
	const rule = await commentRule(ctx.settings);
	if (!rule.collections.includes(comment.collection)) {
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
