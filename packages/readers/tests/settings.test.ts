import { describe, expect, it } from "vitest";
import { configFromEmDash, resolveConfig, safeLocalPath } from "../src/options.js";
import {
	canSignUp,
	normalizeEmail,
	parseList,
	parseSettings,
	type ReaderSettings,
	readSettingsAnswer,
	settingsSchema,
} from "../src/settings.js";

const defaults = { signUp: "open" as const, allowedDomains: [] };

describe("sign-up policies", () => {
	const settings = (patch: Partial<ReaderSettings>): ReaderSettings => ({
		signUp: "open",
		allowedDomains: [],
		invitedEmails: [],
		turnstileSiteKey: null,
		signInEmailsPerHour: 100,
		...patch,
	});

	it("open: anyone", () => {
		expect(canSignUp("a@anywhere.test", settings({ signUp: "open" }))).toBe(true);
	});

	it("invite: only listed addresses", () => {
		const s = settings({ signUp: "invite", invitedEmails: ["friend@example.test"] });
		expect(canSignUp("friend@example.test", s)).toBe(true);
		expect(canSignUp("stranger@example.test", s)).toBe(false);
		expect(canSignUp("friend@example.test", settings({ signUp: "invite" }))).toBe(false);
	});

	it("domains: only exact allowed domains", () => {
		const s = settings({ signUp: "domains", allowedDomains: ["example.org"] });
		expect(canSignUp("a@example.org", s)).toBe(true);
		expect(canSignUp("a@mail.example.org", s)).toBe(false);
		expect(canSignUp("a@example.org.evil.test", s)).toBe(false);
		expect(canSignUp("a@other.test", s)).toBe(false);
	});
});

describe("settings", () => {
	it("fall back to the config until the form is saved", () => {
		const parsed = parseSettings([], { signUp: "invite", allowedDomains: ["example.org"] });
		expect(parsed).toEqual({
			signUp: "invite",
			allowedDomains: ["example.org"],
			invitedEmails: [],
			turnstileSiteKey: null,
			turnstileSecretKey: null,
			signInEmailsPerHour: 100,
		});
	});

	it("parse saved values", () => {
		const parsed = parseSettings(
			[
				{ key: "signUp", value: "domains" },
				{ key: "allowedDomains", value: "Example.org, @second.test\nnot a domain;third.test" },
				{ key: "invitedEmails", value: "A@Example.test\nnot-an-address, b@example.test" },
				{ key: "turnstileSiteKey", value: " 1x00000000000000000000AA " },
				{ key: "turnstileSecretKey", value: "1x0000000000000000000000000000000AA" },
			],
			defaults,
		);
		expect(parsed.signUp).toBe("domains");
		expect(parsed.allowedDomains).toEqual(["example.org", "second.test", "third.test"]);
		expect(parsed.invitedEmails).toEqual(["a@example.test", "b@example.test"]);
		expect(parsed.turnstileSiteKey).toBe("1x00000000000000000000AA");
		expect(parsed.turnstileSecretKey).toBe("1x0000000000000000000000000000000AA");
	});

	it("ignore an unknown policy and a half-configured Turnstile", () => {
		const parsed = parseSettings(
			[
				{ key: "signUp", value: "everyone" },
				{ key: "turnstileSiteKey", value: "1x00000000000000000000AA" },
				{ key: "turnstileSecretKey", value: "" },
			],
			defaults,
		);
		expect(parsed.signUp).toBe("open");
		expect(parsed.turnstileSiteKey).toBeNull();
		expect(parsed.turnstileSecretKey).toBeNull();
	});

	it("have a form whose defaults follow the config", () => {
		const schema = settingsSchema({ signUp: "domains", allowedDomains: ["a.test", "b.test"] });
		expect(schema.signUp.default).toBe("domains");
		expect(schema.signUp.options.map((o) => o.value)).toEqual(["open", "invite", "domains"]);
		expect(schema.allowedDomains.default).toBe("a.test\nb.test");
		expect(schema.turnstileSecretKey.type).toBe("secret");
	});

	it("cap sign-in emails per hour at a saved whole number, else 100", () => {
		const cap = (value: unknown) =>
			parseSettings([{ key: "signInEmailsPerHour", value }], defaults).signInEmailsPerHour;
		expect(cap(25)).toBe(25);
		expect(cap("40")).toBe(40);
		expect(cap(12.9)).toBe(12);
		for (const bad of [0, -5, "", "lots", null, Number.NaN]) expect(cap(bad)).toBe(100);
		expect(cap(10_000_000)).toBe(100_000);
		const schema = settingsSchema(defaults);
		expect(schema.signInEmailsPerHour).toMatchObject({ type: "number", default: 100, min: 1 });
	});

	it("are checked when the plugin answers, and refused when odd", () => {
		const good = {
			signUp: "invite",
			allowedDomains: [],
			invitedEmails: ["a@example.test"],
			turnstileSiteKey: null,
			signInEmailsPerHour: 50,
		};
		expect(readSettingsAnswer(good)).toEqual(good);
		// An answer from before the cap existed gets the default.
		const { signInEmailsPerHour: _cap, ...older } = good;
		expect(readSettingsAnswer(older)?.signInEmailsPerHour).toBe(100);
		for (const bad of [
			null,
			"open",
			{ ...good, signUp: "everyone" },
			{ ...good, invitedEmails: "a@example.test" },
			{ ...good, allowedDomains: [1] },
			{ ...good, turnstileSiteKey: 5 },
		])
			expect(readSettingsAnswer(bad)).toBeNull();
	});

	it("split lists on commas, spaces and lines", () => {
		expect(parseList("a, b\nc;d  a")).toEqual(["a", "b", "c", "d"]);
		expect(parseList(undefined)).toEqual([]);
	});
});

