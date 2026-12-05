/**
 * Account export and deletion for readers.
 *
 * - **Export** gathers the account record, the reader's comments and each
 *   purge target's `account/export` into one JSON download.
 * - **Deletion** starts with an emailed link (a single-use, hashed token
 *   that expires in 15 minutes). Confirming it purges every target in order,
 *   stopping at the first failure, and only then deletes the EmDash user
 *   through the auth adapter's `deleteUser()` (EmDash has no user-deletion
 *   API; P22). The database cascades the delete to the user's credentials,
 *   tokens, OAuth accounts and edit locks, and unlinks their comments.
 *   The account's pending sign-in and deletion links are deleted just before.
 */
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import type { APIContext } from "astro";
import { buildDeletionEmail } from "./email.js";
import { isSameOrigin } from "./handlers.js";
import { checkAccountLimit } from "./limits.js";
import type { ErrorCode } from "./messages.js";
import {
	configFromEmDash,
	isStaffRole,
	PATHS,
	type RateLimitRule,
	type RuntimeConfig,
} from "./options.js";
import {
	fullRuntime,
	type ReaderStores,
	type ReadersRuntime,
	readerStores,
	siteName,
	siteOrigin,
	siteSalt,
} from "./server.js";
import {
	type AccountRef,
	collectExports,
	type ExportSection,
	type PurgeRun,
	runPurges,
} from "./targets.js";
import {
	addressHash,
	consumeToken,
	deleteAccountTokens,
	issueToken,
	linkMatchesAddress,
	peekToken,
	tokenId,
} from "./tokens.js";

/** The plugin ID of `emdash-payments`: the deletion page then explains what happens to subscriptions. */
export const PAYMENTS_PLUGIN_ID = "mm-payments";
/** At most this many comments go into an export. */
export const EXPORT_COMMENT_LIMIT = 1000;
export const EXPORT_FORMAT = "emdash-readers/account-export";

/** The signed-in user, as far as these functions need it. */
export interface AccountUser {
	id: string;
	email: string;
	role: number;
}

export function isStaff(user: Pick<AccountUser, "role">): boolean {
	return isStaffRole(user.role);
}

/** Counts one action of `scope` against the account (`limits.ts`). */
export async function withinAccountLimit(
	stores: ReaderStores,
	scope: string,
	userId: string,
	rule: RateLimitRule,
	now: number,
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
	const salt = await siteSalt(stores.state);
	return checkAccountLimit(stores.limits, { salt, scope, userId, rule }, now);
}

// ---------------------------------------------------------------------------
// Export

export interface AccountExport {
	format: typeof EXPORT_FORMAT;
	version: 1;
	exportedAt: string;
	site: { name: string; url: string };
	account: {
		id: string;
		email: string;
		name: string | null;
		avatarUrl: string | null;
		role: number;
		emailVerified: boolean;
		createdAt: string | null;
		updatedAt: string | null;
		lastSignInAt: string | null;
	};
	comments:
		| { status: "ok"; truncated: boolean; items: ExportedComment[] }
		| { status: "error"; error: string };
	/** Each purge target's `account/export`, by plugin ID, in the configured order. */
	plugins: Record<string, ExportSection>;
}

export interface ExportedComment {
	id: string;
	collection: string;
	contentId: string;
	parentId: string | null;
	authorName: string;
	authorEmail: string;
	body: string;
	status: string;
	createdAt: string | null;
	updatedAt: string | null;
}

function iso(value: unknown): string | null {
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
	if (typeof value === "string" && value) return value;
	return null;
}

/**
 * The reader's comments, read from EmDash's comments table (there's no API
 * that lists comments by user). IP hashes, user agents and moderation data
 * stay out.
 */
