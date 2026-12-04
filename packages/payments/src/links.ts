/**
 * Linked emails: a reader proves another address they pay with (on Patreon,
 * or a checkout made without signing in) by opening a link sent to it.
 *
 * The link carries `<email key>.<expiry>.<signature>`. The signature is an
 * HMAC over the email key, the expiry and the requesting user's ID, under a
 * random key the plugin keeps in KV, so the link works only for the account
 * that asked for it, only until it expires, and names neither the user nor
 * the address.
 */
import {
	hmacSha256,
	sha256,
	timingSafeEqualStrings,
	toBase32,
	toHex,
} from "@matterandmotion/emdash-plugin-toolkit";

/** A linked address (`linked_emails` collection), keyed by `linkedEmailKey(email)`. */
export interface LinkedEmail {
	/** Normalised (trimmed, lowercased). */
	email: string;
	status: "pending" | "confirmed";
	/** The account the address belongs to, once confirmed. */
	userId: string | null;
	/** The account that last asked to link it. */
	requestedBy: string | null;
	requestedAt: string;
	confirmedAt: string | null;
	/** When an unconfirmed request is deleted; null once confirmed. */
	expiresAt: string | null;
}

/** How long a confirmation link works. */
export const LINK_TTL_MS = 24 * 60 * 60 * 1000;
/** Addresses (linked or waiting) one account may have. */
export const MAX_LINKED_EMAILS = 10;

const KEY_NAME = "state:link-key";
const EMAIL_KEY = /^[0-9a-f]{64}$/;

/** The SHA-256 (hex) of a normalised address: the document key. */
export async function linkedEmailKey(email: string): Promise<string> {
	return toHex(await sha256(email));
}

export interface KeyStore {
	get<T>(key: string): Promise<T | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean }>;
}

/** The site's link-signing key, created on first use. */
export async function linkKey(kv: KeyStore): Promise<string> {
	const existing = await kv.get<string>(KEY_NAME);
	if (typeof existing === "string" && existing.length >= 32) return existing;
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const created = toHex(bytes);
	const result = await kv.compareAndSet(KEY_NAME, null, created);
	if (result.applied) return created;
	// Another request created it first.
	const winner = await kv.get<string>(KEY_NAME);
	if (typeof winner !== "string") throw new Error("Couldn't read the link-signing key");
	return winner;
}

async function signature(
	key: string,
	emailKey: string,
	userId: string,
	expires: number,
): Promise<string> {
	return toBase32(await hmacSha256(key, `link-email:${emailKey}:${expires}:${userId}`)).slice(
		0,
		32,
	);
}

/** A confirmation token for `userId`, valid until `expiresAt` (ms). */
export async function signLinkToken(
	key: string,
	emailKey: string,
	userId: string,
	expiresAt: number,
): Promise<string> {
	const expires = Math.floor(expiresAt / 1000);
	return `${emailKey}.${expires}.${await signature(key, emailKey, userId, expires)}`;
}

export type LinkTokenCheck =
	| { ok: true; emailKey: string }
	/** Malformed, forged, or made for another account. */
	| { ok: false; error: "invalid-token" }
	| { ok: false; error: "expired" };

/** Checks a token for the signed-in `userId`. */
export async function verifyLinkToken(
	key: string,
	token: unknown,
	userId: string,
	now: number,
): Promise<LinkTokenCheck> {
	if (typeof token !== "string" || token.length > 200) return { ok: false, error: "invalid-token" };
	const [emailKey, expiresText, given, ...rest] = token.trim().split(".");
	if (
		!emailKey ||
		!expiresText ||
		!given ||
		rest.length > 0 ||
		!EMAIL_KEY.test(emailKey) ||
		!/^\d{1,12}$/.test(expiresText)
	) {
		return { ok: false, error: "invalid-token" };
	}
	const expires = Number(expiresText);
	const expected = await signature(key, emailKey, userId, expires);
	if (!timingSafeEqualStrings(given.toLowerCase(), expected)) {
		return { ok: false, error: "invalid-token" };
	}
	if (expires * 1000 <= now) return { ok: false, error: "expired" };
	return { ok: true, emailKey };
}

/** `url` with `token` added to its query. */
export function withToken(url: string, token: string): string {
	return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** The confirmation email. */
export function linkMessage(input: { site: string; email: string; url: string; hours: number }): {
	subject: string;
	text: string;
	html: string;
} {
	const subject = `Confirm your email address for ${input.site}`;
	const text = [
		`Someone signed in to ${input.site} asked to add ${input.email} to their account, so memberships paid with this address count there.`,
		"",
		`If that was you, open this link while signed in to that account (it works for ${input.hours} hours):`,
		input.url,
		"",
		"If it wasn't you, ignore this email. Nothing changes until the link is opened by the account that asked.",
	].join("\n");
	const site = escapeHtml(input.site);
	const html = [
		`<p>Someone signed in to ${site} asked to add <strong>${escapeHtml(input.email)}</strong> to their account, so memberships paid with this address count there.</p>`,
		`<p>If that was you, open this link while signed in to that account (it works for ${input.hours} hours):</p>`,
		`<p><a href="${escapeHtml(input.url)}">Confirm this address</a></p>`,
		"<p>If it wasn't you, ignore this email. Nothing changes until the link is opened by the account that asked.</p>",
	].join("\n");
	return { subject, text, html };
}
