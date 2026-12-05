#!/usr/bin/env node
// End-to-end check of supporter early-access emails on the demo site's dev
// server (Node, console email): emdash-releases says what opened, the
// supporters come from emdash-payments, and emdash-notify sends, joined by the
// mm-supporter-emails task plugin.
//
//   node e2e/supporter-emails-e2e.mjs --start            # own dev server on port 5070, fresh database
//   node e2e/supporter-emails-e2e.mjs --base http://127.0.0.1:5070   # a dev server you started
//
// A dev server you start yourself needs a fresh database in
// fixtures/demo-site/.e2e/supporter-emails (the script writes payments'
// storage there) and EMDASH_SITE_URL set to its address.
//
// The script starts the task (its first run only records the time), gives
// three addresses a supporter membership by writing payments' storage in the
// dev database (written before payments had `grants/manual`), one of them opted out
// and one lapsed, then schedules an episode whose early access has already
// started and one whose early access is weeks away. It runs the task, runs it
// again, and runs it once more from an earlier watermark; waits for notify's
// sending task; and checks that the supporter got exactly one email, with the
// title and the early link but no episode text, that nobody else got one,
// and that it stays one after another sending cycle. Finally the supporter
// stops these emails from the email's link, and a re-run queues nothing.
//
// It takes about four minutes: the task reads up to a minute behind (so it
// never misses an entry being saved), and notify sends once a minute.
//
// Exit code: 0 when every check passes, 1 otherwise.
import { DatabaseSync } from "node:sqlite";
import {
	checker,
	clearDevEmails,
	DEMO_SITE,
	devAdminToken,
	devEmails,
	parseCli,
	request,
	sleep,
	startDevServer,
} from "./lib.mjs";

const cli = parseCli({ port: "5070" });
const dataDir = `${DEMO_SITE}.e2e/supporter-emails`;
// Emails need absolute links, so the site needs its address (notify refuses
// to queue supporter emails without one). A server you start yourself needs
// EMDASH_SITE_URL set the same way.
if (cli.start) process.env.EMDASH_SITE_URL ??= `http://127.0.0.1:${cli.port}`;
const server = cli.start ? await startDevServer({ port: cli.port, dataDir }) : null;
const base = server?.base ?? cli.base;
const { check, summary } = checker();
const PLUGINS = "/_emdash/api/plugins";
const stamp = Date.now().toString(36);
const SUPPORTER = `supporter-${stamp}@example.test`;
const OPTED_OUT = `optout-${stamp}@example.test`;
const LAPSED = `lapsed-${stamp}@example.test`;
const CANARY = `EARLYBODY${stamp.toUpperCase()}`;
const DAY = 86_400_000;

let admin;

async function api(method, path, json) {
	const r = await request(base, method, path, { bearer: admin, json, csrf: true });
	if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
	return r.json?.data;
}

const runTask = () => api("POST", `${PLUGINS}/mm-supporter-emails/run`, {});

const block = (text) => [
	{
		_type: "block",
		_key: `k${Math.random().toString(36).slice(2, 8)}`,
		style: "normal",
		markDefs: [],
		children: [{ _type: "span", _key: "s1", text, marks: [] }],
	},
];

