import { beforeEach, describe, expect, it } from "vitest";
import {
	COOLDOWN_MS,
	connectionView,
	PatreonAuth,
	pastedFingerprint,
	sealPair,
	unsealPair,
} from "../src/patreon-auth.js";
import {
	CONNECTION_KEY,
	CONNECTION_TASK,
	forgetHold,
	HOLD_MS,
	type PatreonConnection,
} from "../src/patreon-record.js";
import { campaignMembersUrl, PATREON_TOKEN_URL, patreonClient } from "../src/providers/patreon.js";
import { parseSettings } from "../src/settings.js";
import { type Answer, countingContext, type Doc, hook, type Options } from "./counting.js";
import {
	CAMPAIGN_ID,
	membersPage,
	patreonError,
	RENEWAL,
	RENEWAL_SETTINGS,
	rateLimited,
	renewedPair,
	tokenAnswer,
	tokenError,
} from "./patreon-samples.js";

/**
 * The creator's token, renewed by the plugin: the record, the lease and the
 * revision, imports of pasted values, races, lost leases, refusals and
 * Patreon being busy, against the in-memory context of the budget tests
 * (Patreon has no test mode, so its answers are made up).
 */

const DAY = 86_400_000;
const MEMBERS = campaignMembersUrl(CAMPAIGN_ID, null);
const SECRETS = [
	RENEWAL.clientSecret,
	RENEWAL.accessToken,
	RENEWAL.refreshToken,
	...[1, 2, 3].flatMap((n) => Object.values(renewedPair(n))),
];

function world(
	options: Options & {
		tokens?: Answer[];
		members?: Answer[];
		values?: Record<string, string>;
	} = {},
) {
	const responses = new Map<string, Answer | Answer[]>(options.responses ?? []);
	responses.set(PATREON_TOKEN_URL, options.tokens ?? [{ body: tokenAnswer(1) }]);
	if (options.members) responses.set(MEMBERS, options.members);
	const values = options.values ?? RENEWAL_SETTINGS;
	const created = countingContext({
		...options,
		responses,
		settings: {
			...values,
			patreonWebhookSecret: "pw_budgetSecret1",
			patreonCampaignId: CAMPAIGN_ID,
			alertEmail: "creator@example.com",
			...options.settings,
		},
	});
	const settings = parseSettings(
		Object.entries({ ...values, patreonCampaignId: CAMPAIGN_ID, ...options.settings }).map(
			([key, value]) => ({ key, value }),
		),
	);
	return {
		...created,
		settings,
		responses,
		auth: () => new PatreonAuth(created.ctx, settings),
		record: () => created.doc("connections", CONNECTION_KEY) as PatreonConnection | undefined,
		edit(changes: Partial<PatreonConnection>) {
			const doc = created.doc("connections", CONNECTION_KEY) as Doc;
			created.seed("connections", CONNECTION_KEY, { ...doc, ...changes });
		},
		tokenRequests: () => created.seen.requests.filter((r) => r.url === PATREON_TOKEN_URL),
	};
}

function form(body: string | null) {
	return Object.fromEntries(new URLSearchParams(body ?? ""));
}

/** A world whose pasted values were imported and renewed once (pair 1, 31 days). */
async function imported(options: Parameters<typeof world>[0] = {}) {
	const w = world({ ...options, tokens: [{ body: tokenAnswer(1) }] });
	expect(await w.auth().current()).toBe(renewedPair(1).accessToken);
	if (options.tokens) w.responses.set(PATREON_TOKEN_URL, options.tokens);
	return w;
}

beforeEach(() => forgetHold());

