import { createHash, createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	fromHex,
	hmacMd5,
	hmacSha256,
	md5,
	sha256,
	timingSafeEqual,
	timingSafeEqualStrings,
	toBase32,
	toHex,
	utf8,
} from "../src/crypto/index.js";

const hex = (bytes: Uint8Array) => toHex(bytes);

describe("md5", () => {
	it("matches the RFC 1321 test suite", () => {
		const vectors: Array<[string, string]> = [
			["", "d41d8cd98f00b204e9800998ecf8427e"],
			["a", "0cc175b9c0f1b6a831c399e269772661"],
			["abc", "900150983cd24fb0d6963f7d28e17f72"],
			["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
			["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
			[
				"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
				"d174ab98d277d9f5a5611c2c9f419d9f",
			],
			[
				"12345678901234567890123456789012345678901234567890123456789012345678901234567890",
				"57edf4a22be3c955ac49da2e2107b67a",
			],
		];
		for (const [input, expected] of vectors) expect(hex(md5(utf8(input)))).toBe(expected);
	});

	it("matches node:crypto across block boundaries and random inputs", () => {
		const lengths = [...Array.from({ length: 200 }, (_, i) => i), 1023, 1024, 1025, 65_537];
		for (const length of lengths) {
			const input = randomBytes(length);
			expect(hex(md5(input))).toBe(createHash("md5").update(input).digest("hex"));
		}
	});
});

describe("hmacMd5", () => {
	it("matches the RFC 2104 vectors", () => {
		expect(hex(hmacMd5(new Uint8Array(16).fill(0x0b), "Hi There"))).toBe(
			"9294727a3638bb1c13f48ef8158bfc9d",
		);
		expect(hex(hmacMd5("Jefe", "what do ya want for nothing?"))).toBe(
			"750c783e6ab0b503eaa86e310a5db738",
		);
		expect(hex(hmacMd5(new Uint8Array(16).fill(0xaa), new Uint8Array(50).fill(0xdd)))).toBe(
			"56be34521d144c88dbb8c733f0e8b3f6",
		);
	});

	it("matches node:crypto for short, block-sized and long keys", () => {
		for (const keyLength of [0, 1, 16, 63, 64, 65, 200]) {
			const key = randomBytes(keyLength);
			const message = randomBytes(300);
			expect(hex(hmacMd5(key, message))).toBe(createHmac("md5", key).update(message).digest("hex"));
		}
	});
});

describe("hmacSha256 and sha256", () => {
	it("matches RFC 4231 test case 2", async () => {
		expect(hex(await hmacSha256("Jefe", "what do ya want for nothing?"))).toBe(
			"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
		);
	});

	it("matches node:crypto", async () => {
		const key = randomBytes(40);
		const message = randomBytes(1000);
		expect(hex(await hmacSha256(key, message))).toBe(
			createHmac("sha256", key).update(message).digest("hex"),
		);
		expect(hex(await sha256(message))).toBe(createHash("sha256").update(message).digest("hex"));
	});
});

describe("timingSafeEqual", () => {
	it("compares bytes and strings", () => {
		expect(timingSafeEqual(utf8("abc"), utf8("abc"))).toBe(true);
		expect(timingSafeEqual(utf8("abc"), utf8("abd"))).toBe(false);
		expect(timingSafeEqual(utf8("abc"), utf8("abcd"))).toBe(false);
		expect(timingSafeEqual(new Uint8Array(), new Uint8Array())).toBe(true);
		expect(timingSafeEqualStrings("whsec_1", "whsec_1")).toBe(true);
		expect(timingSafeEqualStrings("whsec_1", "whsec_2")).toBe(false);
	});
});

describe("encoding", () => {
	it("round-trips hex and rejects bad input", () => {
		const bytes = randomBytes(64);
		expect(toHex(fromHex(toHex(bytes)))).toBe(toHex(bytes));
		expect(toHex(fromHex("DEADbeef"))).toBe("deadbeef");
		expect(() => fromHex("abc")).toThrow();
		expect(() => fromHex("zz")).toThrow();
	});

	it("encodes base32 per RFC 4648 (lowercase, unpadded)", () => {
		const vectors: Array<[string, string]> = [
			["", ""],
			["f", "my"],
			["fo", "mzxq"],
			["foo", "mzxw6"],
			["foob", "mzxw6yq"],
			["fooba", "mzxw6ytb"],
			["foobar", "mzxw6ytboi"],
		];
		for (const [input, expected] of vectors) expect(toBase32(utf8(input))).toBe(expected);
	});
});
