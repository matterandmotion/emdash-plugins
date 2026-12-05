/**
 * A small stand-in for an EmDash site: a real database (EmDash's own
 * migrations on SQLite, so the auth adapter, auth-provider storage and the
 * foreign-key cascades are the real ones), a recording email provider, the
 * real `mm-readers` settings plugin (its settings in memory), and fake
 * purge-target plugins behind `handlePluginApiRoute`, answering with the
 * same envelopes EmDash's in-process route registry uses. A plugin missing
 * from `plugins` answers as EmDash answers a disabled one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKyselyAdapter } from "@emdash-cms/auth/adapters/kysely";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { PLUGIN_ID, PROVIDER_ID, type ReadersOptions, resolveConfig } from "../src/options.js";
import { createPlugin } from "../src/plugin.js";
import { type ReadersRuntime, readerStores, siteSalt } from "../src/server.js";
import type { RouteEnvelope } from "../src/targets.js";
import { issueToken } from "../src/tokens.js";

export type RouteHandler = (input: Record<string, unknown>) => unknown | Promise<unknown>;

export interface FakeSite {
	runtime: ReadersRuntime;
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	db: Kysely<any>;
	/** Plugins by ID: route name → handler. Missing plugins and routes answer as EmDash does. */
	plugins: Record<string, Record<string, RouteHandler>>;
	/** Every in-process call, in order. */
	calls: Array<{ pluginId: string; route: string; input: Record<string, unknown> }>;
	emails: Array<{ to: string; subject: string; text: string }>;
	/** The `mm-readers` plugin's saved settings, by key (as the admin form saves them). */
	readerSettings: Record<string, unknown>;
	setEmailAvailable(available: boolean): void;
	setEmailFails(fails: boolean): void;
	createUser(
		email: string,
		options?: { role?: number; emailVerified?: boolean; name?: string | null },
	): Promise<{ id: string; email: string; role: number }>;
	/** A sign-in link's token, stored as the send route stores it. */
	signInLink(email: string, userId?: string | null, now?: number): Promise<string>;
	dispose(): Promise<void>;
}

type Handler = (ctx: unknown) => Promise<unknown>;

export async function fakeSite(options: ReadersOptions = {}): Promise<FakeSite> {
	const dir = mkdtempSync(join(tmpdir(), "readers-site-db-"));
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	const db = new Kysely<any>({ dialect: createDialect({ url: `file:${join(dir, "data.db")}` }) });
	await runMigrations(db);
	const plugins: FakeSite["plugins"] = {};
	const calls: FakeSite["calls"] = [];
	const emails: FakeSite["emails"] = [];
	let emailAvailable = true;
	let emailFails = false;
	const readerSettings: Record<string, unknown> = {};
	// The real settings plugin, reading `readerSettings`.
	const settingsPlugin = createPlugin(resolveConfig(options));
	const settingsRoutes = settingsPlugin.routes as unknown as Record<string, { handler: Handler }>;
	const pluginCtx = (input: Record<string, unknown>) => ({
		input,
		settings: {
			list: async () => Object.entries(readerSettings).map(([key, value]) => ({ key, value })),
		},
		log: { info() {}, warn() {}, error() {}, debug() {} },
	});
	plugins[PLUGIN_ID] = {
		settings: (input) => settingsRoutes.settings?.handler(pluginCtx(input)),
		"turnstile/verify": (input) => settingsRoutes["turnstile/verify"]?.handler(pluginCtx(input)),
	};

	const runtime: ReadersRuntime = {
		db,
		config: {
			authProviders: [{ id: PROVIDER_ID, config: resolveConfig(options) }],
			siteUrl: "https://site.example",
		},
		email: {
			isAvailable: () => emailAvailable,
			send: async (message) => {
				if (emailFails) throw new Error("SMTP down");
				emails.push({ to: message.to, subject: message.subject, text: message.text });
			},
		},
		async handlePluginApiRoute(pluginId, _method, path, request): Promise<RouteEnvelope> {
			const plugin = plugins[pluginId];
			if (!plugin)
				return {
					success: false,
					error: { code: "NOT_FOUND", message: `Plugin not enabled: ${pluginId}` },
				};
			const route = path.replace(/^\//, "");
			const input = (await request.json()) as Record<string, unknown>;
			calls.push({ pluginId, route, input });
			const handler = plugin[route];
			if (!handler)
				return {
					success: false,
					status: 404,
					error: { code: "ROUTE_NOT_FOUND", message: `Route "${route}" not found` },
				};
			try {
				return { success: true, status: 200, data: await handler(input) };
			} catch {
				return {
					success: false,
					status: 500,
					error: { code: "INTERNAL_ERROR", message: "An internal error occurred" },
				};
			}
		},
	};

	return {
		runtime,
		db,
		plugins,
		calls,
		emails,
		readerSettings,
		setEmailAvailable: (available) => {
			emailAvailable = available;
		},
		setEmailFails: (fails) => {
			emailFails = fails;
		},
		async createUser(email, { role = 10, emailVerified = true, name = null } = {}) {
			const user = await createKyselyAdapter(db).createUser({
				email,
				name,
				role: role as 10,
				emailVerified,
			});
			return { id: user.id, email: user.email, role: user.role };
		},
		async signInLink(email, userId = null, now = Date.now()) {
			const stores = readerStores(db);
			return issueToken(
				stores.tokens,
				{ email, userId, next: null, salt: await siteSalt(stores.state) },
				now,
			);
		},
		async dispose() {
			await db.destroy();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Adds a comment by `userId` straight into EmDash's comments table. */
export async function addComment(
	// biome-ignore lint/suspicious/noExplicitAny: EmDash's Kysely database
	db: Kysely<any>,
	input: { id: string; userId: string; email: string; body: string },
): Promise<void> {
	await db
		.insertInto("_emdash_comments")
		.values({
			id: input.id,
			collection: "posts",
			content_id: "post-1",
			author_name: "A Reader",
			author_email: input.email,
			author_user_id: input.userId,
			body: input.body,
			status: "approved",
			ip_hash: "secret-ip-hash",
			user_agent: "Test Agent",
		})
		.execute();
}

/** The token from the newest deletion email to `to`. */
export function deletionToken(site: FakeSite, to: string): string {
	const mail = site.emails.filter((m) => m.to === to).at(-1);
	const token = mail?.text.match(/\/account\/delete\?token=([A-Za-z0-9_-]+)/)?.[1];
	if (!token) throw new Error(`no deletion link for ${to}`);
	return token;
}
