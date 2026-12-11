/**
 * The break and the hold: when the Patreon connection stops working, the
 * record notes when (`brokenAt`), Patreon grants valid then stay valid for
 * up to 14 days (`holdUntil`), and the creator gets an alert at most once a
 * day. Once the connection works again (`fixedAt`), the hold lasts until a
 * full nightly check that started after the fix has corrected every grant.
 *
 * What starts a break:
 * - Patreon refusing to renew the token (the record turns `needs_reconnect`,
 *   written with the break in `patreon-auth.ts`);
 * - the nightly check's members read refused with a 401 or 403 that renewing
 *   didn't fix (or couldn't: the site has no renewal values, or a renewal
 *   just happened).
 * Patreon being busy or down (429, 5xx, network errors) starts none: the
 * check retries within 15 minutes, and the two days' renewal leeway every
 * grant has covers short outages.
 */
import type { PluginContext } from "emdash/plugin";
import { type Calls, errorMessage, siteName } from "./context.js";
import {
	type BreakCause,
	blankConnection,
	brokenNow,
	CONNECTION_KEY,
	connectionStore,
	HOLD_MS,
	type PatreonConnection,
	rememberHold,
} from "./patreon-record.js";
import { type PaymentsSettings, patreonRenewal } from "./settings.js";

/** Patreon's page where creators manage their API clients and tokens. */
export const PATREON_CLIENTS_PAGE = "https://www.patreon.com/portal/registration/register-clients";

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

/**
 * The nightly check was refused (401 or 403, not fixed by renewing): starts
 * a break of cause `refused`, or reopens one that was fixed. Returns the
 * record as it is now.
 */
export async function noteRefused(
	ctx: PluginContext,
	doc: PatreonConnection | null,
	now: Date,
): Promise<PatreonConnection | null> {
	const store = connectionStore(ctx);
	const stamp = now.toISOString();
	if (doc?.brokenAt) {
		if (!doc.fixedAt) return doc;
		// It worked again for a while, then didn't: the same break goes on.
		const reopened = await store.updateIf(CONNECTION_KEY, {
			where: { brokenAt: doc.brokenAt },
			set: { fixedAt: null, updatedAt: stamp },
		});
		return reopened.applied ? remembered(reopened.data) : doc;
	}
	const fields = {
		brokenAt: stamp,
		breakCause: "refused" as BreakCause,
		holdUntil: iso(now.getTime() + HOLD_MS),
		fixedAt: null,
		alertedOn: null,
		updatedAt: stamp,
	};
	if (!doc) {
		const fresh = { ...blankConnection(stamp), ...fields };
		const created = await store.compareAndSet(CONNECTION_KEY, null, fresh);
		return created.applied ? remembered(fresh) : null;
	}
	const started = await store.updateIf(CONNECTION_KEY, { where: { brokenAt: null }, set: fields });
	return started.applied ? remembered(started.data) : doc;
}

/** The connection works again: the hold now lasts until the next full check ends. */
export async function noteFixed(
	ctx: PluginContext,
	doc: PatreonConnection,
	now: Date,
): Promise<PatreonConnection> {
	const stamp = now.toISOString();
	const fixed = await connectionStore(ctx).updateIf(CONNECTION_KEY, {
		where: { brokenAt: doc.brokenAt, fixedAt: null },
		set: { fixedAt: stamp, updatedAt: stamp },
	});
	return fixed.applied ? remembered(fixed.data) : doc;
}

/** A full check after the fix finished: the break and its hold are over. */
export async function endHold(
	ctx: PluginContext,
	doc: PatreonConnection,
	now: Date,
): Promise<PatreonConnection> {
	const stamp = now.toISOString();
	const ended = await connectionStore(ctx).updateIf(CONNECTION_KEY, {
		where: { brokenAt: doc.brokenAt, fixedAt: doc.fixedAt },
		set: {
			brokenAt: null,
			breakCause: null,
			holdUntil: null,
			fixedAt: null,
			alertedOn: null,
			updatedAt: stamp,
		},
	});
	return ended.applied ? remembered(ended.data) : doc;
}

function remembered(doc: PatreonConnection): PatreonConnection {
	rememberHold(doc);
	return doc;
}

// ---------------------------------------------------------------------------
// Alerts

