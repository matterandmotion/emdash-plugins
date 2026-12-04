/**
 * The `mm-supporter-emails` plugin (native, in-process): runs
 * `sendSupporterEmails()` on EmDash's own cron, so a site gets supporter
 * early-access emails on Node and on Cloudflare without a scheduler of its
 * own. Register it with `supporterEmails()` from
 * `@matterandmotion/emdash-notify/supporters`; EmDash's native plugin loader
 * imports `createPlugin` from here.
 *
 * It's site code in plugin form: it calls other plugins' hub-only routes
 * in-process, which a sandboxed plugin can't, and only the routes the site
 * names in its options.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */
import { definePlugin } from "emdash";
import {
	type SupporterEmailOptions,
	type SupporterEmailsResult,
	sendSupporterEmails,
} from "./supporters.js";

export const PLUGIN_ID = "mm-supporter-emails";
const TASK = "send";
export const DEFAULT_SCHEDULE = "*/5 * * * *";

export interface SupporterEmailsPluginOptions extends Omit<SupporterEmailOptions, "link" | "now"> {
	/** A cron expression (UTC). Default every five minutes. */
	schedule?: string;
}

function logResult(
	log: { info(message: string, data?: unknown): void; warn(message: string, data?: unknown): void },
	result: SupporterEmailsResult,
) {
	if (result.state === "unavailable" || result.state === "not-configured") {
		log.warn("Supporter emails didn't run", result);
	} else if (result.state !== "busy" && !(result.state === "done" && result.entries === 0)) {
		log.info("Supporter emails", result);
	}
}

export function createPlugin(options: SupporterEmailsPluginOptions = {}) {
	const { schedule = DEFAULT_SCHEDULE, ...run } = options;
	return definePlugin({
		id: PLUGIN_ID,
		version: "0.1.0",
		capabilities: [],
		hooks: {
			"plugin:activate": {
				errorPolicy: "continue",
				handler: async (_event, ctx) => {
					await ctx.cron?.schedule(TASK, { schedule });
				},
			},
			cron: {
				// The run stops starting new work after 25 seconds (`timeBudgetMs`).
				timeout: 60_000,
				errorPolicy: "continue",
				handler: async (event, ctx) => {
					if (event.name !== TASK) return;
					// Activation runs once per site; keep a changed schedule option in step.
					const current = (await ctx.cron?.list())?.find((task) => task.name === TASK);
					if (current && current.schedule !== schedule) {
						await ctx.cron?.schedule(TASK, { schedule });
					}
					logResult(ctx.log, await sendSupporterEmails(run));
				},
			},
		},
		routes: {
			/** Administrators: runs the task now and returns what it did. */
			run: {
				methods: ["POST"],
				handler: async () => sendSupporterEmails(run),
			},
		},
	});
}

export default createPlugin;
