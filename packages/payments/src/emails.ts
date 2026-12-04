/**
 * Linked-email routes. A signed-in reader asks to link an address; the plugin
 * emails a confirmation link to it; the reader opens the link while signed in
 * to the same account, and the site page calls `emails/confirm`. Confirmed
 * addresses count in access checks like the account email.
 */
import { withinLimit } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { absoluteUrl, stores } from "./context.js";
import { normalizeEmail } from "./ledger.js";
import {
	LINK_TTL_MS,
	type LinkedEmail,
	linkedEmailKey,
	linkKey,
	linkMessage,
	MAX_LINKED_EMAILS,
	signLinkToken,
	verifyLinkToken,
	withToken,
} from "./links.js";
import { loadSettings } from "./settings.js";

type RouteUser = { id: string; email: string } | undefined;

/** Link requests one account may make an hour. */
const LINK_REQUESTS_PER_HOUR = 5;
/** Confirmation emails one address may get an hour; more requests are dropped silently. */
const LINK_EMAILS_PER_ADDRESS_PER_HOUR = 3;

function siteName(ctx: PluginContext): string {
	if (ctx.site.name?.trim()) return ctx.site.name.trim();
	try {
		return new URL(ctx.site.url).host;
	} catch {
		return "this site";
	}
}

/**
 * `{ email }`: emails a confirmation link to the address. Addresses already
 * linked (to this account or another) get the same answer as new ones and no
 * email, so the route can't tell anyone which addresses are linked.
 */
