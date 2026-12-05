/**
 * Error messages are saved on notices and deliveries for the site owner
 * (`stats`), and kept after the address itself is gone. SMTP servers echo the
 * recipient in their replies (`550 5.1.1 <bob@example.com>: Recipient address
 * rejected`), and EmDash's SMTP sender keeps that reply, so addresses are
 * taken out before an error is saved or shown.
 */

const ADDRESS = /[^\s<>()[\]{}"'`,;:]+@[^\s<>()[\]{}"'`,;:]+/g;
const MAX_LENGTH = 300;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The message without email addresses, nor the local part of any `known`
 * address (Sendmail-style replies name only that), at most 300 characters.
 */
export function redactError(message: string, known?: readonly string[]): string;
export function redactError(message: string | null, known?: readonly string[]): string | null;
export function redactError(message: string | null, known: readonly string[] = []): string | null {
	if (message === null) return null;
	let redacted = message.replace(ADDRESS, "[address]");
	for (const address of known) {
		const local = address.slice(0, address.lastIndexOf("@"));
		// Very short local parts would match ordinary words.
		if (local.length < 3) continue;
		redacted = redacted.replace(
			new RegExp(
				`(^|[^A-Za-z0-9._%+-])${escapeRegExp(local)}(?![A-Za-z0-9_%+-]|\\.[A-Za-z0-9])`,
				"gi",
			),
			"$1[address]",
		);
	}
	return redacted.slice(0, MAX_LENGTH);
}
