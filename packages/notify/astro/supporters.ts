/**
 * Supporter early-access emails, composed by trusted site code.
 *
 * Plugins can't call each other, so this runs in the site, calling three
 * plugins' hub-only routes in-process:
 *
 * 1. `emdash-releases` `gated/opened`: early-access entries that opened since
 *    the last run (title, slug, tier; no content);
 * 2. `emdash-payments` `supporters/list`: the supporters holding each entry's
 *    tier (opted-out readers and revoked memberships left out);
 * 3. `emdash-notify` `supporters/queue`: one message per entry, sent by
 *    notify's own queue, at most once per address and per reader.
 *
 * Progress (a watermark, and where a run stopped) lives in notify
 * (`supporters/task`), under a lease, so runs never overlap and a run cut
 * short continues where it stopped. The first run only records the time:
 * entries that opened before it aren't emailed.
 *
 * Call `sendSupporterEmails()` from anything periodic: a Cloudflare Worker's
 * `scheduled()` (extend `EmDashWorker`), a Node scheduler, or the
 * `supporterEmails()` plugin from `@matterandmotion/emdash-notify/supporters`,
 * which runs it on EmDash's own cron on both targets.
 *
 * Shipped as TypeScript source; the site's Vite compiles it.
 */

/** The part of EmDash's runtime that calls plugin routes in-process. */
export interface PluginCaller {
	handlePluginApiRoute(
		pluginId: string,
		method: string,
		path: string,
		request: Request,
	): Promise<{ success: boolean; data?: unknown; error?: { code?: string; message?: string } }>;
}

/** An entry `gated/opened` lists. */
export interface OpenedEntry {
	collection: string;
	id: string;
	slug: string | null;
	series: string | null;
	title: string | null;
	tier: string | null;
	earlyAccessAt: string;
	releaseAt: string | null;
	openAt: string;
}

export interface SupporterEmailOptions {
	/** Plugin IDs, for registry installs (`r_…`). Defaults: `mm-releases`, `mm-payments`, `mm-notify`. */
	releases?: string;
	payments?: string;
	notify?: string;
	/**
	 * The early-access page, with `{collection}`, `{id}`, `{slug}` and
	 * `{series}` filled in. Default `/early/{slug}`. An entry missing a value
	 * the pattern needs is skipped.
	 */
	earlyPath?: string;
	/** Builds the link instead of `earlyPath` (code only; plugin options must be JSON). */
	link?: (entry: OpenedEntry) => string | null;
	/**
	 * The tier to email when an entry, its series and the releases settings
	 * name none. Default: every supporter, whatever their tier.
	 */
	defaultTier?: string | null;
	/** Subject, with `{title}` and `{site}`. Default `Early access: {title}`. */
	subject?: string;
	/** The line above the title. */
	intro?: string;
	/** Stop starting new work after this many milliseconds. Default 25 seconds. */
	timeBudgetMs?: number;
	/** For tests. */
	now?: () => number;
}

export type SupporterEmailsResult =
	/** The first run: nothing sent; later runs email entries that open after `since`. */
	| { state: "started"; since: string }
	/** Everything that opened up to `since` is queued. */
	| { state: "done"; since: string; entries: number; queued: number }
	/** Out of time; the next run carries on. */
	| { state: "partial"; since: string; entries: number; queued: number }
	/** Another run is in progress. */
	| { state: "busy" }
	/** `emdash-payments` has supporter emails turned off; the watermark still moves on. */
	| { state: "disabled"; since: string }
	/** `emdash-notify` can't send email yet; nothing is skipped, the next run tries again. */
	| { state: "not-configured" }
	/** A plugin is missing or failed; the next run tries again. */
	| { state: "unavailable"; plugin: string; route: string; code: string };

export const DEFAULT_EARLY_PATH = "/early/{slug}";
export const DEFAULT_SUBJECT = "Early access: {title}";
export const DEFAULT_INTRO = "Supporters can read this before everyone else:";
const OPENED_PAGE = 10;
/** How far behind now the first run starts (matches `gated/opened`'s default). */
const LAG_MS = 60_000;

/** Stored in notify between runs. */
interface TaskState {
	v: 1;
	/** Entries that opened up to here are done. */
	since: string;
	/** The pass in progress: entries that opened in `(since, until]`. */
	pass: {
		until: string;
		/** `gated/opened` cursor of the current page. */
		cursor: string | null;
		/** Entries of the current page already queued. */
		done: string[];
		/** The entry being queued, and the `supporters/list` cursor reached. */
		entry: { key: string; cursor: string } | null;
	} | null;
}

