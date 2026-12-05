/**
 * The Resend adapter: plain HTTP through `ctx.http`, so it runs sandboxed.
 * Batches use `POST /emails/batch` (up to 100 emails). Every request carries an
 * `Idempotency-Key`, so a retried batch within 24 hours is not sent twice.
 */

import { redactError } from "./redact.js";

export const RESEND_API = "https://api.resend.com";
export const BATCH_LIMIT = 100;

export interface OutgoingEmail {
	from: string;
	to: string;
	subject: string;
	html: string;
	text: string;
	replyTo?: string | undefined;
	headers?: Record<string, string> | undefined;
}

export type SendResult =
	| { ok: true; ids: string[] }
	| { ok: false; retry: boolean; status: number; name: string; error: string };

export interface HttpClient {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

function toResend(email: OutgoingEmail): Record<string, unknown> {
	const body: Record<string, unknown> = {
		from: email.from,
		to: [email.to],
		subject: email.subject,
		html: email.html,
		text: email.text,
	};
	if (email.replyTo) body.reply_to = email.replyTo;
	if (email.headers && Object.keys(email.headers).length > 0) body.headers = email.headers;
	return body;
}

async function readError(response: Response): Promise<{ name: string; error: string }> {
	try {
		const body = (await response.json()) as { name?: unknown; message?: unknown };
		const name = typeof body.name === "string" ? body.name : "error";
		const message = typeof body.message === "string" ? body.message : "";
		// Validation errors can quote an address.
		return { name, error: redactError(`${name}: ${message}`) };
	} catch {
		return { name: "error", error: `HTTP ${response.status}` };
	}
}

/**
 * Rate limits, a request with the same idempotency key still in progress, and
 * server errors are worth retrying. Other 4xx errors (bad key, unverified
 * domain, invalid fields) are not.
 */
export function isRetryable(status: number, name: string): boolean {
	if (status === 409) return name === "concurrent_idempotent_requests";
	return status === 429 || status >= 500;
}

/**
 * True when Resend refused a request because its idempotency key was used in
 * the last 24 hours with a different body (409 `invalid_idempotent_request`,
 * resend.com/docs/dashboard/emails/idempotency-keys). The same key with the
 * same body answers as the first time and sends nothing. Notify keys each
 * batch by its readers and retries only those readers under that key, so this
 * means the first attempt was accepted and the batch counts as sent.
 */
export function wasAlreadySent(result: SendResult): boolean {
	return !result.ok && result.status === 409 && result.name === "invalid_idempotent_request";
}

async function post(
	http: HttpClient,
	apiKey: string,
	path: "/emails" | "/emails/batch",
	body: unknown,
	idempotencyKey: string,
): Promise<{ ok: true; body: unknown } | Extract<SendResult, { ok: false }>> {
	let response: Response;
	try {
		response = await http.fetch(`${RESEND_API}${path}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
				// Resend rejects requests without a User-Agent.
				"User-Agent": "emdash-notify (+https://github.com/matterandmotion/emdash-plugins)",
				"Idempotency-Key": idempotencyKey.slice(0, 256),
			},
			body: JSON.stringify(body),
		});
	} catch (error) {
		return {
			ok: false,
			retry: true,
			status: 0,
			name: "network_error",
			error: redactError(error instanceof Error ? error.message : String(error)),
		};
	}
	if (!response.ok) {
		const { name, error } = await readError(response);
		return {
			ok: false,
			retry: isRetryable(response.status, name),
			status: response.status,
			name,
			error,
		};
	}
	return { ok: true, body: await response.json().catch(() => ({})) };
}

function ids(values: unknown[]): string[] {
	return values.filter((id): id is string => typeof id === "string");
}

/** Sends one email (`POST /emails`). */
export async function sendOne(
	http: HttpClient,
	apiKey: string,
	email: OutgoingEmail,
	idempotencyKey: string,
): Promise<SendResult> {
	const result = await post(http, apiKey, "/emails", toResend(email), idempotencyKey);
	if (!result.ok) return result;
	return { ok: true, ids: ids([(result.body as { id?: unknown }).id]) };
}

/**
 * Sends up to 100 emails in one request (`POST /emails/batch`). The key must
 * identify exactly this batch; reusing it with a different body fails with 409.
 */
export async function sendBatch(
	http: HttpClient,
	apiKey: string,
	emails: readonly OutgoingEmail[],
	idempotencyKey: string,
): Promise<SendResult> {
	if (emails.length === 0) return { ok: true, ids: [] };
	if (emails.length > BATCH_LIMIT) {
		throw new RangeError(`Resend batches hold at most ${BATCH_LIMIT} emails`);
	}
	const result = await post(http, apiKey, "/emails/batch", emails.map(toResend), idempotencyKey);
	if (!result.ok) return result;
	const data = (result.body as { data?: Array<{ id?: unknown }> }).data ?? [];
	return { ok: true, ids: ids(data.map((item) => item.id)) };
}
