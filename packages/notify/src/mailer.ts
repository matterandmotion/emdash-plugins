/**
 * How notify sends email.
 *
 * - **Resend**, when a Resend API key is set: batches of 100 in one request,
 *   one-click unsubscribe headers, and bounce and complaint webhooks.
 * - **The site's own email** otherwise: whatever EmDash sends its own email
 *   with (the built-in SMTP sender, or an email provider plugin), through
 *   `ctx.email`. EmDash's messages can't carry custom headers or a sender, so
 *   the From address comes from the site's email settings and there are no
 *   `List-Unsubscribe` headers; the link in every email still works. Each
 *   email is sent on its own.
 */

import { redactError } from "./redact.js";
import {
	type HttpClient,
	type OutgoingEmail,
	type SendResult,
	sendBatch,
	sendOne,
	wasAlreadySent,
} from "./resend.js";
import type { NotifySettings } from "./settings.js";

export type DeliveryMethod = "resend" | "site";

/** The part of EmDash's `ctx.email` notify uses. */
export interface SiteEmail {
	send(message: {
		to: string;
		subject: string;
		text: string;
		html?: string;
		replyTo?: string;
	}): Promise<void>;
}

export interface Mailer {
	method: DeliveryMethod;
	/** One email; the key lets a retry within 24 hours be ignored (Resend only). */
	sendOne(email: OutgoingEmail, idempotencyKey: string): Promise<SendResult>;
	/** Resend only: up to 100 emails in one request, all or none. */
	sendBatch?(emails: readonly OutgoingEmail[], idempotencyKey: string): Promise<SendResult>;
}

/** Which method the settings and the site allow, or null when neither works. */
export function deliveryMethod(
	settings: Pick<NotifySettings, "resendApiKey">,
	siteEmail: boolean,
): DeliveryMethod | null {
	if (settings.resendApiKey) return "resend";
	return siteEmail ? "site" : null;
}

export function resendMailer(http: HttpClient, apiKey: string): Mailer {
	return {
		method: "resend",
		sendOne: (email, key) => sendOne(http, apiKey, email, key),
		sendBatch: async (emails, key) => {
			const result = await sendBatch(http, apiKey, emails, key);
			// Callers key each batch by the readers in it and retry only those
			// readers under that key, so a retry Resend refuses because its body
			// changed (someone opted out meanwhile) means the first try went out.
			return wasAlreadySent(result) ? { ok: true, ids: [] } : result;
		},
	};
}

export function siteMailer(email: SiteEmail): Mailer {
	return {
		method: "site",
		sendOne: async (message) => {
			try {
				await email.send({
					to: message.to,
					subject: message.subject,
					text: message.text,
					html: message.html,
					...(message.replyTo ? { replyTo: message.replyTo } : {}),
				});
				return { ok: true, ids: [] };
			} catch (error) {
				// SMTP errors don't say reliably whether a retry can help; the
				// notice's failure limit stops one that keeps failing. SMTP replies
				// echo the recipient, so the address is taken out.
				return {
					ok: false,
					retry: true,
					status: 0,
					name: "site_email_error",
					error: redactError(error instanceof Error ? error.message : String(error), [message.to]),
				};
			}
		},
	};
}

/** The mailer for these settings and this context, or null when email can't be sent. */
export function chooseMailer(
	settings: NotifySettings,
	ctx: { http?: HttpClient | undefined; email?: SiteEmail | undefined },
): Mailer | null {
	const method = deliveryMethod(settings, Boolean(ctx.email));
	if (method === "resend") return ctx.http ? resendMailer(ctx.http, settings.resendApiKey) : null;
	if (method === "site" && ctx.email) return siteMailer(ctx.email);
	return null;
}
