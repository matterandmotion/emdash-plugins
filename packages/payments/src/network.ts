/**
 * Client networks for guest-checkout rate limits. Like EmDash core (since
 * 1.7.0) and `emdash-readers`, an IPv6 client counts as its /64 network,
 * because one client can send from any address in it. Limits are counted
 * under a keyed hash, so storage never holds an IP address.
 *
 * The IP comes from `routeCtx.requestMeta.ip`, which EmDash resolves from
 * headers it trusts (`CF-Connecting-IP` on Cloudflare, or the operator's
 * `trustedProxyHeaders`); it is null when there is none, and the
 * per-network limit is then skipped, as in core.
 */
import { hmacSha256, toHex } from "@matterandmotion/emdash-plugin-toolkit";

const IP = /^[\da-fA-F.:]+$/;

function parseIpv4(input: string): number[] | null {
	const parts = input.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		out.push(n);
	}
	return out;
}

/** Parses an IPv6 address into eight 16-bit groups, or null. */
export function parseIpv6(input: string): number[] | null {
	let ip = input.trim();
	if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
	const zone = ip.indexOf("%");
	if (zone !== -1) ip = ip.slice(0, zone);
	if (!ip.includes(":")) return null;
	// An embedded IPv4 address in the last 32 bits (::ffff:1.2.3.4).
	const lastColon = ip.lastIndexOf(":");
	const tail = ip.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = parseIpv4(tail);
		if (!v4) return null;
		const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
		const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
		ip = `${ip.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
	}
	const halves = ip.split("::");
	if (halves.length > 2) return null;
	const parse = (part: string) => (part === "" ? [] : part.split(":"));
	const head = parse(halves[0] ?? "");
	const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
	const missing = 8 - head.length - rest.length;
	if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
	const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
	const out: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
		out.push(Number.parseInt(group, 16));
	}
	return out.length === 8 ? out : null;
}

/**
 * The part of an IP address that identifies one client: an IPv6 address
 * becomes its /64 network, an IPv4-mapped IPv6 address its IPv4 address.
 * IPv4 addresses come back unchanged; anything else is null.
 */
export function clientNetwork(ip: unknown): string | null {
	if (typeof ip !== "string" || ip.length > 64 || !IP.test(ip.replace(/[[\]%]/g, ""))) {
		return null;
	}
	const groups = parseIpv6(ip);
	if (!groups) return parseIpv4(ip.trim()) ? ip.trim() : null;
	// IPv4-mapped (::ffff:a.b.c.d): the client is that IPv4 address.
	if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
		const hi = groups[6] ?? 0;
		const lo = groups[7] ?? 0;
		return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
	}
	return `${groups
		.slice(0, 4)
		.map((g) => g.toString(16))
		.join(":")}::/64`;
}

/** The client IP EmDash resolved for the request (`routeCtx.requestMeta.ip`), or null. */
export function requestIp(requestMeta: unknown): string | null {
	const ip = (requestMeta as { ip?: unknown } | null | undefined)?.ip;
	return typeof ip === "string" && ip.length <= 64 && IP.test(ip) ? ip : null;
}

/** A short keyed hash of a client network, for rate-limit keys. */
export async function networkHash(key: string, network: string): Promise<string> {
	return toHex(await hmacSha256(key, `guest-network:${network}`)).slice(0, 32);
}
