/**
 * `@matterandmotion/emdash-readers`: reader accounts for EmDash sites.
 *
 * ```js
 * // astro.config.mjs
 * import readers from "@matterandmotion/emdash-readers";
 *
 * const reader = readers({ signUp: "open" });
 *
 * export default defineConfig({
 *   integrations: [
 *     emdash({ database, storage, plugins: [reader.plugin], authProviders: [reader.authProvider] }),
 *     reader.integration,
 *   ],
 * });
 * ```
 *
 * This entry is for `astro.config` only; the runtime parts load from
 * `./plugin`, `./routes/*`, `./pages/*` and `./middleware`.
 */
import type { AstroIntegration } from "astro";
import type { AuthProviderDescriptor, PluginDescriptor } from "emdash";
import { readersIntegration } from "./integration.js";
import {
	PACKAGE,
	PLUGIN_ID,
	PROVIDER_ID,
	type ReadersOptions,
	type RuntimeConfig,
	resolveConfig,
	VERSION,
} from "./options.js";
import { STORAGE } from "./tokens.js";

export { readersIntegration } from "./integration.js";
export {
	DEFAULT_RATE_LIMITS,
	PATHS,
	PLUGIN_ID,
	PROVIDER_ID,
	type RateLimitRule,
	type ReadersOptions,
	ROLE_CONTRIBUTOR,
	ROLE_SUBSCRIBER,
	type RuntimeConfig,
	type SignUpPolicy,
	TOKEN_TTL_MS,
	VERSION,
} from "./options.js";

export interface Readers {
	/** The settings plugin: `emdash({ plugins: [reader.plugin] })`. */
	plugin: PluginDescriptor<RuntimeConfig>;
	/** The sign-in provider: `emdash({ authProviders: [reader.authProvider] })`. */
	authProvider: AuthProviderDescriptor;
	/** The reader pages: `integrations: [reader.integration]`. */
	integration: AstroIntegration;
}

/** The three parts a site registers. */
export function readers(options: ReadersOptions = {}): Readers {
	const config = resolveConfig(options);
	return {
		plugin: {
			id: PLUGIN_ID,
			version: VERSION,
			displayName: "Readers",
			description: "Reader sign-in: who can create an account, and an optional Turnstile check.",
			format: "native",
			entrypoint: `${PACKAGE}/plugin`,
			options: config,
		},
		authProvider: {
			id: PROVIDER_ID,
			label: "Reader sign-in link",
			config,
			routes: [
				{
					pattern: `/_emdash/api/auth/${PROVIDER_ID}/send`,
					entrypoint: `${PACKAGE}/routes/send`,
				},
				{
					pattern: `/_emdash/api/auth/${PROVIDER_ID}/verify`,
					entrypoint: `${PACKAGE}/routes/verify`,
				},
			],
			publicRoutes: [`/_emdash/api/auth/${PROVIDER_ID}/`],
			storage: STORAGE,
		},
		integration: readersIntegration(options),
	};
}

export default readers;