export async function readComments(
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	db: any,
	userId: string,
	limit = EXPORT_COMMENT_LIMIT,
): Promise<{ items: ExportedComment[]; truncated: boolean }> {
	// selectAll and pick: unknown columns (a later EmDash's) stay out of the export.
	const rows = (await db
		.selectFrom("_emdash_comments")
		.selectAll()
		.where("author_user_id", "=", userId)
		.orderBy("created_at", "asc")
		.orderBy("id", "asc")
		.limit(limit + 1)
		.execute()) as Array<Record<string, unknown>>;
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	const opt = (v: unknown) => (typeof v === "string" && v ? v : null);
	return {
		truncated: rows.length > limit,
		items: rows.slice(0, limit).map((row) => ({
			id: str(row.id),
			collection: str(row.collection),
			contentId: str(row.content_id),
			parentId: opt(row.parent_id),
			authorName: str(row.author_name),
			authorEmail: str(row.author_email),
			body: str(row.body),
			status: str(row.status),
			createdAt: iso(row.created_at),
			updatedAt: iso(row.updated_at),
		})),
	};
}

/** How many comments the user posted (any status), or null when it can't be read. */
export async function countComments(
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	db: any,
	userId: string,
): Promise<number | null> {
	try {
		const row = (await db
			.selectFrom("_emdash_comments")
			.select((eb: { fn: { countAll: () => { as(name: string): unknown } } }) =>
				eb.fn.countAll().as("count"),
			)
			.where("author_user_id", "=", userId)
			.executeTakeFirst()) as { count?: unknown } | undefined;
		return Number(row?.count ?? 0);
	} catch (error) {
		console.error("[emdash-readers] couldn't count comments:", error);
		return null;
	}
}

async function lastSignIn(
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	db: any,
	userId: string,
): Promise<string | null> {
	try {
		const row = (await db
			.selectFrom("users")
			.select(["last_login_at"])
			.where("id", "=", userId)
			.executeTakeFirst()) as { last_login_at?: unknown } | undefined;
		return iso(row?.last_login_at);
	} catch {
		return null;
	}
}

/** Everything the site holds about the account, for the reader to download. */
export async function buildAccountExport(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	userId: string,
	site: { name: string; url: string },
	now = new Date(),
): Promise<AccountExport | null> {
	const adapter = createKyselyAdapter(runtime.db);
	const user = await adapter.getUserById(userId);
	if (!user) return null;
	// Targets get the address only when the reader has proven it.
	const account: AccountRef = {
		userId: user.id,
		email: user.emailVerified ? user.email.toLowerCase() : null,
	};
	let comments: AccountExport["comments"];
	try {
		comments = { status: "ok", ...(await readComments(runtime.db, user.id)) };
	} catch (error) {
		console.error("[emdash-readers] couldn't read comments:", error);
		comments = { status: "error", error: "unreadable" };
	}
	return {
		format: EXPORT_FORMAT,
		version: 1,
		exportedAt: now.toISOString(),
		site,
		account: {
			id: user.id,
			email: user.email,
			name: user.name ?? null,
			avatarUrl: user.avatarUrl ?? null,
			role: user.role,
			emailVerified: Boolean(user.emailVerified),
			createdAt: iso(user.createdAt),
			updatedAt: iso(user.updatedAt),
			lastSignInAt: await lastSignIn(runtime.db, user.id),
		},
		comments,
		plugins: await collectExports(runtime, config.purgeTargets, account),
	};
}

/** `account-data-<host>-<date>.json`. */
export function exportFilename(siteUrl: string, now = new Date()): string {
	let host = "site";
	try {
		host = new URL(siteUrl).hostname.replace(/[^a-z0-9.-]/gi, "") || "site";
	} catch {}
	return `account-data-${host}-${now.toISOString().slice(0, 10)}.json`;
}

const NO_STORE = { "cache-control": "private, no-store" };

function redirect(location: string, extra: Record<string, string> = {}): Response {
	return new Response(null, { status: 303, headers: { location, ...NO_STORE, ...extra } });
}

