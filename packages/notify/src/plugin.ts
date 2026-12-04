import {
	guardAfterHook,
	type LimitDoc,
	pruneExpired,
	TimeBudget,
	typedStore,
	withinLimit,
} from "@matterandmotion/emdash-plugin-toolkit";
import type {
	ContentPublishStateChangeEvent,
	CronEvent,
	PluginContext,
	SandboxedPlugin,
} from "emdash/plugin";
import { pluginResponse } from "emdash/plugin";
import { chooseMailer, deliveryMethod, type Mailer } from "./mailer.js";
import { confirmationMessage } from "./messages.js";
import {
	type DrainDeps,
	drainOnce,
	isRecent,
	type Notice,
	newNotice,
	noticeId,
} from "./notices.js";
import { describeScope, isAllowedScope, scopesForEntry } from "./scopes.js";
import { loadSettings, type NotifySettings, sendingProblems } from "./settings.js";
import {
	activate,
	listForEmail,
	requestSubscription,
	type Subscription,
	type SubscriptionStatus,
	setStatus,
	subscribeConfirmed,
} from "./subscriptions.js";
import {
	hashIp,
	linkKey,
	maskEmail,
	normalizeEmail,
	signToken,
	subscriptionId,
	verifyToken,
} from "./tokens.js";
import { readDeliveryEvent, verifySvixSignature } from "./webhook.js";

const DRAIN_TASK = "drain";
const SUBSCRIBE_LIMIT_PER_HOUR = 10;
/**
 * Pages of readers per cron run. With Resend a page is one batch of 100 and
 * costs three bridge calls (sandbox limit: 30); the site's email is limited by
 * the run's time budget instead.
 */
const MAX_BATCHES = 6;

