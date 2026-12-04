/**
 * `readerGuard()`: middleware for the site's `src/middleware.ts`. EmDash's own
 * middleware runs first and sets `locals.user` for sessions and bearer
 * tokens alike, so this sees every signed-in caller.
 *
 * Readers (any role below Contributor) are refused:
 * - the media API (`/_emdash/api/media*`): Subscribers hold `media:read`,
 *   which lists the whole library, images of unpublished entries included.
 *   Media files (`/_emdash/api/media/file/*`) stay open, as they are to
 *   everyone: pages embed them, and a file can only be fetched by its key;
 * - MCP (`/_emdash/api/mcp*`), which a reader's bearer token could use;
 * - the admin (`/_emdash/admin*`), where readers have nothing to do.
 */
import type { MiddlewareHandler } from "astro";
import { ROLE_CONTRIBUTOR } from "./options.js";

export interface ReaderGuardOptions {
	/** Callers below this role are blocked. Default 20 (Contributor). */
	minRole?: number;
	/** Extra path prefixes to block for readers, such as `/_emdash/api/comments/export`. */
	extraPaths?: string[];
}

type Area = "media" | "mcp" | "admin" | "extra";

/** Lowercases, decodes and collapses slashes, so `/_EmDash//api/%6Dedia` can't slip past. */
export function normalizePath(pathname: string): string {
	let path = pathname;
	for (let i = 0; i < 3; i++) {
		try {
			const decoded = decodeURIComponent(path);
			if (decoded === path) break;
			path = decoded;
		} catch {
			break;
		}
	}
	return path
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.toLowerCase();
}

function under(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Which protected area a path is in, or null. The EmDash paths may sit under
 * a base path (`/blog/_emdash/admin`).
 */
export function protectedArea(pathname: string, extraPaths: readonly string[] = []): Area | null {
	const path = normalizePath(pathname);
	const at = path.indexOf("/_emdash/");
	const emdash = at === -1 ? (path.endsWith("/_emdash") ? "/_emdash" : null) : path.slice(at);
	if (emdash) {
		if (under(emdash, "/_emdash/admin")) return "admin";
		if (under(emdash, "/_emdash/api/mcp")) return "mcp";
		if (under(emdash, "/_emdash/api/media")) {
			return under(emdash, "/_emdash/api/media/file") ? null : "media";
		}
	}
	for (const extra of extraPaths) {
		const prefix = normalizePath(extra).replace(/\/+$/, "");
		if (prefix && under(path, prefix)) return "extra";
	}
	return null;
}

/** Whether a caller with `role` is a reader (blocked from the protected areas). */
export function isReaderRole(role: unknown, minRole = ROLE_CONTRIBUTOR): boolean {
	return typeof role !== "number" || role < minRole;
}

export function readerGuard(options: ReaderGuardOptions = {}): MiddlewareHandler {
	const minRole = options.minRole ?? ROLE_CONTRIBUTOR;
	const extraPaths = options.extraPaths ?? [];
	return async (context, next) => {
		const user = (context.locals as { user?: { role?: unknown } | null }).user;
		if (!user) return next();
		const area = protectedArea(context.url.pathname, extraPaths);
		if (!area || !isReaderRole(user.role, minRole)) return next();
		const headers = {
			"cache-control": "private, no-store",
			"x-reader-guard": "blocked",
		};
		if (area === "admin") {
			return new Response("Reader accounts can't open the admin.", {
				status: 403,
				headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
			});
		}
		return Response.json(
			{
				success: false,
				error: { code: "READER_FORBIDDEN", message: "Reader accounts can't use this endpoint." },
			},
			{ status: 403, headers },
		);
	};
}