describe("importing pasted values", () => {
	it("stores the pasted pair, renews it at once, and keeps it encrypted", async () => {
		const w = world();
		const auth = w.auth();
		expect(await auth.current()).toBe(renewedPair(1).accessToken);
		expect(auth.renewal).toBe("renewed");

		const [request] = w.tokenRequests();
		expect(request?.method).toBe("POST");
		expect(form(request?.body ?? null)).toEqual({
			grant_type: "refresh_token",
			refresh_token: RENEWAL.refreshToken,
			client_id: RENEWAL.clientId,
			client_secret: RENEWAL.clientSecret,
		});
		expect(request?.url).toBe("https://www.patreon.com/api/oauth2/token");

		const doc = w.record();
		expect(doc).toMatchObject({ state: "ok", revision: 3, leaseId: null, lastError: null });
		expect(Date.parse(doc?.expiresAt ?? "") - Date.now()).toBeGreaterThan(30 * DAY);
		expect(doc?.pasted).toBe(await pastedFingerprint(RENEWAL));
		// Neither the pasted nor the renewed tokens are stored in the clear.
		const stored = JSON.stringify(doc);
		for (const secret of SECRETS) expect(stored).not.toContain(secret);
		expect(await unsealPair(RENEWAL, doc?.sealed ?? null)).toEqual(renewedPair(1));
		// Another client secret can't open it.
		expect(
			await unsealPair(
				{ ...RENEWAL, clientSecret: "clientSecret_other000000" },
				doc?.sealed ?? null,
			),
		).toBeNull();
	});

	it("changes nothing when the same values are saved again", async () => {
		const w = await imported();
		const before = structuredClone(w.record());
		w.counter.calls = 0;
		const auth = w.auth();
		expect(await auth.current()).toBe(renewedPair(1).accessToken);
		expect(w.record()).toEqual(before);
		expect(w.tokenRequests()).toHaveLength(1);
		// One read of the record, nothing else.
		expect(w.counter.calls).toBe(1);
	});

	it("lets newly pasted values win: they clear needs_reconnect and are renewed at once", async () => {
		const w = await imported({ tokens: [{ status: 400, body: tokenError("invalid_grant") }] });
		expect(await w.auth().renewNow()).toBe("refused");
		expect(w.record()).toMatchObject({ state: "needs_reconnect", breakCause: "reconnect" });
		const brokenAt = w.record()?.brokenAt;
		expect(brokenAt).toBeTruthy();

		const pasted = {
			...RENEWAL_SETTINGS,
			patreonAccessToken: "accessToken_pastedAgain0002",
			patreonRefreshToken: "refreshToken_pastedAgain002",
		};
		const settings = parseSettings(Object.entries(pasted).map(([key, value]) => ({ key, value })));
		w.responses.set(PATREON_TOKEN_URL, [{ body: tokenAnswer(2) }]);
		const auth = new PatreonAuth(w.ctx, settings);
		expect(await auth.current()).toBe(renewedPair(2).accessToken);
		const last = w.tokenRequests().at(-1);
		expect(form(last?.body ?? null).refresh_token).toBe("refreshToken_pastedAgain002");
		// Working again: the break is fixed (the hold ends after the next full check).
		expect(w.record()).toMatchObject({
			state: "ok",
			lastError: null,
			brokenAt,
			fixedAt: expect.any(String),
		});
		expect(w.seen.scheduled.map((task) => task.name)).toContain(CONNECTION_TASK);
	});
});