function stores(ctx: PluginContext) {
	return {
		subscriptions: typedStore<Subscription>(ctx.storage.subscriptions),
		notices: typedStore<Notice>(ctx.storage.notices),
		limits: typedStore<LimitDoc>(ctx.storage.limits),
	};
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function withToken(url: string, token: string): string {
	return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function pageUrl(ctx: PluginContext, pathOrUrl: string, token: string): string {
	return withToken(/^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : ctx.url(pathOrUrl), token);
}

function routeUrl(ctx: PluginContext, route: string): string {
	return ctx.url(`/_emdash/api/plugins/${ctx.plugin.id}/${route}`);
}

function text(status: number, body: string, headers: Record<string, string> = {}) {
	return pluginResponse({
		status,
		headers: { "content-type": "text/plain; charset=utf-8", ...headers },
		body: { kind: "text", value: body },
	});
}

function tokenFromUrl(url: string): string | null {
	try {
		return new URL(url).searchParams.get("token");
	} catch {
		return null;
	}
}

function siteName(ctx: PluginContext): string {
	return ctx.site.name || new URL(ctx.site.url).hostname;
}

// ── Publishing ─────────────────────────────────────────────────────────────

async function queueNotice(event: ContentPublishStateChangeEvent, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.collections.includes(event.collection)) return;
	const content = event.content;
	const data = record(content.data);
	const entryId = typeof content.id === "string" ? content.id : null;
	if (!entryId) return;

	const now = new Date();
	if (!isRecent(content.publishedAt, now.getTime(), settings.recencyHours)) {
		ctx.log.info("Not announcing an entry published before the recency window", {
			collection: event.collection,
			id: entryId,
		});
		return;
	}
	const series =
		typeof data[settings.seriesField] === "string" ? (data[settings.seriesField] as string) : null;
	const slug = typeof content.slug === "string" ? content.slug : entryId;
	const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : slug;
	const url = (await ctx.content?.getPublicUrl?.(event.collection, entryId)) ?? ctx.site.url;

	// Insert-if-absent: a republished entry already has a notice and is never sent twice.
	const created = await stores(ctx).notices.compareAndSet(
		noticeId(event.collection, entryId),
		null,
		newNotice({
			collection: event.collection,
			entryId,
			title,
			url: /^https?:\/\//i.test(url) ? url : ctx.url(url),
			series,
			scopes: scopesForEntry(event.collection, series),
			now,
		}),
	);
	if (created.applied)
		ctx.log.info("Queued an email notice", { collection: event.collection, id: entryId });
}

/** Whether the site can send email itself (EmDash's email settings, such as SMTP). */
function hasSiteEmail(ctx: PluginContext): boolean {
	return Boolean(ctx.email);
}

function drainDeps(ctx: PluginContext, settings: NotifySettings, mailer: Mailer): DrainDeps {
	const { notices, subscriptions } = stores(ctx);
	const content = ctx.content;
	if (!content) throw new Error("content:read is required");
	return {
		notices,
		subscriptions,
		content,
		mailer,
		settings,
		linkKey: () => linkKey(ctx.kv),
		siteName: siteName(ctx),
		pageUrl: (path, token) => pageUrl(ctx, path, token),
		unsubscribeUrl: (token) => withToken(routeUrl(ctx, "unsubscribe"), token),
		now: () => new Date(),
	};
}

async function runDrain(event: CronEvent, ctx: PluginContext) {
	if (event.name !== DRAIN_TASK) return;
	const settings = await loadSettings(ctx.settings);
	const now = Date.now();
	if (new Date(now).getUTCMinutes() % 15 === 0) await pruneExpired(stores(ctx).limits, now);
	if (sendingProblems(settings, hasSiteEmail(ctx)).length > 0) return;
	const mailer = chooseMailer(settings, ctx);
	if (!mailer) return;
	const result = await drainOnce(
		drainDeps(ctx, settings, mailer),
		new TimeBudget(15_000),
		MAX_BATCHES,
	);
	if (result.state === "failed") {
		ctx.log.error("A notice failed and won't be retried; see the stats route", result);
	} else if (result.state !== "idle") {
		ctx.log.info("Notice drain", result);
	}
}

// ── Public routes ──────────────────────────────────────────────────────────

async function subscribeRoute(
	input: unknown,
	ip: string | null,
	ctx: PluginContext,
): Promise<{ ok: boolean; error?: string }> {
	const body = record(input);
	// Honeypot: real visitors never fill in a hidden "website" field.
	if (typeof body.website === "string" && body.website !== "") return { ok: true };
	const settings = await loadSettings(ctx.settings);
	const mailer = chooseMailer(settings, ctx);
	if (!mailer || sendingProblems(settings, hasSiteEmail(ctx)).length > 0) {
		return { ok: false, error: "not-configured" };
	}
	const email = normalizeEmail(body.email);
	if (!email) return { ok: false, error: "invalid-email" };
	const scope = body.scope === undefined || body.scope === "" ? "all" : body.scope;
	if (typeof scope !== "string" || !isAllowedScope(scope, settings.collections)) {
		return { ok: false, error: "invalid-scope" };
	}

	const key = await linkKey(ctx.kv);
	const now = new Date();
	if (
		ip &&
		!(await withinLimit(
			stores(ctx).limits,
			`ip:${await hashIp(key, ip)}`,
			SUBSCRIBE_LIMIT_PER_HOUR,
			{ now: now.getTime() },
		))
	) {
		return { ok: false, error: "rate-limited" };
	}
	const { id, outcome } = await requestSubscription(stores(ctx).subscriptions, email, scope, now);
	// Already-active and throttled requests answer the same as new ones, so
	// the form can't be used to find out who is subscribed.
	if (outcome !== "send-confirmation") return { ok: true };

	const token = await signToken(key, id);
	const message = confirmationMessage({
		site: siteName(ctx),
		scopeLabel: describeScope(scope),
		confirmUrl: pageUrl(ctx, settings.confirmPath, token),
	});
	const sent = await mailer.sendOne(
		{ from: settings.fromAddress, to: email, replyTo: settings.replyTo || undefined, ...message },
		`confirm/${id}/${now.toISOString().slice(0, 15)}`,
	);
	if (!sent.ok) {
		ctx.log.error("Couldn't send a confirmation email", { error: sent.error });
		return { ok: false, error: "send-failed" };
	}
	return { ok: true };
}

type ManageAction = "list" | "unsubscribe" | "unsubscribe-all" | "subscribe";

async function manageRoute(input: unknown, ctx: PluginContext) {
	const body = record(input);
	const key = await linkKey(ctx.kv);
	const id = await verifyToken(key, body.token);
	const { subscriptions } = stores(ctx);
	const own = id ? await subscriptions.get(id) : null;
	if (!id || !own) return { ok: false as const, error: "invalid-token" };

	const action = (typeof body.action === "string" ? body.action : "list") as ManageAction;
	const now = new Date();
	const settings = await loadSettings(ctx.settings);
	let all = await listForEmail(subscriptions, own.email);
	if (action === "unsubscribe") {
		const scope = typeof body.scope === "string" ? body.scope : own.scope;
		const targetId = await subscriptionId(own.email, scope);
		await setStatus(
			subscriptions,
			all.filter((item) => item.id === targetId),
			"unsubscribed",
			now,
		);
	} else if (action === "unsubscribe-all") {
		await setStatus(subscriptions, all, "unsubscribed", now);
	} else if (action === "subscribe") {
		if (typeof body.scope !== "string" || !isAllowedScope(body.scope, settings.collections)) {
			return { ok: false as const, error: "invalid-scope" };
		}
		await subscribeConfirmed(subscriptions, own.email, body.scope, now);
	} else if (action !== "list") {
		return { ok: false as const, error: "invalid-action" };
	}
	if (action !== "list") all = await listForEmail(subscriptions, own.email);
	return {
		ok: true as const,
		email: maskEmail(own.email),
		subscriptions: all.map(({ data }) => ({
			scope: data.scope,
			label: describeScope(data.scope),
			status: data.status,
		})),
	};
}

// ── Plugin ─────────────────────────────────────────────────────────────────

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:activate": {
			errorPolicy: "continue",
			handler: guardAfterHook("notify activation", async (_event, ctx: PluginContext) => {
				await ctx.cron?.schedule(DRAIN_TASK, { schedule: "* * * * *" });
				for (const problem of sendingProblems(
					await loadSettings(ctx.settings),
					hasSiteEmail(ctx),
				)) {
					ctx.log.warn(`Email notifications are off: ${problem}`);
				}
			}),
		},

		"content:afterPublish": {
			// Early, so later plugins' failures can't delay queueing.
			priority: 10,
			timeout: 4000,
			errorPolicy: "continue",
			handler: guardAfterHook("notice queueing", queueNotice),
		},

		cron: {
			timeout: 20_000,
			errorPolicy: "continue",
			handler: guardAfterHook("notice drain", runDrain),
		},
	},

	routes: {
		/** POST { email, scope?, website? } → { ok, error? }. Sends a confirmation email. */
		subscribe: {
			public: true,
			methods: ["POST"],
			request: { body: "json" },
			handler: async (routeCtx, ctx) => {
				const meta = record(routeCtx.requestMeta);
				const ip = typeof meta.ip === "string" && meta.ip ? meta.ip : null;
				return subscribeRoute(routeCtx.input, ip, ctx);
			},
		},

		/** POST { token } → { ok, scope, label, email } once the subscription is active. */
		confirm: {
			public: true,
			methods: ["POST"],
			request: { body: "json" },
			handler: async (routeCtx, ctx) => {
				const key = await linkKey(ctx.kv);
				const id = await verifyToken(key, record(routeCtx.input).token);
				const active = id ? await activate(stores(ctx).subscriptions, id, new Date()) : null;
				if (!active) return { ok: false, error: "invalid-token" };
				return {
					ok: true,
					scope: active.scope,
					label: describeScope(active.scope),
					email: maskEmail(active.email),
				};
			},
		},

		/**
		 * POST { token, action?, scope? } → the address's subscriptions. Actions:
		 * list (default), unsubscribe (this or `scope`), unsubscribe-all, subscribe (`scope`).
		 */
		manage: {
			public: true,
			methods: ["POST"],
			request: { body: "json" },
			handler: async (routeCtx, ctx) => manageRoute(routeCtx.input, ctx),
		},

		/**
		 * The List-Unsubscribe target. POST (RFC 8058 one-click, sent by mail apps)
		 * unsubscribes; GET (a person opening the link) redirects to the manage page,
		 * so link scanners can't unsubscribe anyone.
		 */
		unsubscribe: {
			public: true,
			methods: ["GET", "POST"],
			request: { body: "text" },
			response: "raw",
			handler: async (routeCtx, ctx) => {
				const token = tokenFromUrl(routeCtx.request.url);
				const key = await linkKey(ctx.kv);
				const id = await verifyToken(key, token);
				if (!id || !token) return text(400, "This unsubscribe link isn't valid.");
				if (routeCtx.request.method === "GET") {
					const settings = await loadSettings(ctx.settings);
					return text(303, "See the manage page.", {
						location: pageUrl(ctx, settings.managePath, token),
					});
				}
				const { subscriptions } = stores(ctx);
				const current = await subscriptions.get(id);
				if (current)
					await setStatus(subscriptions, [{ id, data: current }], "unsubscribed", new Date());
				return text(200, "You're unsubscribed.");
			},
		},

		/** Resend webhook for email.bounced and email.complained (signed with Svix). */
		"webhooks/resend": {
			public: true,
			methods: ["POST"],
			request: { body: "bytes", headers: ["svix-id", "svix-timestamp", "svix-signature"] },
			response: "raw",
			handler: async (routeCtx, ctx) => {
				const settings = await loadSettings(ctx.settings);
				const headers = routeCtx.request.headers;
				const body = routeCtx.input instanceof Uint8Array ? routeCtx.input : new Uint8Array();
				const valid = await verifySvixSignature(
					settings.resendWebhookSecret,
					{
						id: headers["svix-id"],
						timestamp: headers["svix-timestamp"],
						signature: headers["svix-signature"],
					},
					body,
				);
				if (!valid) return text(401, "Invalid signature.");

				let payload: unknown;
				try {
					payload = JSON.parse(new TextDecoder().decode(body));
				} catch {
					return text(400, "Invalid JSON.");
				}
				const event = readDeliveryEvent(payload);
				if (event.kind === "ignored") return text(200, "Ignored.");
				const status: SubscriptionStatus = event.kind === "bounced" ? "bounced" : "complained";
				const { subscriptions } = stores(ctx);
				let changed = 0;
				for (const raw of event.emails.slice(0, 10)) {
					const email = normalizeEmail(raw);
					if (!email) continue;
					changed += await setStatus(
						subscriptions,
						await listForEmail(subscriptions, email),
						status,
						new Date(),
					);
				}
				ctx.log.info("Delivery event", { kind: event.kind, changed });
				return text(200, "OK.");
			},
		},

		// ── Admin (administrators and site code only) ─────────────────────

		/** Setup problems, subscriber counts and recent notices. */
		stats: {
			permission: "plugins:manage",
			handler: async (_routeCtx, ctx) => {
				const settings = await loadSettings(ctx.settings);
				const { subscriptions, notices } = stores(ctx);
				const statuses: SubscriptionStatus[] = [
					"active",
					"pending",
					"unsubscribed",
					"bounced",
					"complained",
				];
				const counts = Object.fromEntries(
					await Promise.all(
						statuses.map(async (status) => [status, await subscriptions.count({ status })]),
					),
				);
				const recent = await notices.query({ orderBy: { createdAt: "desc" }, limit: 10 });
				return {
					problems: sendingProblems(settings, hasSiteEmail(ctx)),
					delivery: deliveryMethod(settings, hasSiteEmail(ctx)),
					collections: settings.collections,
					subscriptions: counts,
					notices: recent.items.map(({ id, data }) => ({
						id,
						title: data.title,
						status: data.status,
						sent: data.sent,
						createdAt: data.createdAt,
						finishedAt: data.finishedAt,
						lastError: data.lastError,
					})),
				};
			},
		},

		/** POST { cursor? } → a page of 100 subscriptions, for backups and moving providers. */
		export: {
			permission: "plugins:manage",
			handler: async (routeCtx, ctx) => {
				const cursor = record(routeCtx.input).cursor;
				const page = await stores(ctx).subscriptions.query({
					orderBy: { email: "asc" },
					limit: 100,
					...(typeof cursor === "string" && cursor ? { cursor } : {}),
				});
				return {
					items: page.items.map(({ data }) => data),
					cursor: page.hasMore ? (page.cursor ?? null) : null,
				};
			},
		},

		/**
		 * Hub-only: `{ email, userId? }` → the address's subscriptions, without
		 * link tokens. Subscriptions are keyed by address, so `userId` is ignored.
		 */
		"account/export": {
			permission: "plugins:manage",
			handler: async (routeCtx, ctx) => {
				const email = normalizeEmail(record(routeCtx.input).email);
				if (!email) return { ok: true, data: { email: null, subscriptions: [] } };
				const items = await listForEmail(stores(ctx).subscriptions, email);
				return {
					ok: true,
					data: {
						email,
						subscriptions: items.map(({ data }) => ({
							scope: data.scope,
							label: describeScope(data.scope),
							status: data.status,
							createdAt: data.createdAt,
							updatedAt: data.updatedAt,
							confirmedAt: data.confirmedAt,
							confirmationSentAt: data.confirmationSentAt,
						})),
					},
				};
			},
		},

		/**
		 * Hub-only: `{ email, userId? }` → deletes every subscription for the
		 * address: `{ ok: true, deleted: { subscriptions } }`. Idempotent.
		 */
		"account/purge": {
			permission: "plugins:manage",
			handler: async (routeCtx, ctx) => {
				const email = normalizeEmail(record(routeCtx.input).email);
				if (!email) return { ok: true, deleted: { subscriptions: 0 } };
				const { subscriptions } = stores(ctx);
				const items = await listForEmail(subscriptions, email);
				const deleted =
					items.length > 0 ? await subscriptions.deleteMany(items.map((item) => item.id)) : 0;
				return { ok: true, deleted: { subscriptions: deleted } };
			},
		},
	},
};

export default plugin;