describe("email addresses", () => {
	it("are trimmed and lowercased", () => {
		expect(normalizeEmail("  Reader@Example.TEST ")).toBe("reader@example.test");
	});

	it("must look like an address", () => {
		for (const bad of [
			"",
			"reader",
			"reader@",
			"@example.test",
			"a b@example.test",
			"a@b",
			42,
			null,
		]) {
			expect(normalizeEmail(bad)).toBeNull();
		}
		expect(normalizeEmail(`${"a".repeat(250)}@example.test`)).toBeNull();
	});
});

describe("config", () => {
	it("has defaults", () => {
		expect(resolveConfig({})).toEqual({
			pluginId: "mm-readers",
			signUp: "open",
			allowedDomains: [],
			rateLimits: {
				perEmail: { max: 3, windowSeconds: 900 },
				perIp: { max: 20, windowSeconds: 3600 },
				exportsPerAccount: { max: 5, windowSeconds: 3600 },
				deletionEmailsPerAccount: { max: 3, windowSeconds: 900 },
				nameChangesPerAccount: { max: 10, windowSeconds: 3600 },
			},
			afterSignIn: "/account",
			afterSignOut: "/",
			purgeTargets: [],
		});
	});

	it("keeps valid options and the purge targets", () => {
		const config = resolveConfig({
			signUp: "domains",
			allowedDomains: [" Example.ORG "],
			rateLimits: { perEmail: { max: 5, windowSeconds: 60 }, perIp: { max: -1 } },
			afterSignIn: "//elsewhere.example",
			purgeTargets: ["mm-payments", 3, "mm-bookmarks"],
		});
		expect(config.signUp).toBe("domains");
		expect(config.allowedDomains).toEqual(["example.org"]);
		expect(config.rateLimits.perEmail).toEqual({ max: 5, windowSeconds: 60 });
		expect(config.rateLimits.perIp).toEqual({ max: 20, windowSeconds: 3600 });
		expect(config.afterSignIn).toBe("/account");
		expect(config.purgeTargets).toEqual(["mm-payments", "mm-bookmarks"]);
	});

	it("is read from EmDash's auth providers", () => {
		const config = configFromEmDash({
			authProviders: [
				{ id: "other", config: { signUp: "invite" } },
				{ id: "readers", config: resolveConfig({ signUp: "invite" }) },
			],
		});
		expect(config.signUp).toBe("invite");
		expect(configFromEmDash(undefined).signUp).toBe("open");
	});

	it("only redirects to local paths", () => {
		expect(safeLocalPath("/account?x=1", "/")).toBe("/account?x=1");
		for (const bad of [
			"//evil.example",
			"https://evil.example",
			"/\\evil.example",
			"/\tx",
			"account",
			"",
			null,
		]) {
			expect(safeLocalPath(bad, "/fallback")).toBe("/fallback");
		}
	});
});