type Outcome = { ok: true; data: Record<string, unknown> } | { ok: false; code: string };

async function call(
	caller: PluginCaller,
	pluginId: string,
	route: string,
	body: Record<string, unknown>,
): Promise<Outcome> {
	try {
		const result = await caller.handlePluginApiRoute(
			pluginId,
			"POST",
			`/${route}`,
			new Request(`http://localhost/_emdash/api/plugins/${pluginId}/${route}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		if (!result.success) return { ok: false, code: result.error?.code ?? "ERROR" };
		const data = result.data;
		return typeof data === "object" && data !== null
			? { ok: true, data: data as Record<string, unknown> }
			: { ok: false, code: "INVALID_RESPONSE" };
	} catch (error) {
		return { ok: false, code: error instanceof Error ? error.message.slice(0, 200) : "ERROR" };
	}
}

function readState(value: unknown): TaskState | null {
	if (typeof value !== "object" || value === null) return null;
	const state = value as Partial<TaskState>;
	if (state.v !== 1 || typeof state.since !== "string" || Number.isNaN(Date.parse(state.since))) {
		return null;
	}
	return { v: 1, since: state.since, pass: state.pass ?? null };
}

/** Fills `{collection}`, `{id}`, `{slug}` and `{series}`; null when a needed value is missing. */
export function fillPath(pattern: string, entry: OpenedEntry): string | null {
	let missing = false;
	const path = pattern.replace(/\{(collection|id|slug|series)\}/g, (_match, name: string) => {
		const value = entry[name as "collection" | "id" | "slug" | "series"];
		if (!value) {
			missing = true;
			return "";
		}
		return encodeURIComponent(value);
	});
	return missing ? null : path;
}

/**
 * One run: queues an email to the right supporters for each early-access
 * entry that opened since the last run. Safe to call often and to repeat:
 * nobody gets an entry's email twice.
 */
export async function runSupporterEmails(
	caller: PluginCaller,
	options: SupporterEmailOptions = {},
): Promise<SupporterEmailsResult> {
	const ids = {
		releases: options.releases ?? "mm-releases",
		payments: options.payments ?? "mm-payments",
		notify: options.notify ?? "mm-notify",
	};
	const now = options.now ?? Date.now;
	const deadline = now() + (options.timeBudgetMs ?? 25_000);
	const outOfTime = () => now() >= deadline;
	const link =
		options.link ??
		((entry: OpenedEntry) => fillPath(options.earlyPath ?? DEFAULT_EARLY_PATH, entry));
	const unavailable = (plugin: string, route: string, code: string): SupporterEmailsResult => ({
		state: "unavailable",
		plugin,
		route,
		code,
	});

	const taken = await call(caller, ids.notify, "supporters/task", { action: "take" });
	if (!taken.ok) return unavailable(ids.notify, "supporters/task", taken.code);
	if (taken.data.ok !== true) {
		return taken.data.error === "busy"
			? { state: "busy" }
			: unavailable(ids.notify, "supporters/task", String(taken.data.error));
	}
	const lease = String(taken.data.lease);
	let state = readState(taken.data.task);
	const save = async (release = false) => {
		const saved = await call(caller, ids.notify, "supporters/task", {
			action: "save",
			lease,
			task: state,
			release,
		});
		return saved.ok && saved.data.ok === true;
	};
	let finished = false;
	const finish = async <T extends SupporterEmailsResult>(result: T): Promise<T> => {
		finished = true;
		await save(true);
		return result;
	};

	try {
		if (!state) {
			state = { v: 1, since: new Date(now() - LAG_MS).toISOString(), pass: null };
			return await finish({ state: "started", since: state.since });
		}
		let entries = 0;
		let queued = 0;
		let cursorResets = 0;
		for (;;) {
			if (outOfTime())
				return await finish({ state: "partial", since: state.since, entries, queued });
			const pass = state.pass;
			const page = await call(caller, ids.releases, "gated/opened", {
				since: state.since,
				limit: OPENED_PAGE,
				...(pass ? { until: pass.until, ...(pass.cursor ? { cursor: pass.cursor } : {}) } : {}),
			});
			if (!page.ok) return await finish(unavailable(ids.releases, "gated/opened", page.code));
			if (page.data.ok !== true) {
				// A cursor the store no longer accepts: start the pass again (the dedupe holds).
				if (page.data.error === "invalid-cursor" && pass && cursorResets++ === 0) {
					pass.cursor = null;
					pass.done = [];
					pass.entry = null;
					continue;
				}
				return await finish(unavailable(ids.releases, "gated/opened", String(page.data.error)));
			}
			const current = pass ?? {
				until: String(page.data.until),
				cursor: null,
				done: [],
				entry: null,
			};
			state.pass = current;

			for (const entry of (page.data.items ?? []) as OpenedEntry[]) {
				const key = `early:${entry.collection}:${entry.id}`;
				if (current.done.includes(key)) continue;
				const path = link(entry);
				const tier = entry.tier ?? options.defaultTier ?? null;
				let cursor = current.entry?.key === key ? current.entry.cursor : null;
				const skip = !path;
				const seenEmails = new Set<string>();
				const seenUsers = new Set<string>();
				while (!skip) {
					if (outOfTime()) {
						current.entry = cursor ? { key, cursor } : null;
						return await finish({ state: "partial", since: state.since, entries, queued });
					}
					const list = await call(caller, ids.payments, "supporters/list", {
						...(tier ? { tier } : {}),
						...(cursor ? { cursor } : {}),
					});
					if (!list.ok)
						return await finish(unavailable(ids.payments, "supporters/list", list.code));
					if (list.data.ok !== true) {
						if (list.data.error === "disabled") {
							// The site turned supporter emails off: nothing to send, ever.
							state = { v: 1, since: current.until, pass: null };
							return await finish({ state: "disabled", since: state.since });
						}
						if (list.data.error === "unknown-tier") break;
						return await finish(
							unavailable(ids.payments, "supporters/list", String(list.data.error)),
						);
					}
					const recipients: Array<{ email: string; userId?: string }> = [];
					for (const supporter of (list.data.supporters ?? []) as Array<{
						email: string | null;
						userId: string | null;
					}>) {
						const email = supporter.email?.toLowerCase();
						if (!email || seenEmails.has(email)) continue;
						if (supporter.userId && seenUsers.has(supporter.userId)) continue;
						seenEmails.add(email);
						if (supporter.userId) seenUsers.add(supporter.userId);
						recipients.push(supporter.userId ? { email, userId: supporter.userId } : { email });
					}
					if (recipients.length > 0) {
						const sent = await call(caller, ids.notify, "supporters/queue", {
							message: {
								key,
								title: entry.title?.trim() || entry.slug || "New for supporters",
								url: path,
								subject: options.subject ?? DEFAULT_SUBJECT,
								intro: options.intro ?? DEFAULT_INTRO,
								expiresAt: entry.releaseAt,
							},
							recipients,
						});
						if (!sent.ok)
							return await finish(unavailable(ids.notify, "supporters/queue", sent.code));
						if (sent.data.ok !== true) {
							return await finish(
								sent.data.error === "not-configured"
									? { state: "not-configured" }
									: unavailable(ids.notify, "supporters/queue", String(sent.data.error)),
							);
						}
						queued += Number(sent.data.queued) || 0;
					}
					cursor =
						typeof list.data.cursor === "string" && list.data.cursor ? list.data.cursor : null;
					if (!cursor) break;
					current.entry = { key, cursor };
					if (!(await save())) return { state: "busy" };
				}
				current.done.push(key);
				current.entry = null;
				entries++;
				if (!(await save())) return { state: "busy" };
			}

			const next =
				typeof page.data.cursor === "string" && page.data.cursor ? page.data.cursor : null;
			if (next) {
				current.cursor = next;
				current.done = [];
				if (!(await save())) return { state: "busy" };
				continue;
			}
			state = { v: 1, since: current.until, pass: null };
			return await finish({ state: "done", since: state.since, entries, queued });
		}
	} finally {
		// An error midway still hands the task back (with the progress saved so far).
		if (!finished) await save(true).catch(() => false);
	}
}

/**
 * `runSupporterEmails` against the site's EmDash runtime, for code that runs
 * outside a page request: a Worker's `scheduled()`, a Node scheduler, or a
 * plugin's cron task.
 */
export async function sendSupporterEmails(
	options: SupporterEmailOptions = {},
): Promise<SupporterEmailsResult> {
	const { withEmDashRuntime } = await import("emdash/middleware");
	return withEmDashRuntime((runtime) =>
		runSupporterEmails(runtime as unknown as PluginCaller, options),
	);
}
