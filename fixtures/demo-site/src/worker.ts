// Cloudflare Worker entry (EMDASH_TARGET=cloudflare builds). EmDashWorker serves the
// site and runs EmDash's scheduled tasks on each Cron Trigger; as the default
// export it can also purge Workers Cache for entries a scheduled publish makes
// live. To add your own scheduled work, extend EmDashWorker and call
// super.scheduled(controller) from your override.
export {
	EmDashRoom,
	EmDashRoomSite,
	EmDashWorker as default,
	PluginBridge,
} from "@emdash-cms/cloudflare/worker";
