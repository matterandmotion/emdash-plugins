import { toBase32, utf8 } from "./crypto/encoding.js";

/** Shape of a plugin ID assigned by a registry install, e.g. `r_abcdefghijklmnop`. */
export const REGISTRY_PLUGIN_ID_PATTERN = /^r_[a-z2-7]{16}$/;

/**
 * The plugin ID EmDash assigns when a plugin is installed from the registry.
 *
 * Mirrors EmDash's `makeRegistryPluginId`: `r_` + the first 16 characters of
 * base32(SHA-256(publisherDid + "\n" + slug)). It is the same on every site,
 * so code that needs to reach a registry-installed plugin can compute it.
 */
export async function registryPluginId(publisherDid: string, slug: string): Promise<string> {
	const did = publisherDid.trim();
	const trimmedSlug = slug.trim();
	if (!did) throw new Error("registryPluginId: publisherDid is required");
	if (!trimmedSlug) throw new Error("registryPluginId: slug is required");
	const digest = await crypto.subtle.digest("SHA-256", utf8(`${did}\n${trimmedSlug}`));
	return `r_${toBase32(new Uint8Array(digest)).slice(0, 16)}`;
}

/** How a plugin was installed on a site. Config installs keep their slug as the ID. */
export type PluginInstall =
	| { via: "config"; slug: string }
	| { via: "registry"; publisherDid: string; slug: string };

/** Resolves the plugin ID a site uses for a plugin, given how it was installed. */
export async function resolvePluginId(install: PluginInstall): Promise<string> {
	return install.via === "config"
		? install.slug
		: registryPluginId(install.publisherDid, install.slug);
}

/** Path of a plugin route on a site: `/_emdash/api/plugins/<id>/<route>`. */
export function pluginRoutePath(pluginId: string, route: string): string {
	return `/_emdash/api/plugins/${encodeURIComponent(pluginId)}/${route.replace(/^\/+/, "")}`;
}
