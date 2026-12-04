/**
 * Email-link tokens: sign-in links and account-deletion links. The email link
 * carries a random token; storage keeps only its SHA-256 hash (as the
 * document ID), so a leaked database can't sign anyone in or delete anyone.
 * A token works once and expires after 15 minutes.
 *
 * The two kinds share one collection but not one ID space: a deletion
 * token's ID is `delete:<hash>`, so a sign-in token can never confirm a
 * deletion and a deletion token can never sign anyone in.
 */
import { sha256, type TypedStore, toHex } from "@matterandmotion/emdash-plugin-toolkit";
import { DELETE_TOKEN_TTL_MS, TOKEN_TTL_MS } from "./options.js";

/** What a token is for. */
export type TokenPurpose = "sign-in" | "delete";

const TTL: Record<TokenPurpose, number> = {
	"sign-in": TOKEN_TTL_MS,
	delete: DELETE_TOKEN_TTL_MS,
};

export interface TokenDoc {
	/** The address the link was sent to (lowercase). */
	email: string;
	/** The account the link signs in to, or null when the link creates one. */
	userId: string | null;
	/** A local path to open after signing in. */
	next: string | null;
	createdAt: number;
	expiresAt: number;
	/** Absent on sign-in tokens. */
	purpose?: TokenPurpose;
}

/** The storage collections this provider declares (auth-provider storage, namespace `auth:readers`). */
export const STORAGE = {
	tokens: { indexes: ["expiresAt"] },
	limits: { indexes: ["expiresAt"] },
	state: { indexes: [] },
} satisfies Record<string, { indexes: Array<string | string[]> }>;

/** Token storage: the toolkit's typed store plus versioned reads and conditional deletes. */
export interface TokenStore extends TypedStore<TokenDoc> {
	getVersioned(id: string): Promise<{ value: TokenDoc; revision: string } | null>;
	compareAndDelete(id: string, expectedRevision: string): Promise<{ applied: boolean }>;
}

const TOKEN_BYTES = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A new random token (256 bits, base64url). */
export function newToken(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

/** Whether a string looks like one of our tokens (cheap check before hashing). */
export function isTokenShaped(value: unknown): value is string {
	return typeof value === "string" && TOKEN_RE.test(value);
}

/** The hex SHA-256 of a token. */
export async function hashToken(token: string): Promise<string> {
	return toHex(await sha256(token));
}

/** The storage ID of a token: its hash, prefixed for deletion tokens. */
export async function tokenId(token: string, purpose: TokenPurpose = "sign-in"): Promise<string> {
	const hash = await hashToken(token);
	return purpose === "sign-in" ? hash : `${purpose}:${hash}`;
}

export function isExpired(doc: Pick<TokenDoc, "expiresAt">, now = Date.now()): boolean {
	return doc.expiresAt <= now;
}

/** Stores a new token for `email` and returns the token to put in the link. */
export async function issueToken(
	store: TokenStore,
	input: { email: string; userId: string | null; next: string | null },
	now = Date.now(),
	purpose: TokenPurpose = "sign-in",
): Promise<string> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const token = newToken();
		const doc: TokenDoc = {
			email: input.email,
			userId: input.userId,
			next: input.next,
			createdAt: now,
			expiresAt: now + TTL[purpose],
		};
		if (purpose !== "sign-in") doc.purpose = purpose;
		const created = await store.compareAndSet(await tokenId(token, purpose), null, doc);
		if (created.applied) return token;
	}
	throw new Error(`Could not store a ${purpose} token`);
}

/** The token's document if it exists and hasn't expired, without using it up. */
export async function peekToken(
	store: TokenStore,
	token: unknown,
	purpose: TokenPurpose = "sign-in",
	now = Date.now(),
): Promise<TokenDoc | null> {
	if (!isTokenShaped(token)) return null;
	const doc = await store.get(await tokenId(token, purpose));
	return doc && !isExpired(doc, now) ? doc : null;
}

export type ConsumeResult =
	| { ok: true; doc: TokenDoc }
	| { ok: false; reason: "invalid" | "expired" };

/**
 * Uses a token up: it's deleted whether or not it has expired, and only one
 * of two concurrent requests with the same token gets it.
 */
export async function consumeToken(
	store: TokenStore,
	token: unknown,
	now = Date.now(),
	purpose: TokenPurpose = "sign-in",
): Promise<ConsumeResult> {
	if (!isTokenShaped(token)) return { ok: false, reason: "invalid" };
	const id = await tokenId(token, purpose);
	const found = await store.getVersioned(id);
	if (!found) return { ok: false, reason: "invalid" };
	const deleted = await store.compareAndDelete(id, found.revision);
	if (!deleted.applied) return { ok: false, reason: "invalid" };
	if (isExpired(found.value, now)) return { ok: false, reason: "expired" };
	return { ok: true, doc: found.value };
}