/** Writes documents into a plugin's storage in the dev database. */
function writeStorage(pluginId, docs) {
	const db = new DatabaseSync(`${dataDir}/data.db`);
	try {
		const columns = db
			.prepare("PRAGMA table_info(_plugin_storage)")
			.all()
			.map((row) => row.name);
		const now = new Date().toISOString();
		for (const [collection, id, data] of docs) {
			const values = {
				plugin_id: pluginId,
				collection,
				id,
				data: JSON.stringify(data),
				created_at: now,
				updated_at: now,
				...(columns.includes("revision") ? { revision: crypto.randomUUID() } : {}),
			};
			const names = Object.keys(values);
			db.prepare(
				`INSERT OR REPLACE INTO _plugin_storage (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
			).run(...Object.values(values));
		}
	} finally {
		db.close();
	}
}

/** A Stripe membership as payments' webhooks would store it. */
function membership(n, email, { price = "price_e2eBasic", ended = false, userId = null } = {}) {
	const customer = `stripe:cus_e2e${stamp}${n}`;
	return [
		[
			"customers",
			customer,
			{
				provider: "stripe",
				providerId: `cus_e2e${stamp}${n}`,
				email,
				userId,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
		],
		[
			"grants",
			`stripe:sub_e2e${stamp}${n}`,
			{
				provider: "stripe",
				kind: "subscription",
				sourceId: `sub_e2e${stamp}${n}`,
				customer,
				refs: [`stripe:${price}`],
				status: ended ? "ended" : "active",
				providerStatus: ended ? "canceled" : "active",
				validUntil: new Date(Date.now() + (ended ? -DAY : 30 * DAY)).toISOString(),
				periodEnd: null,
				cancelAtPeriodEnd: false,
				sourceUpdatedAt: 1,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
		],
	];
}

const emailsTo = async (address) =>
	(await devEmails(base, admin)).filter((mail) => mail.message.to === address);

/** Moves the task's watermark back, as if it ran again over the same time. */
async function rewindTask(since) {
	const taken = await api("POST", `${PLUGINS}/mm-notify/supporters/task`, { action: "take" });
	if (!taken?.ok) throw new Error(`couldn't take the task: ${JSON.stringify(taken)}`);
	const saved = await api("POST", `${PLUGINS}/mm-notify/supporters/task`, {
		action: "save",
		lease: taken.lease,
		task: { v: 1, since, pass: null },
		release: true,
	});
	if (!saved?.ok) throw new Error(`couldn't rewind the task: ${JSON.stringify(saved)}`);
}

try {
	admin = await devAdminToken(base);
	await request(base, "GET", "/");

	// 1. The first run only records when the task started.
	const first = await runTask();
	check(
		"the task's first run records the time and sends nothing",
		first?.state === "started",
		first,
	);
	const startedAt = first?.since;

	// 2. Supporters: a "supporter" tier (the demo series' early-access tier),
	// two active memberships and a lapsed one; one reader opted out.
	await api("POST", `${PLUGINS}/mm-payments/tiers/save`, {
		slug: "supporter",
		name: "Supporter",
		rank: 1,
		stripePrices: ["price_e2eBasic"],
	});
	writeStorage("mm-payments", [
		...membership(1, SUPPORTER),
		...membership(2, OPTED_OUT, { userId: `user-optout-${stamp}` }),
		...membership(3, LAPSED, { ended: true }),
		[
			"preferences",
			`user-optout-${stamp}`,
			{
				userId: `user-optout-${stamp}`,
				email: OPTED_OUT,
				supporterEmails: false,
				updatedAt: new Date().toISOString(),
			},
		],
	]);
	const listed = await api("POST", `${PLUGINS}/mm-payments/supporters/list`, {
		tier: "supporter",
	});
	const listedEmails = (listed?.supporters ?? []).map((s) => s.email);
	check(
		"payments lists the active supporter, without the opted-out and lapsed ones",
		listedEmails.includes(SUPPORTER) &&
			!listedEmails.includes(OPTED_OUT) &&
			!listedEmails.includes(LAPSED),
		listed,
	);
	await clearDevEmails(base, admin);

	// 3. An episode whose early access has started (the demo series gives 7
	// days; it's public in 2), and one whose early access is weeks away.
	const create = async (slug, title, number) =>
		(
			await api("POST", "/_emdash/api/content/episodes", {
				slug,
				data: {
					title,
					content: block(`The episode itself: ${CANARY}`),
					series: "the-long-road",
					number,
				},
			})
		).item;
	const open = await create(`early-mail-${stamp}`, `Early mail ${stamp}`, 950);
	const waiting = await create(`later-mail-${stamp}`, `Later mail ${stamp}`, 951);
	await api("POST", `/_emdash/api/content/episodes/${open.id}/schedule`, {
		scheduledAt: new Date(Date.now() + 2 * DAY).toISOString(),
	});
	await api("POST", `/_emdash/api/content/episodes/${waiting.id}/schedule`, {
		scheduledAt: new Date(Date.now() + 40 * DAY).toISOString(),
	});
	const early = await request(base, "GET", `/early/${open.slug}`);
	check(
		"the early page knows the open episode (locked for an anonymous visitor)",
		early.status === 200 && /data-state="locked"/.test(early.text),
		early.status,
	);

	// 4. The task reads up to a minute behind, so an entry being saved is never skipped.
	console.log("     waiting 65 s for the task's one-minute lag…");
	await sleep(65_000);
	const second = await runTask();
	check(
		"the next run queues the open episode for one supporter",
		second?.state === "done" && second.entries === 1 && second.queued === 1,
		second,
	);
	const third = await runTask();
	check(
		"running again right away queues nothing",
		third?.state === "done" && third.entries === 0,
		third,
	);
	await rewindTask(startedAt);
	const again = await runTask();
	check(
		"running again over the same time queues nobody twice",
		again?.state === "done" && again.entries === 1 && again.queued === 0,
		again,
	);

	// 5. notify's sending task runs every minute.
	let mails = [];
	for (let i = 0; i < 75 && mails.length === 0; i++) {
		await sleep(2000);
		mails = await emailsTo(SUPPORTER);
	}
	check("the supporter gets the email", mails.length === 1, mails.length);
	const mail = mails[0]?.message ?? {};
	check(
		"the subject names the episode",
		mail.subject === `Early access: Early mail ${stamp}`,
		mail.subject,
	);
	check(
		"it links to the early page, says why it came and how to stop",
		mail.text?.includes(`${base}/early/${open.slug}`) &&
			mail.text?.includes("You're receiving this because you're a supporter of") &&
			/Stop these emails: http\S+\/subscribe\/manage\?token=/.test(mail.text ?? ""),
		mail.text,
	);
	check("no episode text in the email", !`${mail.text ?? ""}${mail.html ?? ""}`.includes(CANARY));
	check(
		"nobody else got one (opted out, lapsed)",
		(await emailsTo(OPTED_OUT)).length === 0 && (await emailsTo(LAPSED)).length === 0,
	);
	check(
		"no email about the episode still waiting for early access",
		!(await devEmails(base, admin)).some((m) => m.message.subject?.includes("Later mail")),
	);

	console.log("     waiting 65 s for another sending cycle…");
	await sleep(65_000);
	check("still exactly one email after another cycle", (await emailsTo(SUPPORTER)).length === 1);

	// 6. The supporter stops these emails from the link; a re-run skips them.
	const token = /manage\?token=([a-z0-9.]+)/.exec(mail.text ?? "")?.[1];
	const unsubscribe = await request(
		base,
		"POST",
		`${PLUGINS}/mm-notify/unsubscribe?token=${token}`,
		{ headers: { "content-type": "application/x-www-form-urlencoded" }, origin: false },
	);
	check("one click stops supporter emails", unsubscribe.status === 200, unsubscribe.status);
	const manage = await request(base, "GET", `/subscribe/manage?token=${token}`);
	check(
		"the manage page shows supporter emails as stopped",
		/emails for supporters: unsubscribed/.test(manage.text),
	);
	await rewindTask(startedAt);
	await api("POST", `${PLUGINS}/mm-notify/supporters/task`, { action: "read" });
	const optedOut = await runTask();
	check(
		"after that, a re-run queues nothing for them",
		optedOut?.state === "done" && optedOut.queued === 0,
		optedOut,
	);
} catch (error) {
	check(`unexpected error: ${error instanceof Error ? error.message : String(error)}`, false);
} finally {
	server?.stop();
}

const { passed, failed } = summary();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0 && server) console.log(server.output().slice(-3000));
process.exit(failed > 0 ? 1 : 0);
