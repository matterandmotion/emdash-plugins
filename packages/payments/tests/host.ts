/**
 * A test host for the Patreon and linked-email runtime tests: EmDash's plugin
 * runtime with the plugin sandboxed, a queued fake HTTP API
 * (`host.http.respond`, exact URLs), and helpers to call routes as an admin, a
 * reader, or Patreon.
 */
import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { hmacMd5, toHex, utf8 } from "@matterandmotion/emdash-plugin-toolkit";
import { memberUrl } from "../src/providers/patreon.js";
import { CAMPAIGN_ID, MEMBER_A, type MemberShape, memberDocument } from "./patreon-samples.js";

export const PATREON_SECRET = "pw_runtimeWebhookSecret";
export const PATREON_TOKEN = "creatorToken_runtime123";

export type User = {
	id: string;
	email: string;
	name: string | null;
	role: number;
	createdAt: string;
};

export function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

export async function createHost(options: { patreon?: boolean } = {}) {
	const host = await createPluginRuntimeTestHost({
		site: { name: "Demo", url: "https://example.com" },
	});
	// Raw fixtures: saving secrets through the admin needs EMDASH_ENCRYPTION_KEY,
	// which the test host can't set. `ctx.settings.list()` reads them either way.
	if (options.patreon !== false) {
		await host.fixtures.plugin.setting("patreonAccessToken", PATREON_TOKEN);
		await host.fixtures.plugin.setting("patreonWebhookSecret", PATREON_SECRET);
		await host.fixtures.plugin.setting("patreonCampaignId", CAMPAIGN_ID);
	}
	return host;
}

export async function saveTier(
	host: PluginRuntimeTestHost,
	slug: string,
	rank: number,
	refs: string[],
) {
	await host.fixtures.plugin.storage("tiers", slug, {
		slug,
		name: slug[0]?.toUpperCase() + slug.slice(1),
		rank,
		description: null,
		refs,
		updatedAt: new Date(0).toISOString(),
	});
}

export function routes(host: PluginRuntimeTestHost) {
	let admin: User | undefined;
	async function asAdmin(route: string, body: unknown = {}) {
		admin ??= (await host.fixtures.user({ email: "admin@example.com", role: "admin" })) as User;
		const response = await host.actions.routes.request(route, {
			method: "POST",
			body,
			headers: { "X-EmDash-Request": "1" },
			user: admin,
		});
		const parsed = (await response.json()) as { data?: Record<string, unknown> };
		return { status: response.status, body: parsed.data ?? (parsed as Record<string, unknown>) };
	}

	async function asUser(user: User | null, route: string, body: unknown = {}) {
		const response = await host.actions.routes.request(route, {
			method: "POST",
			body,
			headers: { "X-EmDash-Request": "1" },
			...(user ? { user } : {}),
		});
		const parsed = (await response.json()) as { data?: Record<string, unknown> };
		return { status: response.status, body: parsed.data ?? (parsed as Record<string, unknown>) };
	}

	/** The site's in-process access check for a reader (hub-only route). */
	async function check(user: Pick<User, "id" | "email">, tier: string | null) {
		const result = await asAdmin("access/check", { userId: user.id, email: user.email, tier });
		return result.body as { allowed: boolean; reason: string; tiers: string[] };
	}

	/** A signed Patreon delivery. */
	async function deliver(
		event: string,
		payload: unknown,
		options: { secret?: string; signature?: string | null; eventHeader?: string | null } = {},
	) {
		const body = JSON.stringify(payload);
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (options.signature !== null) {
			headers["x-patreon-signature"] =
				options.signature ?? toHex(hmacMd5(utf8(options.secret ?? PATREON_SECRET), utf8(body)));
		}
		if (options.eventHeader !== null) headers["x-patreon-event"] = options.eventHeader ?? event;
		const response = await host.actions.routes.request("webhooks/patreon", {
			method: "POST",
			rawBody: body,
			headers,
		});
		return { status: response.status, text: await response.text(), body };
	}

	/** Queues Patreon's answer to the next re-read of a member. */
	async function patreonHas(shape: MemberShape = {}) {
		await host.http.respond(memberUrl(shape.id ?? MEMBER_A), json(memberDocument(shape)));
	}

	function patreonRequests() {
		return host.http
			.requests()
			.filter((request) => request.url.startsWith("https://www.patreon.com/"));
	}

	return { asAdmin, asUser, check, deliver, patreonHas, patreonRequests };
}

export async function runCron(host: PluginRuntimeTestHost, name: string) {
	await host.transport.invokeHook("cron", { name, scheduledAt: new Date().toISOString() });
}
