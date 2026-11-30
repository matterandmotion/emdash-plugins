import { utf8 } from "./encoding.js";

/**
 * Compares two byte arrays in time that depends only on their length.
 *
 * Use this for signatures and tokens. `crypto.subtle.timingSafeEqual` exists only
 * in workerd and `node:crypto` can't be bundled into sandboxed plugins, so this
 * is the one implementation that works everywhere.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
	return diff === 0;
}

/** Constant-time comparison of two strings (compared as UTF-8 bytes). */
export function timingSafeEqualStrings(a: string, b: string): boolean {
	return timingSafeEqual(utf8(a), utf8(b));
}
