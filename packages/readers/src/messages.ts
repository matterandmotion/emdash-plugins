/** Error codes the sign-in routes return, and what the pages say for each. */

export type ErrorCode =
	| "NOT_CONFIGURED"
	| "INVALID_EMAIL"
	| "TURNSTILE_FAILED"
	| "RATE_LIMITED"
	| "EMAIL_NOT_CONFIGURED"
	| "SESSION_UNAVAILABLE"
	| "INVALID_TOKEN"
	| "TOKEN_EXPIRED"
	| "SIGNUP_CLOSED"
	| "ACCOUNT_DISABLED";

export const MESSAGES: Record<ErrorCode, string> = {
	NOT_CONFIGURED: "EmDash is not initialized.",
	INVALID_EMAIL: "Enter a valid email address.",
	TURNSTILE_FAILED: "The security check didn't pass. Please try again.",
	RATE_LIMITED: "Too many sign-in requests. Please wait a little and try again.",
	EMAIL_NOT_CONFIGURED:
		"Sign-in by email isn't available: this site has no email provider set up yet.",
	SESSION_UNAVAILABLE: "Sign-in needs an Astro session driver.",
	INVALID_TOKEN: "This sign-in link isn't valid or has already been used.",
	TOKEN_EXPIRED: "This sign-in link has expired.",
	SIGNUP_CLOSED: "This address can't create an account here.",
	ACCOUNT_DISABLED: "This account is disabled.",
};

/** The message for an error code (the sign-in page's `?error=`), or null for unknown codes. */
export function errorMessage(code: string | null | undefined): string | null {
	return code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code as ErrorCode] : null;
}