type Context = Pick<APIContext, "request" | "locals" | "url">;

/** `POST /account/export`: the signed-in reader's data as a JSON download. */
export async function handleExport(context: Context): Promise<Response> {
	const { request, url } = context;
	const locals = context.locals as {
		emdash?: { config?: unknown };
		user?: Partial<AccountUser> | null;
	};
	const runtime = fullRuntime(locals.emdash);
	if (!isSameOrigin(request, url, runtime?.config ?? locals.emdash?.config)) {
		return new Response("This form has to be sent from this site.", {
			status: 403,
			headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" },
		});
	}
	const user = locals.user;
	if (!user?.id) return redirect(`${PATHS.signIn}?next=${encodeURIComponent(PATHS.account)}`);
	const fail = (code: ErrorCode, extra: Record<string, string> = {}) =>
		redirect(`${PATHS.account}?error=${code}`, extra);
	if (!runtime) return fail("EXPORT_FAILED");
	try {
		const config = configFromEmDash(runtime.config);
		const now = new Date();
		const limit = await withinAccountLimit(
			readerStores(runtime.db),
			"export",
			user.id,
			config.rateLimits.exportsPerAccount,
			now.getTime(),
		);
		if (!limit.ok) return fail("EXPORT_RATE_LIMITED", { "retry-after": String(limit.retryAfter) });
		const site = { name: await siteName(runtime), url: await siteOrigin(runtime, url) };
		const data = await buildAccountExport(runtime, config, user.id, site, now);
		if (!data) return redirect(PATHS.signIn);
		return new Response(`${JSON.stringify(data, null, 2)}\n`, {
			status: 200,
			headers: {
				...NO_STORE,
				"content-type": "application/json; charset=utf-8",
				"content-disposition": `attachment; filename="${exportFilename(site.url, now)}"`,
				"x-content-type-options": "nosniff",
			},
		});
	} catch (error) {
		console.error("[emdash-readers] export failed:", error);
		return fail("EXPORT_FAILED");
	}
}

// ---------------------------------------------------------------------------
// Deletion

export type DeletionRequestResult =
	| { ok: true; email: string }
	| { ok: false; code: ErrorCode; retryAfter?: number };

/** Emails the reader a link that confirms deleting their account. */
export async function requestDeletion(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	user: AccountUser,
	requestUrl: URL,
	now = Date.now(),
): Promise<DeletionRequestResult> {
	if (isStaff(user)) return { ok: false, code: "STAFF_ACCOUNT" };
	if (!runtime.email?.isAvailable()) return { ok: false, code: "DELETE_EMAIL_UNAVAILABLE" };
	const stores = readerStores(runtime.db);
	const limit = await withinAccountLimit(
		stores,
		"delete-email",
		user.id,
		config.rateLimits.deletionEmailsPerAccount,
		now,
	);
	if (!limit.ok) return { ok: false, code: "DELETE_RATE_LIMITED", retryAfter: limit.retryAfter };
	const email = user.email.toLowerCase();
	const token = await issueToken(
		stores.tokens,
		{ email, userId: user.id, next: null, salt: await siteSalt(stores.state) },
		now,
		"delete",
	);
	const origin = await siteOrigin(runtime, requestUrl);
	const message = buildDeletionEmail({
		to: user.email,
		link: `${origin}${PATHS.deleteAccount}?token=${encodeURIComponent(token)}`,
		siteName: await siteName(runtime),
	});
	try {
		if (!runtime.email) throw new Error("No email provider");
		// "system" keeps the link out of email:beforeSend/afterSend plugin hooks.
		await runtime.email.send(message, "system");
	} catch (error) {
		console.error("[emdash-readers] deletion email failed:", error);
		await stores.tokens.deleteMany([await tokenId(token, "delete")]);
		return { ok: false, code: "DELETE_EMAIL_FAILED" };
	}
	return { ok: true, email };
}

