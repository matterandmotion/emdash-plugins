/**
 * Rate limits for sending sign-in links: per email address, per client
 * network and for the whole site. The first two are counted under a salted
 * hash, so storage never holds an address or an IP. Like EmDash core (since
 * 1.7.0), an IPv6 client counts as its /64 network, because one client can
 * send from any address in it. A `+tag` doesn't make a new address for the
 * per-address count.
 *
 * Without a client IP (a Node site with no trusted proxy headers), only the
 * per-address limit and the site-wide cap apply; the cap is what stops a
 * script from making the site send endless email to made-up addresses.
 */
import {
	hmacSha256,
	type TypedStore,
	toHex,
	withinLimit,
} from "@matterandmotion/emdash-plugin-toolkit";
import type { RateLimitRule } from "./options.js";

export interface LimitDoc {
	count: number;
	expiresAt: number;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const IP_RE = /^[\da-fA-F.:]+$/;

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

/**
 * The part of an IP address that identifies one client: an IPv6 address
 * becomes its /64 network, an IPv4-mapped IPv6 address its IPv4 address.
 * IPv4 addresses (and anything unparseable) come back unchanged.
 */
export function clientNetwork(ip: string): string {
	const groups = parseIpv6(ip);
	if (!groups) return ip.trim();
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

/** Client-IP headers the operator trusts, as EmDash core reads them. */
export function trustedProxyHeaders(emdashConfig: unknown): string[] {
	const configured = (emdashConfig as { trustedProxyHeaders?: unknown })?.trustedProxyHeaders;
	let names: unknown[] = [];
	if (Array.isArray(configured)) names = configured;
	else {
		const env =
			typeof process !== "undefined" ? process.env?.EMDASH_TRUSTED_PROXY_HEADERS : undefined;
		if (env) names = env.split(",");
	}
	return names
		.filter((name): name is string => typeof name === "string")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name.length > 0 && HEADER_NAME_RE.test(name));
}

function firstIp(value: string | null, list: boolean): string | null {
	if (!value) return null;
	const candidate = (list ? value.split(",")[0] : value)?.trim();
	return candidate && IP_RE.test(candidate) ? candidate : null;
}

/**
 * The client's IP address, from headers EmDash core trusts: Cloudflare's
 * (only on Cloudflare, where the edge sets them), then the operator's trusted
 * proxy headers. Null when there's none; the per-network limit is then
 * skipped, as in core.
 */
export function clientIp(request: Request, trustedHeaders: readonly string[]): string | null {
	const cf = (request as unknown as { cf?: unknown }).cf;
	if (cf) {
		const fromCf =
			firstIp(request.headers.get("cf-connecting-ip"), false) ??
			firstIp(request.headers.get("x-forwarded-for"), true);
		if (fromCf) return fromCf;
	}
	for (const name of trustedHeaders) {
		const ip = firstIp(request.headers.get(name), name.endsWith("forwarded-for"));
		if (ip) return ip;
	}
	return null;
}

/** A short keyed hash: rate-limit documents never hold an address or an IP. */
export async function subjectHash(salt: string, value: string): Promise<string> {
	return toHex(await hmacSha256(salt, value)).slice(0, 32);
}

/**
 * The address a per-address limit counts: a `+tag` in the local part is
 * dropped, so `me+1@example.org` and `me+2@example.org` count as
 * `me@example.org`. Only the count uses it; the email goes to the exact
 * address. Expects a normalised (lowercase) address.
 */
export function rateLimitAddress(email: string): string {
	const at = email.lastIndexOf("@");
	if (at <= 0) return email;
	const local = email.slice(0, at);
	const plus = local.indexOf("+");
	return plus > 0 ? `${local.slice(0, plus)}${email.slice(at)}` : email;
}

export type LimitResult = { ok: true } | { ok: false; scope: "ip" | "email"; retryAfter: number };

function secondsLeft(windowMs: number, now: number): number {
	return Math.max(1, Math.ceil(((Math.floor(now / windowMs) + 1) * windowMs - now) / 1000));
}

/**
 * Counts one send against the client network (when known) and the address.
 * The network is checked first, so a client over its limit can't use up an
 * address's allowance.
 */
export async function checkSendLimits(
	store: TypedStore<LimitDoc>,
	input: {
		salt: string;
		email: string;
		network: string | null;
		rules: { perEmail: RateLimitRule; perIp: RateLimitRule };
	},
	now = Date.now(),
): Promise<LimitResult> {
	const retryAfter = (rule: RateLimitRule) => secondsLeft(rule.windowSeconds * 1000, now);
	if (input.network) {
		const rule = input.rules.perIp;
		const key = `ip:${await subjectHash(input.salt, input.network)}`;
		if (!(await withinLimit(store, key, rule.max, { now, windowMs: rule.windowSeconds * 1000 })))
			return { ok: false, scope: "ip", retryAfter: retryAfter(rule) };
	}
	const rule = input.rules.perEmail;
	const key = `email:${await subjectHash(input.salt, rateLimitAddress(input.email))}`;
	if (!(await withinLimit(store, key, rule.max, { now, windowMs: rule.windowSeconds * 1000 })))
		return { ok: false, scope: "email", retryAfter: retryAfter(rule) };
	return { ok: true };
}

// ---------------------------------------------------------------------------
// The site-wide cap on sign-in emails

/** The cap's window: an hour. */
export const SITE_WINDOW_MS = 60 * 60 * 1000;
const SITE_KEY = "site:sign-in-emails";

/**
 * Whether the site has already sent `max` sign-in emails this hour. Only
 * reads: a request is refused up front when the cap is reached, the same for
 * every address, and only emails actually sent are counted
 * (`countSiteEmail()`), so requests for addresses that get no email (refused
 * sign-ups, staff) can't use the cap up.
 */
export async function siteCapReached(
	store: TypedStore<LimitDoc>,
	max: number,
	now = Date.now(),
): Promise<{ reached: false } | { reached: true; retryAfter: number }> {
	const doc = await store.get(`${SITE_KEY}:${Math.floor(now / SITE_WINDOW_MS)}`);
	return (doc?.count ?? 0) >= max
		? { reached: true, retryAfter: secondsLeft(SITE_WINDOW_MS, now) }
		: { reached: false };
}

/**
 * Counts one sign-in email against the site's hourly cap, just before it's
 * sent. False when it would go over (requests that passed `siteCapReached()`
 * at the same moment): then the email isn't sent.
 */
export async function countSiteEmail(
	store: TypedStore<LimitDoc>,
	max: number,
	now = Date.now(),
): Promise<boolean> {
	return withinLimit(store, SITE_KEY, max, { now, windowMs: SITE_WINDOW_MS });
}

/**
 * Counts one action of `scope` (an export, a deletion email, a name change)
 * against an account, under a salted hash of its ID.
 */
export async function checkAccountLimit(
	store: TypedStore<LimitDoc>,
	input: { salt: string; scope: string; userId: string; rule: RateLimitRule },
	now = Date.now(),
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
	const key = `${input.scope}:${await subjectHash(input.salt, input.userId)}`;
	const windowMs = input.rule.windowSeconds * 1000;
	if (await withinLimit(store, key, input.rule.max, { now, windowMs })) return { ok: true };
	return { ok: false, retryAfter: secondsLeft(windowMs, now) };
}
