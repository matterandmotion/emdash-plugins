// Neutral demo site used to test the packages in this repo with no site kit.
//
// One codebase builds for both targets. Set EMDASH_TARGET=cloudflare to build for
// Cloudflare Workers (D1, R2, Worker Loader); anything else builds for Node with
// SQLite and local media.
import react from "@astrojs/react";
import bookmarks from "@matterandmotion/emdash-bookmarks";
import engagement from "@matterandmotion/emdash-engagement";
import notify from "@matterandmotion/emdash-notify";
import { supporterEmails } from "@matterandmotion/emdash-notify/supporters";
import payments from "@matterandmotion/emdash-payments";
import readers from "@matterandmotion/emdash-readers";
import releases from "@matterandmotion/emdash-releases";
import series from "@matterandmotion/emdash-series";
import { defineConfig } from "astro/config";
import emdash, { local } from "emdash/astro";
import { Features } from "lightningcss";

const target = process.env.EMDASH_TARGET === "cloudflare" ? "cloudflare" : "node";
// Node only: where the SQLite database and uploads live. Read when the site is
// built (the path is baked into the server), so the smoke test builds with
// EMDASH_DATA_DIR=.smoke to keep its data apart from your dev database.
const dataDir = process.env.EMDASH_DATA_DIR ?? ".";

async function platform() {
	if (target === "cloudflare") {
		const { default: cloudflare } = await import("@astrojs/cloudflare");
		const { d1, r2 } = await import("@emdash-cms/cloudflare");
		return {
			adapter: cloudflare(),
			database: d1({ binding: "DB", session: "auto", coalesce: true }),
			storage: r2({ binding: "MEDIA" }),
		};
	}
	const { default: node } = await import("@astrojs/node");
	const { sqlite } = await import("emdash/db");
	return {
		adapter: node({ mode: "standalone" }),
		database: sqlite({ url: `file:${dataDir}/data.db` }),
		storage: local({ directory: `${dataDir}/uploads`, baseUrl: "/_emdash/api/media/file" }),
	};
}

const { adapter, database, storage } = await platform();

// Reader accounts (emdash-readers): email sign-in links that create Subscriber
// users, the /sign-in and /account pages in the site's layout, and the reader
// guard in src/middleware.ts. Account export and deletion call these plugins'
// account/export and account/purge routes, in this order. Payments goes last:
// its purge cancels Stripe subscriptions, which can't be undone, so it runs
// only once every other target has succeeded.
const reader = readers({
	layout: "./src/layouts/Base.astro",
	purgeTargets: ["mm-bookmarks", "mm-notify", "mm-payments"],
});

// Supporter early-access emails (emdash-notify): when an episode opens to
// supporters early, email the holders of its tier, once each. On Node, the
// mm-supporter-emails plugin runs the task on EmDash's own cron every five
// minutes; on Cloudflare, src/worker.ts runs it from its own Cron Trigger.
const earlyAccessEmails = { earlyPath: "/early/{slug}" };
const tasks = target === "node" ? [supporterEmails(earlyAccessEmails)] : [];

export default defineConfig({
	output: "server",
	adapter,
	image: {
		layout: "constrained",
		responsiveStyles: true,
	},
	vite: {
		css: {
			// Keep light-dark() native so the theme switcher works in production.
			lightningcss: { exclude: Features.LightDark },
		},
	},
	// Plugins run in-process (`plugins`) on both targets; CI also runs each
	// package's tests through the Cloudflare sandbox.
	integrations: [
		react(),
		emdash({
			database,
			storage,
			plugins: [series, releases, notify, engagement, payments, bookmarks, reader.plugin, ...tasks],
			authProviders: [reader.authProvider],
		}),
		reader.integration,
	],
	devToolbar: { enabled: false },
});
