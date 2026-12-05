/**
 * The `mm-readers` plugin (native): the admin settings form for reader
 * sign-in, two hub-only routes the sign-in routes call in-process, and an
 * hourly cron task that deletes expired sign-in links and rate-limit
 * windows. The Turnstile secret stays inside the plugin: the
 * `turnstile/verify` route uses it, and no route returns it.
 *
 * Disabling the plugin turns reader sign-in off: the sign-in routes refuse
 * when they can't read its settings.
 *
 * EmDash's native plugin loader imports `createPlugin` from
 * `@matterandmotion/emdash-readers/plugin`.
 */
import { definePlugin, type RouteContext } from "emdash";
import type { CronEvent, PluginContext } from "emdash/plugin";
import { PLUGIN_ID, resolveConfig, VERSION } from "./options.js";
import { pruneReaderStorage, readerStores } from "./server.js";
import { parseSettings, settingsSchema } from "./settings.js";
import { TURNSTILE_HOST, verifyTurnstile } from "./turnstile.js";

/** The cron task that deletes expired links and rate-limit windows. */
export const PRUNE_TASK = "prune";
/** Hourly (UTC). */
export const PRUNE_SCHEDULE = "17 * * * *";

let pruneTaskChecked = false;

/**
 * Schedules the prune task if it's missing. `plugin:activate` runs once per
 * site, so sites that had the plugin before the task existed get it here,
 * from the settings route (checked once per process).
 */
export async function ensurePruneTask(ctx: Pick<PluginContext, "cron">): Promise<void> {
	if (pruneTaskChecked || !ctx.cron) return;
	const tasks = await ctx.cron.list();
	if (!tasks.some((task) => task.name === PRUNE_TASK))
		await ctx.cron.schedule(PRUNE_TASK, { schedule: PRUNE_SCHEDULE });
	pruneTaskChecked = true;
}

/** Deletes expired links and windows in the provider's storage (`auth:readers`). */
export async function pruneWithRuntime(): Promise<{ tokens: number; limits: number }> {
	// The provider's storage isn't the plugin's own (`ctx.storage`), so the
	// task reaches it through EmDash's runtime, as site code does.
	const { withEmDashRuntime } = await import("emdash/middleware");
	return withEmDashRuntime((runtime) =>
		pruneReaderStorage(readerStores((runtime as unknown as { db: unknown }).db)),
	);
}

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
		hooks: {
			"plugin:activate": {
				errorPolicy: "continue",
				handler: async (_event: unknown, ctx: PluginContext) => {
					await ctx.cron?.schedule(PRUNE_TASK, { schedule: PRUNE_SCHEDULE });
				},
			},
			cron: {
				timeout: 30_000,
				errorPolicy: "continue",
				handler: async (event: CronEvent, ctx: PluginContext) => {
					if (event.name !== PRUNE_TASK) return;
					const deleted = await pruneWithRuntime();
					if (deleted.tokens > 0 || deleted.limits > 0)
						ctx.log.info("Deleted expired sign-in links and rate-limit windows", deleted);
				},
			},
		},
		routes: {
			/** Hub-only: the sign-in settings, without the Turnstile secret. */
			settings: {
				methods: ["POST"],
				handler: async (ctx) => {
					try {
						await ensurePruneTask(ctx);
					} catch (error) {
						ctx.log.warn("Couldn't schedule the prune task", { error: String(error) });
					}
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
