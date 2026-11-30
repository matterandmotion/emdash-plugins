import { toBytes } from "./encoding.js";
import { md5 } from "./md5.js";

/** Copies into a fresh ArrayBuffer-backed array, which WebCrypto's types require. */
function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return new Uint8Array(bytes);
}

/** SHA-256 digest via WebCrypto (available in workerd, Miniflare and Node ≥ 20). */
export async function sha256(data: Uint8Array | string): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", owned(toBytes(data))));
}

/** HMAC-SHA256 via WebCrypto. Stripe, Ko-fi-style and most modern webhooks use this. */
export async function hmacSha256(
	key: Uint8Array | string,
	message: Uint8Array | string,
): Promise<Uint8Array<ArrayBuffer>> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		owned(toBytes(key)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, owned(toBytes(message))));
}

const MD5_BLOCK_SIZE = 64;

/** HMAC-MD5 (RFC 2104) in plain JavaScript, for providers that still sign with it (Patreon). */
export function hmacMd5(key: Uint8Array | string, message: Uint8Array | string): Uint8Array {
	let keyBytes = toBytes(key);
	if (keyBytes.length > MD5_BLOCK_SIZE) keyBytes = md5(keyBytes);
	const messageBytes = toBytes(message);

	const inner = new Uint8Array(MD5_BLOCK_SIZE + messageBytes.length);
	const outer = new Uint8Array(MD5_BLOCK_SIZE + 16);
	for (let i = 0; i < MD5_BLOCK_SIZE; i++) {
		const k = keyBytes[i] ?? 0;
		inner[i] = k ^ 0x36;
		outer[i] = k ^ 0x5c;
	}
	inner.set(messageBytes, MD5_BLOCK_SIZE);
	outer.set(md5(inner), MD5_BLOCK_SIZE);
	return md5(outer);
}