export type DeletionLinkCheck =
	| { ok: true; email: string; userId: string; commentCount: number | null }
	| { ok: false; code: ErrorCode };

/** What a deletion link is for, without using it up (the confirm page's GET). */
export async function inspectDeletionLink(
	runtime: ReadersRuntime,
	token: unknown,
	now = Date.now(),
): Promise<DeletionLinkCheck> {
	const stores = readerStores(runtime.db);
	const doc = await peekToken(stores.tokens, token, "delete", now);
	if (!doc?.userId) return { ok: false, code: "DELETE_LINK_INVALID" };
	const user = await createKyselyAdapter(runtime.db).getUserById(doc.userId);
	if (!user || !(await linkMatchesAddress(doc, user.email, await siteSalt(stores.state))))
		return { ok: false, code: "DELETE_LINK_INVALID" };
	if (isStaff(user)) return { ok: false, code: "STAFF_ACCOUNT" };
	return {
		ok: true,
		email: user.email,
		userId: user.id,
		commentCount: await countComments(runtime.db, user.id),
	};
}

export type DeletionOutcome =
	/** Every target purged and the user deleted. */
	| { kind: "deleted"; userId: string; email: string; purge: PurgeRun }
	/** The link was valid but the account is already gone (another link finished first). */
	| { kind: "already-deleted"; userId: string }
	| { kind: "refused"; code: ErrorCode }
	/** A target failed: nothing after it ran and the account still exists. `retryToken` is a fresh link token. */
	| { kind: "failed"; userId: string; email: string; purge: PurgeRun; retryToken: string };

/**
 * Confirms a deletion: uses the link's token up, purges every target in
 * order (stopping at the first failure), deletes the account's other links
 * and then the user. On failure the account stays, and a fresh token lets
 * the reader try again; every purge is idempotent.
 */
export async function confirmDeletion(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	token: unknown,
	now = Date.now(),
): Promise<DeletionOutcome> {
	const stores = readerStores(runtime.db);
	const consumed = await consumeToken(stores.tokens, token, now, "delete");
	if (!consumed.ok)
		return {
			kind: "refused",
			code: consumed.reason === "expired" ? "DELETE_LINK_EXPIRED" : "DELETE_LINK_INVALID",
		};
	const { doc } = consumed;
	if (!doc.userId) return { kind: "refused", code: "DELETE_LINK_INVALID" };
	const adapter = createKyselyAdapter(runtime.db);
	const user = await adapter.getUserById(doc.userId);
	if (!user) return { kind: "already-deleted", userId: doc.userId };
	const salt = await siteSalt(stores.state);
	// The address changed since the link was sent: the link no longer proves it.
	if (!(await linkMatchesAddress(doc, user.email, salt)))
		return { kind: "refused", code: "DELETE_LINK_INVALID" };
	// Checked again: the role may have changed since the link was sent.
	if (isStaff(user)) return { kind: "refused", code: "STAFF_ACCOUNT" };

	// Following the link proved the address, so every target gets it.
	const email = user.email.toLowerCase();
	const purge = await runPurges(runtime, config.purgeTargets, { userId: user.id, email });
	if (!purge.ok) {
		const retryToken = await issueToken(
			stores.tokens,
			{ email, userId: user.id, next: null, salt },
			now,
			"delete",
		);
		return { kind: "failed", userId: user.id, email: user.email, purge, retryToken };
	}
	// Before the user goes: its other sign-in and deletion links, and links
	// sent to its address before the account existed, which would otherwise
	// create it again. Should this fail, the account stays and the reader
	// asks for a new link.
	await deleteAccountTokens(stores.tokens, {
		userId: user.id,
		emailHash: await addressHash(salt, email),
	});
	await adapter.deleteUser(user.id);
	if (await adapter.getUserById(user.id)) throw new Error(`User ${user.id} wasn't deleted`);
	return { kind: "deleted", userId: user.id, email: user.email, purge };
}
