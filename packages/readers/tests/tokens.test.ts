import { describe, expect, it } from "vitest";
import { TOKEN_TTL_MS } from "../src/options.js";
import {
	consumeToken,
	hashToken,
	isExpired,
	issueToken,
	isTokenShaped,
	newToken,
	type TokenDoc,
	type TokenStore,
} from "../src/tokens.js";
import { MemoryStore } from "./memory-store.js";

const store = () =>
	new MemoryStore<TokenDoc & Record<string, unknown>>() as unknown as TokenStore & MemoryStore;
const input = { email: "reader@example.test", userId: null, next: "/somewhere", salt: "test-salt" };

describe("tokens", () => {
	it("are 256-bit base64url strings, different every time", () => {
		const a = newToken();
		const b = newToken();
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(isTokenShaped(a)).toBe(true);
		expect(a).not.toBe(b);
		expect(isTokenShaped("short")).toBe(false);
		expect(isTokenShaped(`${a}!`)).toBe(false);
		expect(isTokenShaped(42)).toBe(false);
	});

	it("hash to hex SHA-256", async () => {
		// SHA-256("abc"), the FIPS 180-2 test vector.
		expect(await hashToken("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	it("store only the hash, with a 15-minute expiry", async () => {
		const s = store();
		const now = 1_000_000;
		const token = await issueToken(s, input, now);
		const [id, entry] = [...s.docs.entries()][0] ?? [];
		expect(id).toBe(await hashToken(token));
		expect(JSON.stringify(entry)).not.toContain(token);
		expect(entry?.value).toMatchObject({
			email: input.email,
			userId: null,
			next: "/somewhere",
			createdAt: now,
			expiresAt: now + TOKEN_TTL_MS,
		});
		expect(TOKEN_TTL_MS).toBe(15 * 60 * 1000);
	});

	it("work once", async () => {
		const s = store();
		const token = await issueToken(s, input);
		const first = await consumeToken(s, token);
		expect(first.ok && first.doc.email).toBe(input.email);
		expect(await consumeToken(s, token)).toEqual({ ok: false, reason: "invalid" });
		expect(s.docs.size).toBe(0);
	});

	it("only one of two concurrent uses wins", async () => {
		const s = store();
		const token = await issueToken(s, input);
		const results = await Promise.all([consumeToken(s, token), consumeToken(s, token)]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
	});

	it("expire after 15 minutes, and are deleted when tried", async () => {
		const s = store();
		const now = 5_000_000;
		const token = await issueToken(s, input, now);
		const justBefore = await issueToken(s, input, now);
		expect((await consumeToken(s, justBefore, now + TOKEN_TTL_MS - 1)).ok).toBe(true);
		expect(await consumeToken(s, token, now + TOKEN_TTL_MS)).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(s.docs.size).toBe(0);
		expect(isExpired({ expiresAt: 10 }, 9)).toBe(false);
		expect(isExpired({ expiresAt: 10 }, 10)).toBe(true);
	});

	it("reject unknown and malformed tokens without touching storage", async () => {
		const s = store();
		expect(await consumeToken(s, newToken())).toEqual({ ok: false, reason: "invalid" });
		expect(await consumeToken(s, "../../etc")).toEqual({ ok: false, reason: "invalid" });
		expect(await consumeToken(s, undefined)).toEqual({ ok: false, reason: "invalid" });
	});
});
