/**
 * The `mm-readers` plugin (native): the admin settings form for reader
 * sign-in, and two hub-only routes the sign-in routes call in-process. The
 * Turnstile secret stays inside the plugin: the `turnstile/verify` route uses
 * it, and no route returns it.
 *
 * EmDash's native plugin loader imports `createPlugin` from
 * `@matterandmotion/emdash-readers/plugin`.
 */
import { definePlugin, type RouteContext } from "emdash";
import { PLUGIN_ID, resolveConfig, VERSION } from "./options.js";
import { parseSettings, settingsSchema } from "./settings.js";
import { TURNSTILE_HOST, verifyTurnstile } from "./turnstile.js";

export function createPlugin(options: unknown = {}) {
	const config = resolveConfig(options);
	const schema = settingsSchema(config);

	async function readSettings(ctx: RouteContext) {
		return parseSettings(await ctx.settings.list(), config);
	}

	return definePlugin({
		id: PLUGIN_ID,
		version: VERSION,
		capabilities: ["network:request"],
		allowedHosts: [TURNSTILE_HOST],
		routes: {
			/** Hub-only: the sign-in settings, without the Turnstile secret. */
			settings: {
				methods: ["POST"],
				handler: async (ctx) => {
					const { turnstileSecretKey: _secret, ...settings } = await readSettings(ctx);
					return settings;
				},
			},
			/** Hub-only: `{ token, remoteIp? }` → `{ ok, skipped?, codes }`. */
			"turnstile/verify": {
				methods: ["POST"],
				handler: async (ctx) => {
					const settings = await readSettings(ctx);
					if (!settings.turnstileSecretKey) return { ok: true, skipped: true, codes: [] };
					const input = (ctx.input ?? {}) as { token?: unknown; remoteIp?: unknown };
					const http = ctx.http;
					if (!http) return { ok: false, codes: ["siteverify-unavailable"] };
					return verifyTurnstile((url, init) => http.fetch(url, init), {
						secret: settings.turnstileSecretKey,
						token: input.token,
						remoteIp: typeof input.remoteIp === "string" ? input.remoteIp : null,
					});
				},
			},
		},
		admin: { settingsSchema: schema },
	});
}
