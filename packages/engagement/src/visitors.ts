import { hmacSha256, toHex } from "@matterandmotion/emdash-plugin-toolkit";

/**
 * Anonymous visitors. A visitor is a hash of IP address and user agent under a
 * salt that changes every day (UTC) and is then discarded, so a hash can't be
 * linked to the same person on another day or reversed into an address. No
 * cookies, nothing stored in the browser by the server.
 */

const SALT_KEY = "state:salt";

interface DailySalt {
	day: string;
	salt: string;
}

export interface SaltStore {
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean }>;
}

export function utcDay(now: Date): string {
	return now.toISOString().slice(0, 10);
}

function randomHex(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return toHex(bytes);
}

/** Today's salt, replacing yesterday's on first use. */
export async function dailySalt(kv: SaltStore, now: Date): Promise<string> {
	const today = utcDay(now);
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await kv.getVersioned<DailySalt>(SALT_KEY);
		if (current?.value?.day === today) return current.value.salt;
		const next: DailySalt = { day: today, salt: randomHex() };
		const result = await kv.compareAndSet(SALT_KEY, current?.revision ?? null, next);
		if (result.applied) return next.salt;
	}
	throw new Error("Couldn't rotate the visitor salt");
}

export async function visitorHash(
	salt: string,
	ip: string | null,
	userAgent: string | null,
): Promise<string> {
	return toHex(await hmacSha256(salt, `${ip ?? ""}\n${userAgent ?? ""}`)).slice(0, 32);
}

const BOTS =
	/bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|python-requests|curl|wget|httpclient|go-http-client|java\/|okhttp|scrapy/i;

/** Crawlers, link previews and scripts (and requests with no user agent) aren't counted. */
export function isBot(userAgent: string | null | undefined): boolean {
	return !userAgent || BOTS.test(userAgent);
}
