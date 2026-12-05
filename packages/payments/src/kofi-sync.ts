/**
 * Ko-fi in the plugin: the webhook route and what each payment writes.
 *
 * - Donations and commissions become orders; a donation the supporter made
 *   public keeps its name and message for the opt-in supporter wall.
 * - Shop orders become orders and a product grant (`kofi:<transaction id>`)
 *   with refs `kofi:shop:<direct link code>` for the items bought.
 * - Membership payments (`is_subscription_payment`) extend the supporter's
 *   membership grant (`kofi:member-<email hash>`, refs `kofi:<tier name>`)
 *   to a month after the payment plus `graceDays`. Ko-fi sends no
 *   cancellations: access lapses when the payments stop.
 *
 * Supporters are matched to readers by the email Ko-fi sends, like patrons.
 */
import { sha256, toHex } from "@matterandmotion/emdash-plugin-toolkit";
import type { PluginContext } from "emdash/plugin";
import { errorMessage, stores, text } from "./context.js";
import {
	customerChanges,
	customerKey,
	eventKey,
	failEvent,
	finishEvent,
	grantKey,
	mergeDocument,
	type Order,
	orderKey,
	recordEvent,
	writeGrant,
} from "./ledger.js";
import { writeOrder } from "./orders.js";
import { kofiShopRef } from "./products.js";
import {
	type KofiPayment,
	kofiAction,
	kofiTokenMatches,
	readKofiBody,
	readKofiPayment,
} from "./providers/kofi.js";
import { addMonths } from "./providers/patreon.js";
import { loadSettings, type PaymentsSettings } from "./settings.js";
import { kofiTierRef } from "./tiers.js";
import { revival } from "./tombstones.js";

const DAY = 86_400_000;

type Outcome = { state: "applied" | "ignored"; object: string | null; note: string };

/** A Ko-fi supporter's ID: the first 32 hex digits of the SHA-256 of their email. */
export async function kofiSupporterId(email: string): Promise<string> {
	return toHex(await sha256(email)).slice(0, 32);
}

/** The membership grant's end: a month after the payment, plus the grace days. */
export function kofiMembershipEnd(paidAt: number, graceDays: number): number {
	return addMonths(paidAt, 1) + graceDays * DAY;
}

async function saveSupporter(ctx: PluginContext, email: string, now: Date): Promise<string> {
	const id = await kofiSupporterId(email);
	const key = customerKey("kofi", id);
	const stamp = now.toISOString();
	await mergeDocument(
		stores(ctx).customers,
		key,
		{ provider: "kofi", providerId: id, email, userId: null, createdAt: stamp, updatedAt: stamp },
		customerChanges({ email }, now),
	);
	return key;
}

