import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import readers, { PATHS, VERSION } from "../src/index.js";
import { LAYOUT_MODULE, siteHasPage } from "../src/integration.js";
import { createPlugin } from "../src/plugin.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("readers()", () => {
	it("keeps VERSION in step with package.json", () => {
		expect(VERSION).toBe(pkg.version);
	});

	it("describes the plugin, the auth provider and the integration", () => {
		const reader = readers({ signUp: "invite", purgeTargets: ["mm-payments"] });
		expect(reader.plugin).toMatchObject({
			id: "mm-readers",
			format: "native",
			entrypoint: "@matterandmotion/emdash-readers/plugin",
		});
		expect(reader.plugin.options?.signUp).toBe("invite");
		expect(reader.authProvider).toMatchObject({
			id: "readers",
			publicRoutes: ["/_emdash/api/auth/readers/"],
			routes: [
				{
					pattern: "/_emdash/api/auth/readers/send",
					entrypoint: "@matterandmotion/emdash-readers/routes/send",
				},
				{
					pattern: "/_emdash/api/auth/readers/verify",
					entrypoint: "@matterandmotion/emdash-readers/routes/verify",
				},
			],
		});
		expect(Object.keys(reader.authProvider.storage ?? {})).toEqual(["tokens", "limits", "state"]);
		const config = reader.authProvider.config as { signUp: string; purgeTargets: string[] };
		expect(config.signUp).toBe("invite");
		expect(config.purgeTargets).toEqual(["mm-payments"]);
		// Purge targets keep their order, once each; values that can't be plugin IDs are dropped.
		const targets = readers({
			purgeTargets: [
				"mm-bookmarks",
				"mm-payments",
				"mm-bookmarks",
				" mm-notify ",
				"../x",
				"",
				42 as never,
			],
		}).authProvider.config as { purgeTargets: string[] };
		expect(targets.purgeTargets).toEqual(["mm-bookmarks", "mm-payments", "mm-notify"]);
		// The runtime config is plain JSON.
		expect(JSON.parse(JSON.stringify(config))).toEqual(config);
		expect(reader.integration.name).toBe("@matterandmotion/emdash-readers");
	});

	it("only points at files the package exports", () => {
		const exported = Object.keys(pkg.exports);
		expect(exported).toEqual(
			expect.arrayContaining([
				"./plugin",
				"./middleware",
				"./astro",
				"./browser",
				"./routes/*",
				"./pages/*",
				"./components/*",
			]),
		);
		expect(pkg.files).toEqual(expect.arrayContaining(["dist", "pages", "components"]));
	});
});

describe("the integration", () => {
	function site(files: string[]) {
		const root = mkdtempSync(join(tmpdir(), "readers-site-"));
		for (const file of files) {
			const path = join(root, "src", "pages", file);
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "---\n---\n");
		}
		return root;
	}

	async function setup(options: Parameters<typeof readers>[0], files: string[] = []) {
		const root = site(files);
		const injected: Array<{ pattern: string; entrypoint: string; prerender?: boolean }> = [];
		const vitePlugins: Array<{ resolveId(id: string): unknown; load(id: string): unknown }> = [];
		const hook = readers(options).integration.hooks["astro:config:setup"] as (
			params: unknown,
		) => void;
		hook({
			config: { root: pathToFileURL(`${root}/`), srcDir: pathToFileURL(`${root}/src/`) },
			injectRoute: (route: (typeof injected)[number]) => injected.push(route),
			updateConfig: (update: { vite: { plugins: typeof vitePlugins } }) =>
				vitePlugins.push(...update.vite.plugins),
			logger: { info() {} },
		});
		return { root, injected, layout: vitePlugins[0] };
	}

	it("injects the reader pages, never prerendered", async () => {
		const { injected } = await setup({});
		expect(injected.map((r) => r.pattern)).toEqual([
			"/sign-in",
			"/sign-in/check-email",
			"/account",
			"/sign-out",
			"/account/export",
			"/account/delete",
			"/account/deleted",
			"/account/name",
		]);
		expect(injected.map((r) => r.pattern)).toEqual(Object.values(PATHS));
		expect(injected.every((r) => r.prerender === false)).toBe(true);
		expect(injected.find((r) => r.pattern === "/sign-out")?.entrypoint).toBe(
			"@matterandmotion/emdash-readers/routes/sign-out",
		);
		expect(injected.find((r) => r.pattern === "/account/export")?.entrypoint).toBe(
			"@matterandmotion/emdash-readers/routes/account-export",
		);
		expect(injected.find((r) => r.pattern === "/account/delete")?.entrypoint).toBe(
			"@matterandmotion/emdash-readers/pages/delete-account.astro",
		);
		expect(injected.find((r) => r.pattern === "/account/name")?.entrypoint).toBe(
			"@matterandmotion/emdash-readers/routes/account-name",
		);
	});

	it("ships every page and component it points at", () => {
		for (const file of [
			"pages/delete-account.astro",
			"pages/account-deleted.astro",
			"components/AccountData.astro",
			"components/DeleteAccount.astro",
			"components/DeletionNotes.astro",
			"components/DisplayName.astro",
			"components/DisplayNamePrompt.astro",
		])
			expect(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).toContain("---");
	});

	it("leaves out pages the site has, and pages turned off", async () => {
		const { injected } = await setup(
			{
				pages: { checkEmail: false, exportData: false, accountDeleted: false, displayName: false },
			},
			["account.astro", "sign-in/index.astro", "account/delete.astro"],
		);
		expect(injected.map((r) => r.pattern)).toEqual(["/sign-out"]);
	});

	it("finds site pages by any page extension", () => {
		const root = site(["sign-out.ts", "sign-in/check-email.md"]);
		const pages = join(root, "src", "pages");
		expect(siteHasPage(pages, "/sign-out")).toBe(true);
		expect(siteHasPage(pages, "/sign-in/check-email")).toBe(true);
		expect(siteHasPage(pages, "/sign-in")).toBe(false);
		expect(siteHasPage(pages, "/account")).toBe(false);
	});

	it("serves the chosen layout through a virtual module", async () => {
		const own = await setup({ layout: "./src/layouts/Base.astro" });
		const resolved = own.layout?.resolveId(LAYOUT_MODULE) as string;
		expect(own.layout?.resolveId("other")).toBeUndefined();
		expect(own.layout?.load(resolved)).toBe(
			`export { default } from ${JSON.stringify(join(own.root, "src/layouts/Base.astro"))};`,
		);
		const fallback = await setup({});
		expect(fallback.layout?.load(resolved)).toContain(
			"@matterandmotion/emdash-readers/components/ReaderLayout.astro",
		);
	});
});

