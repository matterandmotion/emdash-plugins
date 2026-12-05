/**
 * Display names: the public name shown next to a reader's comments.
 *
 * EmDash's comment form sends a signed-in user's `name` as the comment's
 * author name and shows no name field, and the comments API refuses an empty
 * one (P76), so a reader needs a name to comment. Readers choose it on the
 * sign-in confirm page (new accounts) or on the account page.
 *
 * This module has no server imports, so the browser helper can share it.
 */
import { PATHS, safeLocalPath } from "./options.js";

/** At most this many characters (Unicode code points). */
export const DISPLAY_NAME_MAX_LENGTH = 50;

/**
 * Refused before any other work: no form field needs more, and normalising
 * a huge string is wasted effort.
 */
const RAW_LIMIT = 1000;

export type DisplayNameError =
	| "NAME_TOO_LONG"
	| "NAME_INVALID_CHARACTERS"
	| "NAME_LOOKS_LIKE_EMAIL";

/** `name: null` means none was given (an empty or blank field). */
export type DisplayNameResult =
	| { ok: true; name: string | null }
	| { ok: false; code: DisplayNameError };

/**
 * Characters a name can't contain: control characters (line breaks and tabs
 * included), line and paragraph separators, lone surrogates, and invisible
 * format characters such as bidi overrides and zero-width spaces, which can
 * disguise a name. The zero-width (non-)joiner (needed in emoji sequences and
 * some scripts) and tag characters (subdivision flag emoji) stay allowed.
 */
const FORBIDDEN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const FORMAT = /\p{Cf}/u;
/** Zero-width non-joiner and joiner, and tag characters. */
function allowedFormat(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	return code === 0x200c || code === 0x200d || (code >= 0xe0020 && code <= 0xe007f);
}
/** At least one visible character: a name of joiners alone would look empty. */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
/** `local@domain.tld` anywhere in the name, after full-width `＠` and the like become `@`. */
const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/u;

/**
 * Checks and tidies a display name: trims it, collapses runs of whitespace
 * inside it to one space, and refuses control and invisible characters, more
 * than 50 characters and anything that looks like an email address (display
 * names are public, and a reader typing their address would publish it).
 *
 * Length counts code points, so a valid name is at most 100 UTF-16 units:
 * the most EmDash's comments API accepts for an author name.
 */
export function parseDisplayName(input: unknown): DisplayNameResult {
	if (input === undefined || input === null) return { ok: true, name: null };
	if (typeof input !== "string") return { ok: false, code: "NAME_INVALID_CHARACTERS" };
	if (input.length > RAW_LIMIT) return { ok: false, code: "NAME_TOO_LONG" };
	const trimmed = input.normalize("NFC").trim();
	if (trimmed === "") return { ok: true, name: null };
	for (const char of trimmed) {
		if (FORBIDDEN.test(char) || (FORMAT.test(char) && !allowedFormat(char)))
			return { ok: false, code: "NAME_INVALID_CHARACTERS" };
	}
	if (!VISIBLE.test(trimmed)) return { ok: false, code: "NAME_INVALID_CHARACTERS" };
	const name = trimmed.replace(/\s+/gu, " ");
	if ([...name].length > DISPLAY_NAME_MAX_LENGTH) return { ok: false, code: "NAME_TOO_LONG" };
	if (EMAIL_LIKE.test(name.normalize("NFKC"))) return { ok: false, code: "NAME_LOOKS_LIKE_EMAIL" };
	return { ok: true, name };
}

/**
 * Whether a signed-in user has no name to comment under: EmDash's stock
 * comment form would fail for them. False for anonymous visitors (`null`),
 * who get the form's own name field.
 */
export function needsDisplayName(user: { name?: string | null } | null | undefined): boolean {
	return Boolean(user) && !(typeof user?.name === "string" && user.name.trim() !== "");
}

/** The account page's display-name section. */
export const DISPLAY_NAME_ANCHOR = "display-name";

/**
 * A link to the account page's display-name section, coming back to `next`
 * (a local path, such as the page with the comment form) after saving.
 */
export function displayNameUrl(next?: string | null): string {
	const local = safeLocalPath(next, "");
	const query = local ? `?next=${encodeURIComponent(local)}` : "";
	return `${PATHS.account}${query}#${DISPLAY_NAME_ANCHOR}`;
}
