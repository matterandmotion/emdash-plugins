/**
 * The Astro integration: injects the reader pages and provides the layout
 * they render in (`virtual:emdash-readers/layout`). Runs at config time only.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import { PACKAGE, PATHS, type ReadersOptions } from "./options.js";

export const LAYOUT_MODULE = "virtual:emdash-readers/layout";
const RESOLVED_LAYOUT = `\0${LAYOUT_MODULE}`;
const PAGE_EXTENSIONS = ["astro", "ts", "js", "mjs", "md", "mdx", "html"];

type PageKey = keyof typeof PATHS;

const ENTRYPOINTS: Record<PageKey, string> = {
	signIn: `${PACKAGE}/pages/sign-in.astro`,
	checkEmail: `${PACKAGE}/pages/check-email.astro`,
	account: `${PACKAGE}/pages/account.astro`,
	signOut: `${PACKAGE}/routes/sign-out`,
	exportData: `${PACKAGE}/routes/account-export`,
	deleteAccount: `${PACKAGE}/pages/delete-account.astro`,
	accountDeleted: `${PACKAGE}/pages/account-deleted.astro`,
	displayName: `${PACKAGE}/routes/account-name`,
};

/** Whether the site has its own page for `route` in `pagesDir`. */
export function siteHasPage(pagesDir: string, route: string): boolean {
	const base = resolve(pagesDir, `.${route}`);
	return PAGE_EXTENSIONS.some(
		(ext) => existsSync(`${base}.${ext}`) || existsSync(resolve(base, `index.${ext}`)),
	);
}

export function readersIntegration(options: ReadersOptions = {}): AstroIntegration {
	return {
		name: PACKAGE,
		hooks: {
			"astro:config:setup": ({ config, injectRoute, updateConfig, logger }) => {
				const pagesDir = fileURLToPath(new URL("pages/", config.srcDir));
				for (const key of Object.keys(PATHS) as PageKey[]) {
					const route = PATHS[key];
					if (options.pages?.[key] === false) continue;
					if (siteHasPage(pagesDir, route)) {
						logger.info(`Using the site's own ${route} page.`);
						continue;
					}
					injectRoute({ pattern: route, entrypoint: ENTRYPOINTS[key], prerender: false });
				}
				const layout = options.layout
					? resolve(fileURLToPath(config.root), options.layout)
					: `${PACKAGE}/components/ReaderLayout.astro`;
				updateConfig({
					vite: {
						plugins: [
							{
								name: "emdash-readers-layout",
								resolveId(id: string) {
									return id === LAYOUT_MODULE ? RESOLVED_LAYOUT : undefined;
								},
								load(id: string) {
									return id === RESOLVED_LAYOUT
										? `export { default } from ${JSON.stringify(layout)};`
										: undefined;
								},
							},
						],
					},
				});
			},
		},
	};
}