describe("renewing", () => {
	it("rotates the pair: the next renewal sends the new refresh token, never the old one", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		// Not due yet: more than 7 days left.
		expect(await w.auth().renewIfDue()).toBeNull();
		w.edit({ expiresAt: new Date(Date.now() + 3 * DAY).toISOString() });
		const auth = w.auth();
		expect(await auth.renewIfDue()).toBe("renewed");
		expect(await auth.current()).toBe(renewedPair(2).accessToken);
		const sent = w.tokenRequests().map((request) => form(request.body).refresh_token);
		expect(sent).toEqual([RENEWAL.refreshToken, renewedPair(1).refreshToken]);
		expect(await unsealPair(RENEWAL, w.record()?.sealed ?? null)).toEqual(renewedPair(2));

		// And the one after that sends pair 2's.
		w.responses.set(PATREON_TOKEN_URL, [{ body: tokenAnswer(3) }]);
		w.edit({ expiresAt: null });
		expect(await w.auth().renewIfDue()).toBe("renewed");
		expect(w.tokenRequests().map((request) => form(request.body).refresh_token)).toEqual([
			RENEWAL.refreshToken,
			renewedPair(1).refreshToken,
			renewedPair(2).refreshToken,
		]);
	});

	it("keeps the refresh token when Patreon's answer has none, and assumes 7 days without expires_in", async () => {
		const w = await imported({
			tokens: [{ body: { access_token: "accessToken_onlyAccess00001", token_type: "Bearer" } }],
		});
		expect(await w.auth().renewNow()).toBe("renewed");
		expect(await unsealPair(RENEWAL, w.record()?.sealed ?? null)).toEqual({
			accessToken: "accessToken_onlyAccess00001",
			refreshToken: renewedPair(1).refreshToken,
		});
		const left = Date.parse(w.record()?.expiresAt ?? "") - Date.now();
		expect(left).toBeGreaterThan(6.9 * DAY);
		expect(left).toBeLessThanOrEqual(7 * DAY);
	});

	it("makes one exchange when two runs race; the loser uses the current token and reports no failure", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		w.edit({ expiresAt: new Date(Date.now() + DAY).toISOString() });
		const [a, b] = [w.auth(), w.auth()];
		const outcomes = await Promise.all([a.renewIfDue(), b.renewIfDue()]);
		expect([...outcomes].sort()).toEqual(["busy", "renewed"]);
		expect(w.tokenRequests()).toHaveLength(2);
		// The loser carries on with a token that works, and nothing is marked broken.
		const loser = outcomes[0] === "busy" ? a : b;
		expect([renewedPair(1).accessToken, renewedPair(2).accessToken]).toContain(
			await loser.current(),
		);
		expect(w.record()).toMatchObject({ state: "ok", lastError: null, brokenAt: null });
	});

	it("after a 401, a run that loaded the old token re-reads and retries with the renewed one", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		const late = w.auth();
		await late.load();
		// Another run renews meanwhile.
		expect(await w.auth().renewNow()).toBe("renewed");
		w.responses.set(MEMBERS, [
			{ status: 401, body: patreonError(401, "The access token is invalid.") },
			{ body: membersPage([], null) },
		]);
		const result = await patreonClient(w.ctx.http as never, late).listMembers(CAMPAIGN_ID, null);
		expect(result.ok).toBe(true);
		const members = w.seen.requests.filter((request) => request.url === MEMBERS);
		expect(members.map((request) => request.authorization)).toEqual([
			`Bearer ${renewedPair(1).accessToken}`,
			`Bearer ${renewedPair(2).accessToken}`,
		]);
		// No second exchange: the record already had the new pair.
		expect(w.tokenRequests()).toHaveLength(2);
	});

	it("after a 401 renews once and retries once; within the cooldown it doesn't renew again", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		// The last renewal was longer ago than the cooldown.
		w.edit({ refreshedAt: new Date(Date.now() - COOLDOWN_MS - 1000).toISOString() });
		w.edit({ attemptedAt: w.record()?.refreshedAt ?? null });
		w.responses.set(MEMBERS, [
			{ status: 401, body: patreonError(401, "The access token is invalid.") },
			{ body: membersPage([], null) },
		]);
		const auth = w.auth();
		const result = await patreonClient(w.ctx.http as never, auth).listMembers(CAMPAIGN_ID, null);
		expect(result.ok).toBe(true);
		expect(auth.renewal).toBe("renewed");
		expect(w.tokenRequests()).toHaveLength(2);
		expect(w.seen.requests.filter((r) => r.url === MEMBERS).map((r) => r.authorization)).toEqual([
			`Bearer ${renewedPair(1).accessToken}`,
			`Bearer ${renewedPair(2).accessToken}`,
		]);

		// Refused again a moment later: renewing again wouldn't help, so it's final.
		w.responses.set(MEMBERS, [
			{ status: 401, body: patreonError(401, "The access token is invalid.") },
		]);
		const again = await patreonClient(w.ctx.http as never, w.auth()).listMembers(CAMPAIGN_ID, null);
		expect(again).toMatchObject({ ok: false, status: 401, refused: true, retryable: false });
		expect(w.tokenRequests()).toHaveLength(2);

		// A renewal that failed a moment ago: wait for the cooldown, and say it's worth retrying.
		w.edit({
			refreshedAt: new Date(Date.now() - DAY).toISOString(),
			attemptedAt: new Date().toISOString(),
		});
		const waiting = await patreonClient(w.ctx.http as never, w.auth()).listMembers(
			CAMPAIGN_ID,
			null,
		);
		expect(waiting).toMatchObject({ ok: false, refused: false, retryable: true });
		expect(w.tokenRequests()).toHaveLength(2);
	});

	it("without the renewal values, uses the pasted token and never renews", async () => {
		const w = world({ values: { patreonAccessToken: RENEWAL.accessToken } });
		w.responses.set(MEMBERS, [
			{ status: 401, body: patreonError(401, "The access token is invalid.") },
		]);
		const auth = w.auth();
		expect(auth.renews).toBe(false);
		const result = await patreonClient(w.ctx.http as never, auth).listMembers(CAMPAIGN_ID, null);
		expect(result).toMatchObject({ ok: false, refused: true });
		expect(w.seen.requests.map((r) => r.authorization)).toEqual([`Bearer ${RENEWAL.accessToken}`]);
		expect(w.tokenRequests()).toHaveLength(0);
		expect(await auth.renewNow()).toBe("unavailable");
		expect(connectionView(w.settings, null).missing).toEqual([
			"the client ID",
			"the client secret",
			"the Creator's Refresh Token",
		]);
	});
});