export async function requestLink(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) {
	if (!user) return { ok: false, error: "sign-in" };
	const email = normalizeEmail(input.email);
	if (!email) return { ok: false, error: "invalid-email" };
	if (email === normalizeEmail(user.email)) return { ok: false, error: "own-email" };
	if (!ctx.email) return { ok: false, error: "email-not-configured" };
	const { limits, linkedEmails } = stores(ctx);
	const now = Date.now();
	if (!(await withinLimit(limits, `link:${user.id}`, LINK_REQUESTS_PER_HOUR, { now }))) {
		return { ok: false, error: "rate-limited" };
	}
	const key = await linkedEmailKey(email);
	const [existing, linked] = await Promise.all([
		linkedEmails.get(key),
		linkedEmails.count({ userId: user.id }),
	]);
	if (existing?.status === "confirmed") return { ok: true };
	if (linked >= MAX_LINKED_EMAILS) return { ok: false, error: "too-many" };
	if (
		!(await withinLimit(limits, `link-to:${key.slice(0, 32)}`, LINK_EMAILS_PER_ADDRESS_PER_HOUR, {
			now,
		}))
	) {
		return { ok: true };
	}

	const stamp = new Date(now).toISOString();
	const expiresAt = new Date(now + LINK_TTL_MS).toISOString();
	if (existing) {
		const updated = await linkedEmails.updateIf(key, {
			where: { status: "pending" },
			set: { requestedBy: user.id, requestedAt: stamp, expiresAt },
		});
		if (!updated.applied) return { ok: true };
	} else {
		const created = await linkedEmails.compareAndSet(key, null, {
			email,
			status: "pending",
			userId: null,
			requestedBy: user.id,
			requestedAt: stamp,
			confirmedAt: null,
			expiresAt,
		});
		if (!created.applied) return { ok: true };
	}

	const token = await signLinkToken(await linkKey(ctx.kv), key, user.id, now + LINK_TTL_MS);
	const settings = await loadSettings(ctx.settings);
	const message = linkMessage({
		site: siteName(ctx),
		email,
		url: withToken(absoluteUrl(ctx, settings.linkConfirmPath), token),
		hours: LINK_TTL_MS / 3_600_000,
	});
	try {
		await ctx.email.send({ to: email, ...message });
	} catch (error) {
		ctx.log.error(
			`Couldn't send a linked-email confirmation: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { ok: false, error: "send-failed" };
	}
	return { ok: true };
}

/**
 * `{ token }`: confirms a link for the signed-in reader. The token only works
 * for the account that asked for it, so a link sent to someone else's inbox
 * can't attach their address to an account they aren't signed in to.
 */
export async function confirmLink(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) {
	if (!user) return { ok: false, error: "sign-in" };
	const check = await verifyLinkToken(await linkKey(ctx.kv), input.token, user.id, Date.now());
	if (!check.ok) return { ok: false, error: check.error };
	const { linkedEmails } = stores(ctx);
	const decide = (doc: LinkedEmail | null) => {
		if (!doc) return { ok: false, error: "invalid-token" };
		return doc.userId === user.id
			? { ok: true, email: doc.email }
			: { ok: false, error: "linked-elsewhere" };
	};
	const doc = await linkedEmails.get(check.emailKey);
	if (!doc || doc.status === "confirmed") return decide(doc);
	const updated = await linkedEmails.updateIf(check.emailKey, {
		where: { status: "pending" },
		set: {
			status: "confirmed",
			userId: user.id,
			confirmedAt: new Date().toISOString(),
			expiresAt: null,
		},
	});
	if (updated.applied) return { ok: true, email: doc.email };
	return decide(await linkedEmails.get(check.emailKey));
}

/** `{ email }`: removes a linked address, or cancels a request the reader made. */
export async function unlinkEmail(
	input: Record<string, unknown>,
	user: RouteUser,
	ctx: PluginContext,
) {
	if (!user) return { ok: false, error: "sign-in" };
	const email = normalizeEmail(input.email);
	if (!email) return { ok: false, error: "invalid-email" };
	const { linkedEmails } = stores(ctx);
	const key = await linkedEmailKey(email);
	const doc = await linkedEmails.get(key);
	const own =
		doc !== null &&
		(doc.userId === user.id || (doc.status === "pending" && doc.requestedBy === user.id));
	const removed = own ? await linkedEmails.deleteMany([key]) : 0;
	return { ok: true, removed };
}

/** The reader's linked addresses and open requests. */
export async function listEmails(user: RouteUser, ctx: PluginContext) {
	if (!user) return { ok: false, error: "sign-in" };
	const { confirmed, pending } = await accountEmails(ctx, user.id);
	const now = Date.now();
	return {
		ok: true,
		emails: [
			...confirmed.map(({ data }) => ({
				email: data.email,
				status: "confirmed" as const,
				confirmedAt: data.confirmedAt,
			})),
			...pending
				.filter(({ data }) => data.expiresAt !== null && Date.parse(data.expiresAt) > now)
				.map(({ data }) => ({
					email: data.email,
					status: "pending" as const,
					requestedAt: data.requestedAt,
					expiresAt: data.expiresAt,
				})),
		],
	};
}

/** An account's linked addresses and the requests it made (for listing, export and purge). */
export async function accountEmails(ctx: PluginContext, userId: string) {
	const { linkedEmails } = stores(ctx);
	const [confirmed, pending] = await Promise.all([
		linkedEmails.query({ where: { userId }, limit: MAX_LINKED_EMAILS * 2 }),
		linkedEmails.query({ where: { requestedBy: userId, status: "pending" }, limit: 50 }),
	]);
	return {
		confirmed: confirmed.items.filter((item) => item.data.status === "confirmed"),
		pending: pending.items,
	};
}

/** Deletes unconfirmed requests past their expiry (up to 100). */
export async function pruneLinkRequests(ctx: PluginContext, now: Date): Promise<number> {
	const { linkedEmails } = stores(ctx);
	const expired = await linkedEmails.query({
		where: { status: "pending", expiresAt: { lt: now.toISOString() } },
		limit: 100,
	});
	if (expired.items.length === 0) return 0;
	return linkedEmails.deleteMany(expired.items.map((item) => item.id));
}
