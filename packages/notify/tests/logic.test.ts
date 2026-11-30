import { utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { describe, expect, it } from "vitest";
import { type LimitDoc, withinLimit } from "../src/limits.js";
import { confirmationMessage, fillTemplate, notificationMessage } from "../src/messages.js";
import { isRecent } from "../src/notices.js";
import { isRetryable, wasAlreadySent } from "../src/resend.js";
import { describeScope, isAllowedScope, parseScope, scopesForEntry } from "../src/scopes.js";
import { DEFAULT_SETTINGS, parseSettings, sendingProblems } from "../src/settings.js";
import type { Store } from "../src/store.js";
import {
	hashIp,
	maskEmail,
	normalizeEmail,
	signToken,
	subscriptionId,
	verifyToken,
} from "../src/tokens.js";
import { readDeliveryEvent, verifySvixSignature } from "../src/webhook.js";

describe("settings", () => {
	it("defaults everything and reports what's missing", () => {
		const settings = parseSettings([]);
		expect(settings).toEqual(DEFAULT_SETTINGS);
		expect(sendingProblems(settings)).toHaveLength(3);
	});

	it("reads values and rejects unsafe pages", () => {
		const settings = parseSettings([
			{ key: "collections", value: "episodes, Bad Name, posts" },
			{ key: "recencyHours", value: "12" },
			{ key: "settings:confirmPath", value: "//evil.example/confirm" },
			{ key: "managePath", value: "https://example.com/manage" },
			{ key: "resendApiKey", value: " re_123 " },
			{ key: "fromAddress", value: "Site <news@example.com>" },
		]);
		expect(settings.collections).toEqual(["episodes", "posts"]);
		expect(settings.recencyHours).toBe(12);
		expect(settings.confirmPath).toBe("/subscribe/confirm");
		expect(settings.managePath).toBe("https://example.com/manage");
		expect(settings.resendApiKey).toBe("re_123");
		expect(sendingProblems(settings)).toEqual([]);
	});
});

describe("scopes", () => {
	it("parses and validates scopes", () => {
		expect(parseScope("all")).toEqual({ kind: "all" });
		expect(parseScope("collection:episodes")).toEqual({
			kind: "collection",
			collection: "episodes",
		});
		expect(parseScope("series:episodes:the-long-road")).toEqual({
			kind: "series",
			collection: "episodes",
			series: "the-long-road",
		});
		for (const bad of ["", "everything", "collection:", "series:episodes", "series:e:a:b", 7]) {
			expect(parseScope(bad)).toBeNull();
		}
	});

	it("only allows announced collections", () => {
		expect(isAllowedScope("all", [])).toBe(true);
		expect(isAllowedScope("collection:episodes", ["episodes"])).toBe(true);
		expect(isAllowedScope("series:pages:x", ["episodes"])).toBe(false);
	});

	it("lists every scope an entry notifies", () => {
		expect(scopesForEntry("episodes", "alpha")).toEqual([
			"all",
			"collection:episodes",
			"series:episodes:alpha",
		]);
		expect(scopesForEntry("posts", null)).toEqual(["all", "collection:posts"]);
		expect(describeScope("series:episodes:alpha")).toBe("new entries in alpha");
	});
});

describe("tokens and addresses", () => {
	const key = "0123456789abcdef0123456789abcdef";

	it("signs and verifies subscription tokens", async () => {
		const id = await subscriptionId("reader@example.com", "all");
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(await subscriptionId("reader@example.com", "all")).toBe(id);
		const token = await signToken(key, id);
		expect(await verifyToken(key, token)).toBe(id);
		expect(await verifyToken("another-key-another-key-another!!", token)).toBeNull();
		expect(await verifyToken(key, `${id}.aaaaaaaaaaaaaaaaaaaaaaaaaa`)).toBeNull();
		expect(await verifyToken(key, "nonsense")).toBeNull();
		expect(await verifyToken(key, 42)).toBeNull();
	});

	it("hashes IPs without exposing them", async () => {
		const hash = await hashIp(key, "203.0.113.7");
		expect(hash).toMatch(/^[0-9a-f]{32}$/);
		expect(hash).not.toContain("203");
	});

	it("normalizes and masks email addresses", () => {
		expect(normalizeEmail("  Reader@Example.COM ")).toBe("reader@example.com");
		for (const bad of ["", "no-at", "a@b", "a b@example.com", "<a@example.com>", 1]) {
			expect(normalizeEmail(bad)).toBeNull();
		}
		expect(maskEmail("reader@example.com")).toBe("r•••@example.com");
	});
});

describe("Resend webhooks", () => {
	// The example from the Svix docs; Resend's docs show the same signature.
	const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
	const headers = {
		id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
		timestamp: "1614265330",
		signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
	};
	const body = utf8('{"test": 2432232314}');

	it("accepts a valid signature, among several", async () => {
		expect(await verifySvixSignature(secret, headers, body, 1614265330)).toBe(true);
		const rotated = { ...headers, signature: `v1,bm9wZQ== ${headers.signature}` };
		expect(await verifySvixSignature(secret, rotated, body, 1614265330)).toBe(true);
	});

	it("rejects tampering, old timestamps and missing parts", async () => {
		expect(await verifySvixSignature(secret, headers, utf8('{"test": 1}'), 1614265330)).toBe(false);
		expect(await verifySvixSignature(secret, headers, body, 1614265330 + 600)).toBe(false);
		expect(await verifySvixSignature("", headers, body, 1614265330)).toBe(false);
		expect(
			await verifySvixSignature(secret, { ...headers, signature: undefined }, body, 1614265330),
		).toBe(false);
	});

	it("reads permanent bounces and complaints only", () => {
		const bounce = (type: string) => ({
			type: "email.bounced",
			data: { to: ["a@example.com"], bounce: { type } },
		});
		expect(readDeliveryEvent(bounce("Permanent"))).toEqual({
			kind: "bounced",
			emails: ["a@example.com"],
		});
		expect(readDeliveryEvent(bounce("Temporary"))).toEqual({ kind: "ignored" });
		expect(
			readDeliveryEvent({ type: "email.complained", data: { to: ["b@example.com"] } }),
		).toEqual({ kind: "complained", emails: ["b@example.com"] });
		expect(readDeliveryEvent({ type: "email.delivered", data: { to: ["c@example.com"] } })).toEqual(
			{
				kind: "ignored",
			},
		);
		expect(readDeliveryEvent(null)).toEqual({ kind: "ignored" });
	});
});

describe("messages", () => {
	it("fills subject templates", () => {
		expect(fillTemplate("{title} — {site}", { title: "Part 2", site: "Demo" })).toBe(
			"Part 2 — Demo",
		);
		expect(fillTemplate("{title} {unknown}", { title: "A" })).toBe("A {unknown}");
	});

	it("escapes HTML and always carries the manage link", () => {
		const message = notificationMessage({
			subject: "s",
			site: "Tom & Jerry",
			title: "<script>",
			url: "https://example.com/a?x=1&y=2",
			scopeLabel: "everything new",
			manageUrl: "https://example.com/manage?token=t",
		});
		expect(message.html).toContain("Tom &amp; Jerry");
		expect(message.html).toContain("&lt;script&gt;");
		expect(message.html).toContain('href="https://example.com/a?x=1&amp;y=2"');
		expect(message.html).toContain("https://example.com/manage?token=t");
		expect(message.text).toContain("https://example.com/manage?token=t");
		const confirm = confirmationMessage({
			site: "Demo",
			scopeLabel: "everything new",
			confirmUrl: "https://example.com/c?token=t",
		});
		expect(confirm.text).toContain("https://example.com/c?token=t");
	});
});

describe("sending rules", () => {
	it("announces only recent entries", () => {
		const now = Date.parse("2026-12-01T12:00:00Z");
		expect(isRecent("2026-12-01T00:00:00Z", now, 48)).toBe(true);
		expect(isRecent("2026-11-01T00:00:00Z", now, 48)).toBe(false);
		expect(isRecent(null, now, 48)).toBe(true);
	});

	it("retries only what can succeed later", () => {
		expect(isRetryable(429, "rate_limit_exceeded")).toBe(true);
		expect(isRetryable(503, "service_unavailable")).toBe(true);
		expect(isRetryable(409, "concurrent_idempotent_requests")).toBe(true);
		expect(isRetryable(409, "invalid_idempotent_request")).toBe(false);
		expect(isRetryable(403, "validation_error")).toBe(false);
		expect(
			wasAlreadySent({
				ok: false,
				retry: false,
				status: 409,
				name: "invalid_idempotent_request",
				error: "",
			}),
		).toBe(true);
	});

	it("rate-limits per hour", async () => {
		const docs = new Map<string, LimitDoc>();
		const store = {
			async updateIf(
				id: string,
				args: { delta?: Record<string, { inc: number } | { dec: number }> },
			) {
				const doc = docs.get(id);
				if (!doc) return { applied: false as const };
				const delta = args.delta?.count;
				doc.count += delta && "inc" in delta ? delta.inc : 0;
				return { applied: true as const, data: doc };
			},
			async compareAndSet(id: string, _rev: string | null, data: LimitDoc) {
				if (docs.has(id)) return { applied: false };
				docs.set(id, { ...data });
				return { applied: true };
			},
		} as unknown as Store<LimitDoc>;
		const now = Date.parse("2026-12-01T12:00:00Z");
		const results = [];
		for (let i = 0; i < 4; i++) results.push(await withinLimit(store, "ip:x", now, 3));
		expect(results).toEqual([true, true, true, false]);
		expect(await withinLimit(store, "ip:x", now + 60 * 60 * 1000, 3)).toBe(true);
	});
});
