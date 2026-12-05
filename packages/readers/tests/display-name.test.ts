import { describe, expect, it } from "vitest";
import { fetchSignedInUser, ME_PATH } from "../src/browser.js";
import {
	DISPLAY_NAME_MAX_LENGTH,
	displayNameUrl,
	needsDisplayName,
	parseDisplayName,
} from "../src/display-name.js";

const ok = (name: string | null) => ({ ok: true, name });
const fail = (code: string) => ({ ok: false, code });

describe("parseDisplayName", () => {
	it("trims and collapses inner whitespace", () => {
		expect(parseDisplayName("  Ada   Lovelace ")).toEqual(ok("Ada Lovelace"));
		// Any run of spaces (no-break, ideographic, en spaces) becomes one plain space.
		expect(parseDisplayName("Ada\u00a0\u3000\u2002Lovelace")).toEqual(ok("Ada Lovelace"));
		// Surrounding line breaks are trimmed away, like stray whitespace.
		expect(parseDisplayName("\n Ada \r\n")).toEqual(ok("Ada"));
	});

	it("treats empty, blank or missing as no name", () => {
		for (const input of ["", "   ", "\u3000", undefined, null]) {
			expect(parseDisplayName(input)).toEqual(ok(null));
		}
	});

	it("keeps names in any script, with emoji and joiners", () => {
		for (const name of [
			"Zoë",
			"李小龍",
			"محمد",
			"Ольга",
			"ナナ🌸",
			"👩\u200d💻 Dev",
			"ميرزا\u200cي", // zero-width non-joiner, as Persian spelling uses it
			"🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} fan", // a subdivision flag (tag characters)
			"O'Brien-Smith, Jr.",
			"@handle",
			"Me @ home",
		]) {
			expect(parseDisplayName(name)).toEqual(ok(name));
		}
		// Composed to NFC: "e" + combining acute becomes "é".
		expect(parseDisplayName("Rene\u0301")).toEqual(ok("René"));
	});

	it("allows 50 characters, counted as code points", () => {
		expect(parseDisplayName("a".repeat(DISPLAY_NAME_MAX_LENGTH))).toEqual(ok("a".repeat(50)));
		expect(parseDisplayName("a".repeat(51))).toEqual(fail("NAME_TOO_LONG"));
		// 50 emoji are 100 UTF-16 units: the most EmDash's comments API takes.
		const emoji = "😀".repeat(50);
		expect(parseDisplayName(emoji)).toEqual(ok(emoji));
		expect(parseDisplayName("😀".repeat(51))).toEqual(fail("NAME_TOO_LONG"));
		// Collapsing comes first: 40 + spaces + 9 fits.
		expect(parseDisplayName(`${"a".repeat(40)}          ${"b".repeat(9)}`)).toMatchObject({
			ok: true,
		});
		expect(parseDisplayName("a".repeat(5000))).toEqual(fail("NAME_TOO_LONG"));
	});

	it("refuses control characters and line breaks inside the name", () => {
		for (const name of [
			"Ada\nLovelace",
			"Ada\r\nLovelace",
			"Ada\tLovelace",
			"Ada\u0000",
			"Ada\u0007bell",
			"Ada\u2028Lovelace", // line separator
			"Ada\u2029Lovelace", // paragraph separator
			"Ada\u0085Lovelace", // next line (C1 control)
			"Ada\ud800", // a lone surrogate
		]) {
			expect(parseDisplayName(name), JSON.stringify(name)).toEqual(fail("NAME_INVALID_CHARACTERS"));
		}
	});

	it("refuses invisible formatting that can disguise a name", () => {
		for (const name of [
			"Admin\u202e", // right-to-left override
			"\u2066Admin\u2069", // isolates
			"Ad\u200bmin", // zero-width space
			"Ad\u2060min", // word joiner
			"Ad\u00admin", // soft hyphen
			"Ad\ufeffa", // byte-order mark (trimmed at the ends, refused inside)
		]) {
			expect(parseDisplayName(name), JSON.stringify(name)).toEqual(fail("NAME_INVALID_CHARACTERS"));
		}
		// Joiners alone show nothing.
		expect(parseDisplayName("\u200d\u200d")).toEqual(fail("NAME_INVALID_CHARACTERS"));
	});

	it("refuses anything that looks like an email address", () => {
		for (const name of [
			"reader@example.com",
			"Ada (ada.lovelace@mail.example.org)",
			"ADA@EXAMPLE.ORG",
			"ada＠example．com", // full-width @ and dot
			"ada﹫example.com", // small commercial at
		]) {
			expect(parseDisplayName(name), name).toEqual(fail("NAME_LOOKS_LIKE_EMAIL"));
		}
	});

	it("refuses values that aren't text", () => {
		expect(parseDisplayName(42)).toEqual(fail("NAME_INVALID_CHARACTERS"));
		expect(parseDisplayName({ name: "x" })).toEqual(fail("NAME_INVALID_CHARACTERS"));
	});
});

