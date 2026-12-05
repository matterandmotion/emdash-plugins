/** Error codes the sign-in routes and account pages use, and what the pages say for each. */

export type ErrorCode =
	| "NOT_CONFIGURED"
	| "SIGN_IN_OFF"
	| "SIGN_IN_UNAVAILABLE"
	| "INVALID_EMAIL"
	| "TURNSTILE_FAILED"
	| "RATE_LIMITED"
	| "SITE_RATE_LIMITED"
	| "EMAIL_NOT_CONFIGURED"
	| "SESSION_UNAVAILABLE"
	| "INVALID_TOKEN"
	| "TOKEN_EXPIRED"
	| "SIGNUP_CLOSED"
	| "ACCOUNT_DISABLED"
	| "STAFF_SIGN_IN"
	| "FOREIGN_ORIGIN"
	| "EXPORT_RATE_LIMITED"
	| "EXPORT_FAILED"
	| "DELETE_RATE_LIMITED"
	| "DELETE_EMAIL_UNAVAILABLE"
	| "DELETE_EMAIL_FAILED"
	| "STAFF_ACCOUNT"
	| "DELETE_LINK_INVALID"
	| "DELETE_LINK_EXPIRED"
	| "DELETE_FAILED"
	| "NAME_TOO_LONG"
	| "NAME_INVALID_CHARACTERS"
	| "NAME_LOOKS_LIKE_EMAIL"
	| "NAME_RATE_LIMITED"
	| "NAME_STAFF"
	| "NAME_FAILED";

export const MESSAGES: Record<ErrorCode, string> = {
	NOT_CONFIGURED: "EmDash is not initialized.",
	SIGN_IN_OFF: "Reader sign-in is turned off on this site.",
	SIGN_IN_UNAVAILABLE: "Sign-in isn't available right now. Please try again in a few minutes.",
	INVALID_EMAIL: "Enter a valid email address.",
	TURNSTILE_FAILED: "The security check didn't pass. Please try again.",
	RATE_LIMITED: "Too many sign-in requests. Please wait a little and try again.",
	SITE_RATE_LIMITED:
		"This site has sent a lot of sign-in emails in the last hour. Please try again later.",
	EMAIL_NOT_CONFIGURED:
		"Sign-in by email isn't available: this site has no email provider set up yet.",
	SESSION_UNAVAILABLE: "Sign-in needs an Astro session driver.",
	INVALID_TOKEN: "This sign-in link isn't valid or has already been used.",
	TOKEN_EXPIRED: "This sign-in link has expired.",
	SIGNUP_CLOSED: "This address can't create an account here.",
	ACCOUNT_DISABLED: "This account is disabled.",
	STAFF_SIGN_IN:
		"Staff accounts (Contributor and above) sign in through the admin, not with a reader link.",
	FOREIGN_ORIGIN: "This form has to be sent from this site.",
	EXPORT_RATE_LIMITED: "Too many exports. Please wait a little and try again.",
	EXPORT_FAILED: "Your data couldn't be exported right now. Please try again later.",
	DELETE_RATE_LIMITED: "Too many deletion emails. Please wait a little and try again.",
	DELETE_EMAIL_UNAVAILABLE:
		"The confirmation email can't be sent: this site has no email provider set up. Please contact the site to delete your account.",
	DELETE_EMAIL_FAILED: "The confirmation email couldn't be sent. Please try again later.",
	STAFF_ACCOUNT:
		"Staff accounts (Contributor and above) can't be deleted here. Ask an administrator.",
	DELETE_LINK_INVALID:
		"This link isn't valid or has already been used. You can ask for a new one from your account page.",
	DELETE_LINK_EXPIRED: "This link has expired. You can ask for a new one from your account page.",
	DELETE_FAILED:
		"Your account couldn't be deleted just now, and this link is used up. Please ask for a new one from your account page.",
	NAME_TOO_LONG: "A display name can be at most 50 characters.",
	NAME_INVALID_CHARACTERS:
		"A display name needs letters, numbers or symbols, and can't contain line breaks or invisible characters.",
	NAME_LOOKS_LIKE_EMAIL:
		"That looks like an email address. Display names are public, so please choose something else.",
	NAME_RATE_LIMITED: "Too many name changes. Please wait a little and try again.",
	NAME_STAFF: "Staff accounts get their name from an administrator, in the admin's Users page.",
	NAME_FAILED: "Your display name couldn't be saved just now. Please try again later.",
};

/** What the deletion page says when a purge target fails, by the target's error code. */
export function purgeErrorMessage(code: string): string {
	switch (code) {
		case "stripe-error":
			return "A subscription couldn't be cancelled with Stripe.";
		case "incomplete":
			return "There was more to delete than it could finish this time.";
		case "missing-route":
			return "This part of the site can't delete account data.";
		case "STORAGE_INDEXES_NOT_READY":
			return "This part of the site is still starting up.";
		case "not-configured":
			return "This part of the site isn't set up to delete account data.";
		default:
			return "Something went wrong.";
	}
}

/** Whether an error code belongs to the account page's display-name section. */
export function isNameError(code: string | null | undefined): boolean {
	return typeof code === "string" && code.startsWith("NAME_");
}

/** The message for an error code (the sign-in page's `?error=`), or null for unknown codes. */
export function errorMessage(code: string | null | undefined): string | null {
	return code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code as ErrorCode] : null;
}