describe("when renewing fails", () => {
	for (const [status, label] of [
		[400, "400 invalid_grant"],
		[401, "401 invalid_grant"],
	] as const) {
		it(`marks needs_reconnect after a ${label}, and calls the token endpoint no more`, async () => {
			const w = await imported({ tokens: [{ status, body: tokenError("invalid_grant") }] });
			expect(await w.auth().renewNow()).toBe("refused");
			const doc = w.record();
			expect(doc).toMatchObject({
				state: "needs_reconnect",
				breakCause: "reconnect",
				fixedAt: null,
				leaseId: null,
			});
			expect(doc?.lastError).toContain("invalid_grant");
			expect(Date.parse(doc?.holdUntil ?? "") - Date.parse(doc?.brokenAt ?? "")).toBe(HOLD_MS);
			// The connection task sends the alert.
			expect(w.seen.scheduled.map((task) => task.name)).toEqual([CONNECTION_TASK]);
			// The old token still goes out (it may work until it expires), but nothing renews it.
			const later = w.auth();
			expect(await later.current()).toBe(renewedPair(1).accessToken);
			expect(await later.renewIfDue()).toBeNull();
			expect(await later.renewNow()).toBe("needs-reconnect");
			w.responses.set(MEMBERS, [
				{ status: 401, body: patreonError(401, "The access token is invalid.") },
			]);
			const read = await patreonClient(w.ctx.http as never, w.auth()).listMembers(
				CAMPAIGN_ID,
				null,
			);
			expect(read).toMatchObject({ ok: false, refused: true });
			expect(w.tokenRequests()).toHaveLength(2);
		});
	}

	it("keeps the state after a 429 and waits as long as Patreon asks", async () => {
		const w = await imported({ tokens: [{ status: 429, body: rateLimited(9) }] });
		expect(await w.auth().renewNow()).toBe("failed");
		const doc = w.record();
		expect(doc).toMatchObject({ state: "ok", brokenAt: null, leaseId: null });
		expect(doc?.lastError).toContain("asked to wait 9 s");
		const wait = Date.parse(doc?.retryAfter ?? "") - Date.now();
		expect(wait).toBeGreaterThan(7000);
		expect(wait).toBeLessThanOrEqual(9000);
		// Not again before then.
		w.edit({ expiresAt: new Date(Date.now() + DAY).toISOString() });
		expect(await w.auth().renewIfDue()).toBe("rate-limited");
		expect(w.tokenRequests()).toHaveLength(2);
		// The pair in use is unchanged.
		expect(await w.auth().current()).toBe(renewedPair(1).accessToken);
	});

	for (const [answer, label] of [
		[{ status: 503, body: { error: "unavailable" } }, "a 503"],
		[{ status: 500, body: null }, "a 500"],
		[{ body: null, throws: true }, "a network error"],
	] as Array<[Answer, string]>) {
		it(`keeps the state after ${label}, for the next nightly check`, async () => {
			const w = await imported({ tokens: [answer] });
			expect(await w.auth().renewNow()).toBe("failed");
			expect(w.record()).toMatchObject({
				state: "ok",
				brokenAt: null,
				retryAfter: null,
				lastError: expect.stringContaining("next nightly check"),
			});
			expect(await w.auth().current()).toBe(renewedPair(1).accessToken);
			// Due again at the next nightly check.
			w.edit({ expiresAt: new Date(Date.now() + DAY).toISOString() });
			w.responses.set(PATREON_TOKEN_URL, [{ body: tokenAnswer(2) }]);
			expect(await w.auth().renewIfDue()).toBe("renewed");
			expect(w.record()).toMatchObject({ lastError: null, lastErrorAt: null });
		});
	}

	it("retries the write of a new pair, never the exchange", async () => {
		let failures = 0;
		const w = await imported({
			tokens: [{ body: tokenAnswer(2) }],
			failUpdate: (collection, args) =>
				collection === "connections" && "sealed" in (args.set ?? {}) && failures-- > 0,
		});
		failures = 1;
		expect(await w.auth().renewNow()).toBe("renewed");
		expect(w.tokenRequests()).toHaveLength(2);
		expect(await unsealPair(RENEWAL, w.record()?.sealed ?? null)).toEqual(renewedPair(2));
		expect(w.record()).toMatchObject({ state: "ok", leaseId: null });
	});

	it("uses a pair it couldn't save for this run only, and says so", async () => {
		let failing = false;
		const w = await imported({
			tokens: [{ body: tokenAnswer(2) }],
			failUpdate: (collection, args) =>
				failing && collection === "connections" && "sealed" in (args.set ?? {}),
		});
		failing = true;
		const auth = w.auth();
		expect(await auth.renewNow()).toBe("unsaved");
		expect(await auth.current()).toBe(renewedPair(2).accessToken);
		expect(w.tokenRequests()).toHaveLength(2);
		expect(w.seen.logs.join("\n")).toContain("couldn't save the new pair");
		for (const secret of SECRETS) expect(w.seen.logs.join("\n")).not.toContain(secret);
	});
});