/** The admin page that shows the connection, as an absolute URL when the site's URL is known (P62). */
export function overviewUrl(ctx: PluginContext): string | null {
	const url = ctx.url(`/_emdash/admin/plugins/${ctx.plugin.id}/overview`);
	return /^https?:\/\//i.test(url) ? url : null;
}

/** The alert email: what broke, what it means for supporters, and how to fix it. */
export function breakAlert(input: {
	site: string;
	cause: BreakCause | null;
	lastError: string | null;
	holdUntil: string | null;
	overviewUrl: string | null;
	/** True when the site has all four renewal values. */
	renews: boolean;
}): { subject: string; text: string } {
	const what =
		input.cause === "reconnect"
			? `Patreon refused to renew the plugin's access token${input.lastError ? `: ${input.lastError}` : "."}`
			: "Patreon refused the plugin's access token when the nightly check read your members, and renewing it didn't help.";
	const paste = input.renews
		? "Copy its Creator's Access Token and Creator's Refresh Token into the payments plugin's settings. If they're the ones already pasted there, press \"Refresh token\" on Patreon's page first to get a new pair, then paste both."
		: "Copy its Creator's Access Token into the payments plugin's settings. To keep this from happening again, also paste the client ID, the client secret and the Creator's Refresh Token: the plugin then renews the token by itself.";
	const hold = input.holdUntil
		? `Patreon supporters keep the access they had until ${input.holdUntil.slice(0, 10)} (at most 14 days after it broke), or until the first full check after the fix.`
		: "Patreon supporters' access ends as usual meanwhile.";
	return {
		subject: `Patreon needs reconnecting on ${input.site}`,
		text: [
			`The payments plugin on ${input.site} can't use its Patreon connection any more.`,
			"",
			`What happened: ${what}`,
			"",
			"Until it's fixed, new pledges, changes and cancellations on Patreon aren't recorded.",
			hold,
			"",
			"To fix it:",
			`1. Open Patreon's Clients & API Keys page (${PATREON_CLIENTS_PAGE}) and find the client this site uses.`,
			`2. ${paste}`,
			input.overviewUrl
				? `3. Open the Payments overview to check that it's connected again: ${input.overviewUrl}`
				: "3. Open the Payments overview in the site's admin to check that it's connected again.",
			"",
			"You'll get this email at most once a day while the connection is broken.",
		].join("\n"),
	};
}

/** True when a break is open and today's alert hasn't gone out (UTC days). */
export function alertDue(doc: PatreonConnection | null, now: Date): boolean {
	return brokenNow(doc) && doc?.alertedOn !== now.toISOString().slice(0, 10);
}

/**
 * Alerts the creator while a break is open, at most once a day (UTC): an
 * email to `alertEmail` through the site's email, or a log line when either
 * isn't set up (the admin overview and widget show it anyway). The day is
 * claimed in the record first, so two runs never both send.
 */
export async function alertIfDue(
	ctx: PluginContext,
	settings: PaymentsSettings,
	doc: PatreonConnection | null,
	now: Date,
	calls?: Calls,
): Promise<"sent" | "logged" | "skipped"> {
	if (!doc || !alertDue(doc, now)) return "skipped";
	const today = now.toISOString().slice(0, 10);
	// Claiming the day, the email or a log line, and a log line if the email fails.
	calls?.use(2);
	const claimed = await connectionStore(ctx).updateIf(CONNECTION_KEY, {
		where: { brokenAt: doc.brokenAt, alertedOn: doc.alertedOn },
		set: { alertedOn: today },
	});
	if (!claimed.applied) return "skipped";
	const message = breakAlert({
		site: siteName(ctx),
		cause: doc.breakCause,
		lastError: doc.lastError,
		holdUntil: doc.holdUntil,
		overviewUrl: overviewUrl(ctx),
		renews: patreonRenewal(settings) !== null,
	});
	if (settings.alertEmail && ctx.email) {
		try {
			await ctx.email.send({ to: settings.alertEmail, ...message });
			return "sent";
		} catch (error) {
			calls?.use();
			ctx.log.warn(`${message.subject}; the alert email failed: ${errorMessage(error)}`);
			return "logged";
		}
	}
	ctx.log.warn(
		`${message.subject}. Set an alert email (and the site's email) to be told by email.`,
	);
	return "logged";
}