describe("the settings plugin", () => {
	type Handler = (ctx: unknown) => Promise<unknown>;
	const routeOf = (plugin: ReturnType<typeof createPlugin>, name: string) =>
		(plugin.routes as unknown as Record<string, { handler: Handler }>)[name]?.handler as Handler;
	const ctx = (entries: Array<{ key: string; value: unknown }>, extra: object = {}) => ({
		settings: { list: async () => entries },
		input: {},
		...extra,
	});

	it("has a settings form with the configured default policy", () => {
		const plugin = createPlugin({ signUp: "domains" });
		expect(plugin.id).toBe("mm-readers");
		const schema = plugin.admin.settingsSchema as Record<
			string,
			{ default?: unknown; type: string }
		>;
		expect(schema.signUp?.default).toBe("domains");
		expect(schema.turnstileSecretKey?.type).toBe("secret");
	});

	it("returns settings without the Turnstile secret", async () => {
		const settings = (await routeOf(
			createPlugin({}),
			"settings",
		)(
			ctx([
				{ key: "signUp", value: "invite" },
				{ key: "invitedEmails", value: "a@example.test" },
				{ key: "turnstileSiteKey", value: "site-key" },
				{ key: "turnstileSecretKey", value: "secret-key" },
			]),
		)) as Record<string, unknown>;
		expect(settings).toEqual({
			signUp: "invite",
			allowedDomains: [],
			invitedEmails: ["a@example.test"],
			turnstileSiteKey: "site-key",
			signInEmailsPerHour: 100,
		});
		expect(JSON.stringify(settings)).not.toContain("secret-key");
	});

	it("verifies Turnstile tokens with the secret it keeps", async () => {
		const verify = routeOf(createPlugin({}), "turnstile/verify");
		expect(await verify(ctx([]))).toEqual({ ok: true, skipped: true, codes: [] });
		const sent: string[] = [];
		const result = await verify(
			ctx(
				[
					{ key: "turnstileSiteKey", value: "site-key" },
					{ key: "turnstileSecretKey", value: "secret-key" },
				],
				{
					input: { token: "XXXX.DUMMY.TOKEN.XXXX", remoteIp: "203.0.113.9" },
					http: {
						fetch: async (_url: string, init?: RequestInit) => {
							sent.push(String(init?.body));
							return Response.json({ success: true, "error-codes": [] });
						},
					},
				},
			),
		);
		expect(result).toEqual({ ok: true, codes: [] });
		expect(sent[0]).toContain("secret=secret-key");
		expect(sent[0]).toContain("remoteip=203.0.113.9");
	});
});