describe("needsDisplayName", () => {
	it("is true only for a signed-in user without a usable name", () => {
		expect(needsDisplayName(null)).toBe(false);
		expect(needsDisplayName(undefined)).toBe(false);
		expect(needsDisplayName({ name: null })).toBe(true);
		expect(needsDisplayName({ name: "" })).toBe(true);
		expect(needsDisplayName({ name: "   " })).toBe(true);
		expect(needsDisplayName({})).toBe(true);
		expect(needsDisplayName({ name: "Ada" })).toBe(false);
	});
});

describe("displayNameUrl", () => {
	it("links to the account page's section, coming back to a local page", () => {
		expect(displayNameUrl()).toBe("/account#display-name");
		expect(displayNameUrl("/posts/hello#comments")).toBe(
			"/account?next=%2Fposts%2Fhello%23comments#display-name",
		);
		// Never another site.
		expect(displayNameUrl("https://evil.example/")).toBe("/account#display-name");
		expect(displayNameUrl("//evil.example/")).toBe("/account#display-name");
		expect(displayNameUrl("/\\evil.example")).toBe("/account#display-name");
	});
});

describe("fetchSignedInUser (browser)", () => {
	const answer =
		(status: number, body: unknown, seen: Array<{ url: string; init?: RequestInit }> = []) =>
		async (url: string | URL | Request, init?: RequestInit) => {
			seen.push({ url: String(url), ...(init ? { init } : {}) });
			return new Response(JSON.stringify(body), { status });
		};

	it("asks EmDash's auth/me with the session cookie", async () => {
		const seen: Array<{ url: string; init?: RequestInit }> = [];
		const user = await fetchSignedInUser({
			fetch: answer(
				200,
				{
					data: {
						id: "u1",
						email: "r@example.test",
						name: null,
						role: 10,
						isFirstLogin: true,
					},
				},
				seen,
			) as typeof fetch,
		});
		expect(user).toEqual({ id: "u1", email: "r@example.test", name: null, role: 10 });
		expect(needsDisplayName(user)).toBe(true);
		expect(seen[0]?.url).toBe(ME_PATH);
		expect(seen[0]?.init?.credentials).toBe("same-origin");
	});

	it("is null when nobody is signed in or the check fails", async () => {
		const anonymous = answer(401, {
			error: { code: "NOT_AUTHENTICATED", message: "Not authenticated" },
		});
		expect(await fetchSignedInUser({ fetch: anonymous as typeof fetch })).toBeNull();
		expect(
			await fetchSignedInUser({ fetch: answer(200, { data: {} }) as typeof fetch }),
		).toBeNull();
		const offline = (async () => {
			throw new TypeError("Failed to fetch");
		}) as typeof fetch;
		expect(await fetchSignedInUser({ fetch: offline })).toBeNull();
	});
});