async function applyKofiPayment(
	ctx: PluginContext,
	settings: PaymentsSettings,
	payment: KofiPayment,
	now: Date,
): Promise<Outcome> {
	const action = kofiAction(payment);
	const object = payment.transactionId;
	if (action.kind === "ignore") return { state: "ignored", object, note: action.note };
	const { orders, grants, tombstones } = stores(ctx);
	const revived = revival(tombstones);
	const stamp = now.toISOString();

	if (action.kind === "subscription") {
		if (!payment.email) {
			return { state: "ignored", object, note: "No email to match the membership to a reader." };
		}
		if (!action.tierName) {
			return { state: "ignored", object, note: "No Ko-fi tier on the payment, so no site tier." };
		}
		const customer = await saveSupporter(ctx, payment.email, now);
		const sourceId = `member-${customer.slice("kofi:".length)}`;
		const periodEnd = addMonths(payment.timestamp, 1);
		const until = kofiMembershipEnd(payment.timestamp, settings.graceDays);
		const written = await writeGrant(
			grants,
			grantKey("kofi", sourceId),
			{
				provider: "kofi",
				kind: "membership",
				sourceId,
				customer,
				refs: [kofiTierRef(action.tierName)],
				status: until > now.getTime() ? "active" : "ended",
				providerStatus: "paid",
				validUntil: new Date(until).toISOString(),
				periodEnd: new Date(periodEnd).toISOString(),
				cancelAtPeriodEnd: false,
				// The payment's time: a late or repeated delivery never rolls the membership back.
				sourceUpdatedAt: payment.timestamp,
				createdAt: stamp,
				updatedAt: stamp,
			},
			revived,
		);
		return {
			state: "applied",
			object,
			note:
				written === "stale"
					? "A later payment was already recorded."
					: `Membership (${action.tierName}) until ${new Date(until).toISOString()}.`,
		};
	}

	if (payment.amount === null || !payment.currency) {
		return { state: "ignored", object, note: "Unreadable amount or currency." };
	}
	const customer = payment.email ? await saveSupporter(ctx, payment.email, now) : null;
	const refs =
		action.kind === "shop" ? payment.shopItems.map((item) => kofiShopRef(item.code)) : [];
	const wall = action.kind === "donation" && payment.isPublic;
	const order: Order = {
		provider: "kofi",
		paymentId: payment.transactionId,
		kind: action.kind === "shop" ? "shop" : action.kind,
		amount: payment.amount,
		currency: payment.currency,
		status: "paid",
		amountRefunded: 0,
		refs: [...new Set(refs)],
		customer,
		userId: null,
		email: payment.email,
		visibility: wall ? "public" : "private",
		// Names and messages are kept only for public donations (the wall).
		name: wall ? payment.fromName : null,
		message: wall ? payment.message : null,
		paidAt: new Date(payment.timestamp).toISOString(),
		createdAt: stamp,
		updatedAt: stamp,
	};
	const written = await writeOrder(orders, orderKey("kofi", payment.transactionId), order);
	const notes = [
		`${order.kind[0]?.toUpperCase()}${order.kind.slice(1)} of ${order.amount} ${order.currency}${written === "exists" ? " already recorded" : ""}.`,
	];
	if (action.kind === "shop" && order.refs.length > 0) {
		if (!customer) {
			notes.push("No email, so the items can't be matched to a reader.");
		} else {
			await writeGrant(
				grants,
				grantKey("kofi", payment.transactionId),
				{
					provider: "kofi",
					kind: "product",
					sourceId: payment.transactionId,
					customer,
					refs: order.refs,
					status: "active",
					providerStatus: "paid",
					validUntil: null,
					periodEnd: null,
					cancelAtPeriodEnd: false,
					sourceUpdatedAt: payment.timestamp,
					createdAt: stamp,
					updatedAt: stamp,
				},
				revived,
			);
		}
	}
	return { state: "applied", object, note: notes.join(" ") };
}

export async function kofiWebhook(input: unknown, ctx: PluginContext) {
	const settings = await loadSettings(ctx.settings);
	if (!settings.kofiVerificationToken) return text(503, "Ko-fi isn't set up on this site.");
	const body = input instanceof Uint8Array ? input : new Uint8Array();
	const payment = readKofiPayment(readKofiBody(body));
	if (!payment) return text(400, "Not a Ko-fi payment.");
	if (!kofiTokenMatches(settings.kofiVerificationToken, payment.verificationToken)) {
		return text(401, "Invalid verification token.");
	}

	const { events } = stores(ctx);
	const key = eventKey("kofi", payment.messageId);
	const now = new Date();
	const seen = await recordEvent(events, key, {
		provider: "kofi",
		eventId: payment.messageId,
		type: payment.type,
		state: "received",
		receivedAt: now.toISOString(),
		appliedAt: null,
		attempts: 1,
		object: payment.transactionId,
		note: null,
		lastError: null,
	});
	if (seen === "done") return text(200, "Already handled.");

	try {
		const outcome = await applyKofiPayment(ctx, settings, payment, now);
		await finishEvent(events, key, outcome.state, outcome, new Date());
		return text(200, outcome.state === "applied" ? "Applied." : "Ignored.");
	} catch (error) {
		const message = errorMessage(error);
		ctx.log.error(`Ko-fi delivery ${payment.messageId} failed: ${message}`);
		try {
			await failEvent(events, key, message);
		} catch {
			// The delivery is retried either way.
		}
		return text(500, "Couldn't apply the payment; Ko-fi will retry.");
	}
}