describe("a lost lease", () => {
	it("gets exactly one recovery attempt", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		const revision = w.record()?.revision ?? 0;
		// A run took the lease and never came back.
		w.edit({
			state: "refreshing",
			leaseId: "lost",
			leaseUntil: new Date(Date.now() - 1000).toISOString(),
			revision: revision + 1,
		});
		// While the lease is live, others wait.
		const live = await imported();
		live.edit({
			state: "refreshing",
			leaseId: "live",
			leaseUntil: new Date(Date.now() + 60_000).toISOString(),
		});
		expect(await live.auth().renewNow()).toBe("busy");

		const auth = w.auth();
		expect(await auth.current()).toBe(renewedPair(2).accessToken);
		expect(auth.renewal).toBe("renewed");
		expect(w.tokenRequests()).toHaveLength(2);
		expect(w.record()).toMatchObject({ state: "ok", recovery: 0 });
	});

	it("marks needs_reconnect when the recovery attempt is lost too", async () => {
		const w = await imported({ tokens: [{ body: tokenAnswer(2) }] });
		w.edit({
			state: "refreshing",
			leaseId: "lost-again",
			leaseUntil: new Date(Date.now() - 1000).toISOString(),
			recovery: 1,
		});
		const auth = w.auth();
		await auth.load();
		expect(auth.renewal).toBe("refused");
		expect(w.tokenRequests()).toHaveLength(1);
		expect(w.record()).toMatchObject({
			state: "needs_reconnect",
			breakCause: "reconnect",
			lastError: expect.stringContaining("interrupted twice"),
		});
		expect(w.seen.scheduled.map((task) => task.name)).toContain(CONNECTION_TASK);
	});
});

describe("the sealed pair", () => {
	it("round-trips and refuses damaged data", async () => {
		const sealed = await sealPair(RENEWAL, renewedPair(7));
		expect(sealed).toMatch(/^v1\.[0-9a-f]{24}\.[0-9a-f]+$/);
		expect(await unsealPair(RENEWAL, sealed)).toEqual(renewedPair(7));
		const flipped = `${sealed.slice(0, -1)}${sealed.endsWith("0") ? "1" : "0"}`;
		expect(await unsealPair(RENEWAL, flipped)).toBeNull();
		expect(await unsealPair(RENEWAL, "v2.00.00")).toBeNull();
		expect(await unsealPair(RENEWAL, null)).toBeNull();
		// A fresh IV each time.
		expect(await sealPair(RENEWAL, renewedPair(7))).not.toBe(sealed);
	});
});

describe("secrets in logs and emails", () => {
	it("never appear, whatever happens to the renewal", async () => {
		let failing = false;
		const w = world({
			tokens: [
				{ body: tokenAnswer(1) },
				{ status: 503, body: { error: "server_error" } },
				{ body: tokenAnswer(2) },
				{ status: 401, body: tokenError("invalid_grant") },
			],
			members: [{ status: 503, body: patreonError(503, "Service unavailable") }],
			failUpdate: (collection, args) =>
				failing && collection === "connections" && "sealed" in (args.set ?? {}),
		});
		const cron = (name: string) => hook(w, "cron", { name, scheduledAt: new Date().toISOString() });
		expect(await w.auth().current()).toBe(renewedPair(1).accessToken);
		expect(await w.auth().renewNow()).toBe("failed");
		await cron("patreon-reconcile");
		failing = true;
		expect(await w.auth().renewNow()).toBe("unsaved");
		failing = false;
		// The unsaved renewal left its lease behind: once it lapses, the one
		// recovery attempt sends the old refresh token, which Patreon refuses.
		w.edit({ leaseUntil: new Date(Date.now() - 1000).toISOString() });
		const recovering = w.auth();
		await recovering.load();
		expect(recovering.renewal).toBe("refused");
		await cron(CONNECTION_TASK);
		expect(w.seen.emails).toHaveLength(1);

		const logs = w.seen.logs.join("\n");
		expect(logs).toContain("Patreon reconcile stopped");
		expect(logs).toContain("couldn't save the new pair");
		const outputs = [logs, JSON.stringify(w.seen.emails), JSON.stringify(w.record())];
		for (const output of outputs) {
			for (const secret of SECRETS) expect(output).not.toContain(secret);
		}
	});
});
