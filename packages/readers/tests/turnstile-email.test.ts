import { describe, expect, it } from "vitest";
import { buildSignInEmail } from "../src/email.js";
import { errorMessage } from "../src/messages.js";
import { SITEVERIFY_URL, verifyTurnstile } from "../src/turnstile.js";

/** Records calls and answers like siteverify. */
function fakeSiteverify(answer: { status?: number; body?: unknown } | Error) {
	const calls: Array<{ url: string; body: URLSearchParams }> = [];
	const fetchFn = async (url: string, init?: RequestInit) => {
		calls.push({ url, body: new URLSearchParams(String(init?.body)) });
		if (answer instanceof Error) throw answer;
		return new Response(JSON.stringify(answer.body ?? {}), {
			status: answer.status ?? 200,
			headers: { "content-type": "application/json" },
		});
	};
	return { calls, fetchFn };
}

describe("Turnstile", () => {
	const secret = "1x0000000000000000000000000000000AA";

	it("posts the secret, token and client IP to siteverify", async () => {
		const { calls, fetchFn } = fakeSiteverify({ body: { success: true, "error-codes": [] } });
		const result = await verifyTurnstile(fetchFn, {
			secret,
			token: "XXXX.DUMMY.TOKEN.XXXX",
			remoteIp: "203.0.113.4",
		});
		expect(result).toEqual({ ok: true, codes: [] });
		expect(calls[0]?.url).toBe(SITEVERIFY_URL);
		expect(Object.fromEntries(calls[0]?.body ?? [])).toEqual({
			secret,
			response: "XXXX.DUMMY.TOKEN.XXXX",
			remoteip: "203.0.113.4",
		});
	});

	it("reports failures with their codes", async () => {
		const { fetchFn } = fakeSiteverify({
			body: { success: false, "error-codes": ["timeout-or-duplicate"] },
		});
		expect(await verifyTurnstile(fetchFn, { secret, token: "t" })).toEqual({
			ok: false,
			codes: ["timeout-or-duplicate"],
		});
	});

	it("fails closed when siteverify is down or answers oddly", async () => {
		expect(
			await verifyTurnstile(fakeSiteverify(new Error("offline")).fetchFn, { secret, token: "t" }),
		).toEqual({ ok: false, codes: ["siteverify-unavailable"] });
		expect(
			await verifyTurnstile(fakeSiteverify({ status: 500, body: {} }).fetchFn, {
				secret,
				token: "t",
			}),
		).toEqual({ ok: false, codes: ["siteverify-unavailable"] });
		expect(
			await verifyTurnstile(fakeSiteverify({ body: { success: "yes" } }).fetchFn, {
				secret,
				token: "t",
			}),
		).toEqual({ ok: false, codes: [] });
	});

	it("doesn't call siteverify without a usable token", async () => {
		const { calls, fetchFn } = fakeSiteverify({ body: { success: true } });
		expect((await verifyTurnstile(fetchFn, { secret, token: "" })).codes).toEqual([
			"missing-input-response",
		]);
		expect((await verifyTurnstile(fetchFn, { secret, token: "x".repeat(2049) })).ok).toBe(false);
		expect(calls).toHaveLength(0);
	});
});

describe("sign-in email", () => {
	it("words new accounts and sign-ins differently", () => {
		const link = "https://site.test/sign-in?token=abc";
		const fresh = buildSignInEmail({
			to: "a@example.test",
			link,
			siteName: "Site",
			newAccount: true,
		});
		const again = buildSignInEmail({
			to: "a@example.test",
			link,
			siteName: "Site",
			newAccount: false,
		});
		expect(fresh.subject).toBe("Confirm your email for Site");
		expect(again.subject).toBe("Sign in to Site");
		for (const mail of [fresh, again]) {
			expect(mail.to).toBe("a@example.test");
			expect(mail.text).toContain(link);
			expect(mail.text).toContain("expires in 15 minutes");
			expect(mail.html).toContain('href="https://site.test/sign-in?token=abc"');
		}
	});

	it("escapes the site name in HTML", () => {
		const mail = buildSignInEmail({
			to: "a@example.test",
			link: "https://site.test/sign-in?token=a&b",
			siteName: `<script>"x"</script>`,
			newAccount: false,
		});
		expect(mail.html).not.toContain("<script>");
		expect(mail.html).toContain("token=a&amp;b");
	});

	it("explains known error codes only", () => {
		expect(errorMessage("RATE_LIMITED")).toMatch(/Too many/);
		expect(errorMessage("toString")).toBeNull();
		expect(errorMessage("<b>")).toBeNull();
		expect(errorMessage(null)).toBeNull();
	});
});
