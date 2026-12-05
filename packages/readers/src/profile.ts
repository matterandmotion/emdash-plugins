/**
 * The reader's display name on the account page: `POST /account/name` sets,
 * changes or (with an empty field) removes it. It's the public name EmDash's
 * comment form posts under, so a reader without one can't comment with the
 * stock form (P76).
 *
 * The name is written through EmDash's own auth adapter (`updateUser`), the
 * same adapter that creates the account. Staff accounts are left alone: an
 * administrator names them in the admin.
 */
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import type { APIContext } from "astro";
import { type AccountUser, isStaff, withinAccountLimit } from "./account.js";
import { DISPLAY_NAME_ANCHOR, parseDisplayName } from "./display-name.js";
import { isSameOrigin } from "./handlers.js";
import type { ErrorCode } from "./messages.js";
import { configFromEmDash, PATHS, type RuntimeConfig, safeLocalPath } from "./options.js";
import { fullRuntime, type ReadersRuntime, readerStores, readFields } from "./server.js";

export type NameChange =
	| { ok: true; name: string | null; changed: boolean }
	| { ok: false; code: ErrorCode; retryAfter?: number };

/**
 * Sets the reader's display name to `input` (checked by `parseDisplayName`;
 * empty removes it). An unchanged name writes nothing and isn't counted;
 * changes are limited per account (`rateLimits.nameChangesPerAccount`).
 */
export async function changeDisplayName(
	runtime: ReadersRuntime,
	config: RuntimeConfig,
	user: Pick<AccountUser, "id" | "role">,
	input: unknown,
	now = Date.now(),
): Promise<NameChange> {
	if (isStaff(user)) return { ok: false, code: "NAME_STAFF" };
	// A form always sends the field; a missing one is a broken request, not "remove".
	if (typeof input !== "string") return { ok: false, code: "NAME_INVALID_CHARACTERS" };
	const parsed = parseDisplayName(input);
	if (!parsed.ok) return parsed;
	const adapter = createKyselyAdapter(runtime.db);
	const current = await adapter.getUserById(user.id);
	if (!current) return { ok: false, code: "NAME_FAILED" };
	// Checked on the stored account too: the role may have changed since the page loaded.
	if (isStaff(current)) return { ok: false, code: "NAME_STAFF" };
	if ((current.name ?? null) === parsed.name)
		return { ok: true, name: parsed.name, changed: false };
	const limit = await withinAccountLimit(
		readerStores(runtime.db),
		"name",
		user.id,
		config.rateLimits.nameChangesPerAccount,
		now,
	);
	if (!limit.ok) return { ok: false, code: "NAME_RATE_LIMITED", retryAfter: limit.retryAfter };
	await adapter.updateUser(user.id, { name: parsed.name });
	return { ok: true, name: parsed.name, changed: true };
}

const NO_STORE = { "cache-control": "private, no-store" };

function redirect(location: string, extra: Record<string, string> = {}): Response {
	return new Response(null, { status: 303, headers: { location, ...NO_STORE, ...extra } });
}

type Context = Pick<APIContext, "request" | "locals" | "url">;

/**
 * `POST /account/name` (a form on the account page): `{ name, next? }`.
 * Comes back to the account page's display-name section with `?name=saved`,
 * `?name=removed` or `?error=<code>`, or goes on to `next` (a local path, such
 * as the page with the comment form) once the name is saved.
 */
export async function handleDisplayName(context: Context): Promise<Response> {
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
	const fields = await readFields(request);
	const next = safeLocalPath(fields.next, "") || null;
	const back = (params: Record<string, string>, extra: Record<string, string> = {}) => {
		const query = new URLSearchParams(params);
		if (next) query.set("next", next);
		return redirect(`${PATHS.account}?${query}#${DISPLAY_NAME_ANCHOR}`, extra);
	};
	if (!runtime) return back({ error: "NAME_FAILED" });
	try {
		const result = await changeDisplayName(
			runtime,
			configFromEmDash(runtime.config),
			// isStaff() treats a missing role as staff, so nothing slips through.
			{ id: user.id, role: user.role as number },
			fields.name,
		);
		if (!result.ok)
			return back(
				{ error: result.code },
				result.retryAfter ? { "retry-after": String(result.retryAfter) } : {},
			);
		if (next && result.name) return redirect(next);
		return back({ name: result.name ? "saved" : "removed" });
	} catch (error) {
		console.error("[emdash-readers] saving the display name failed:", error);
		return back({ error: "NAME_FAILED" });
	}
}
