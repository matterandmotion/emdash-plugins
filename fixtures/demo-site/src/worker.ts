// Cloudflare Worker entry (EMDASH_TARGET=cloudflare builds). EmDashWorker serves the
// site and runs EmDash's scheduled tasks on each Cron Trigger; as the default
// export it can also purge Workers Cache for entries a scheduled publish makes
// live. To add your own scheduled work, extend EmDashWorker and call
// super.scheduled(controller) from your override.

// The Workers runtime types (ScheduledController, and `this.ctx` from
// cloudflare:workers), which the site's tsconfig doesn't load.
/// <reference types="@cloudflare/workers-types" />

import { EmDashWorker } from "@emdash-cms/cloudflare/worker";
import { sendSupporterEmails } from "@matterandmotion/emdash-notify/astro";

export { EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";

/** Supporter early-access emails; the same expression is in wrangler.jsonc's triggers. */
const SUPPORTER_EMAILS_CRON = "*/5 * * * *";

export default class DemoWorker extends EmDashWorker {
	override scheduled(controller: ScheduledController): void | Promise<void> {
		// Every other trigger (each minute) runs EmDash's own scheduled tasks.
		if (controller.cron !== SUPPORTER_EMAILS_CRON) return super.scheduled(controller);
		// Email supporters about episodes that opened to them early (emdash-releases,
		// emdash-payments and emdash-notify, joined here because plugins can't call
		// each other). Safe to repeat: nobody gets an episode's email twice.
		this.ctx.waitUntil(
			sendSupporterEmails({ earlyPath: "/early/{slug}" }).then(
				(result) => console.log("[supporter-emails]", JSON.stringify(result)),
				(error: unknown) => console.error("[supporter-emails] failed:", error),
			),
		);
	}
}
