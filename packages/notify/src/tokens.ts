import {
	hmacSha256,
	sha256,
	timingSafeEqualStrings,
	toBase32,
	toHex,
} from "@matterandmotion/emdash-plugin-toolkit";

/**
 * Links in emails carry a token `<subscriptionId>.<signature>`. The signature
 * is an HMAC under a random key the plugin creates once and keeps in KV, so
 * nothing secret is stored per subscription and unsubscribe links keep working
 * forever (the law in many places requires that).
 */

const LINK_KEY = "state:link-key";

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
	const existing = await kv.get<string>(LINK_KEY);
	if (typeof existing === "string" && existing.length >= 32) return existing;
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const created = toHex(bytes);
	const result = await kv.compareAndSet(LINK_KEY, null, created);
	if (result.applied) return created;
	// Another request created it first.
	const winner = await kv.get<string>(LINK_KEY);
	if (typeof winner !== "string") throw new Error("Couldn't read the link-signing key");
	return winner;
}

/** A stable ID for one (email, scope) pair, so subscribing twice finds the same document. */
export async function subscriptionId(email: string, scope: string): Promise<string> {
	return toHex(await sha256(`${email}\n${scope}`)).slice(0, 32);
}

async function signature(key: string, id: string): Promise<string> {
	return toBase32(await hmacSha256(key, `token:${id}`))
		.slice(0, 26)
		.toLowerCase();
}

export async function signToken(key: string, id: string): Promise<string> {
	return `${id}.${await signature(key, id)}`;
}

/** The subscription ID a token names, or null when the token is malformed or forged. */
export async function verifyToken(key: string, token: unknown): Promise<string | null> {
	if (typeof token !== "string" || token.length > 100) return null;
	const [id, given, ...rest] = token.trim().split(".");
	if (!id || !given || rest.length > 0 || !/^[0-9a-f]{32}$/.test(id)) return null;
	return timingSafeEqualStrings(given.toLowerCase(), await signature(key, id)) ? id : null;
}

/** A keyed hash of an IP address, for rate limits that never store the address. */
export async function hashIp(key: string, ip: string): Promise<string> {
	return toHex(await hmacSha256(key, `ip:${ip}`)).slice(0, 32);
}

/** Normalizes an email address, or returns null if it isn't one. */
export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const email = value.trim().toLowerCase();
	if (
		email.length > 254 ||
		!/^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z0-9-]{2,}$/.test(email)
	) {
		return null;
	}
	return email;
}

/** `j•••@example.com`, for pages that show which address a link belongs to. */
export function maskEmail(email: string): string {
	const at = email.lastIndexOf("@");
	if (at < 1) return "•••";
	return `${email[0]}•••${email.slice(at)}`;
}
