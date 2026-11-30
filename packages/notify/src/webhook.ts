import { hmacSha256, timingSafeEqualStrings, utf8 } from "@matterandmotion/emdash-plugin-toolkit";

/**
 * Resend signs webhooks with Svix: an HMAC-SHA256 over
 * `<svix-id>.<svix-timestamp>.<raw body>`, keyed with the base64 part of the
 * `whsec_…` secret, sent base64-encoded as `v1,<signature>` (several may be
 * listed, separated by spaces, while a secret rotates).
 */

const TOLERANCE_SECONDS = 5 * 60;

function base64ToBytes(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export interface SvixHeaders {
	id: string | undefined;
	timestamp: string | undefined;
	signature: string | undefined;
}

export async function verifySvixSignature(
	secret: string,
	headers: SvixHeaders,
	body: Uint8Array,
	nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
	const { id, timestamp, signature } = headers;
	if (!secret || !id || !timestamp || !signature) return false;
	const sentAt = Number(timestamp);
	if (!Number.isInteger(sentAt) || Math.abs(nowSeconds - sentAt) > TOLERANCE_SECONDS) return false;

	let key: Uint8Array;
	try {
		key = base64ToBytes(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret);
	} catch {
		return false;
	}
	const prefix = utf8(`${id}.${timestamp}.`);
	const signed = new Uint8Array(prefix.length + body.length);
	signed.set(prefix);
	signed.set(body, prefix.length);
	const expected = bytesToBase64(await hmacSha256(key, signed));

	return signature.split(" ").some((part) => {
		const [version, value] = part.split(",");
		return version === "v1" && value !== undefined && timingSafeEqualStrings(value, expected);
	});
}

export type DeliveryEvent =
	| { kind: "bounced"; emails: string[] }
	| { kind: "complained"; emails: string[] }
	| { kind: "ignored" };

/**
 * Reads a Resend event. Permanent bounces and spam complaints stop further
 * email to those addresses; temporary bounces and other events are ignored.
 */
export function readDeliveryEvent(payload: unknown): DeliveryEvent {
	if (typeof payload !== "object" || payload === null) return { kind: "ignored" };
	const { type, data } = payload as { type?: unknown; data?: unknown };
	const record = (typeof data === "object" && data !== null ? data : {}) as {
		to?: unknown;
		bounce?: { type?: unknown };
	};
	const emails = Array.isArray(record.to)
		? record.to.filter((value): value is string => typeof value === "string")
		: [];
	if (emails.length === 0) return { kind: "ignored" };
	if (type === "email.complained") return { kind: "complained", emails };
	if (type === "email.bounced") {
		const bounceType = typeof record.bounce?.type === "string" ? record.bounce.type : "";
		if (/^(temporary|transient)$/i.test(bounceType)) return { kind: "ignored" };
		return { kind: "bounced", emails };
	}
	return { kind: "ignored" };
}
