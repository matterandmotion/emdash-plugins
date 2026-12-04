/** The sign-in email. Plain wording, no tracking, and a text part first. */

export interface SignInEmail {
	to: string;
	subject: string;
	text: string;
	html: string;
}

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function buildSignInEmail(input: {
	to: string;
	link: string;
	siteName: string;
	/** True when following the link creates the account. */
	newAccount: boolean;
}): SignInEmail {
	const { siteName, link } = input;
	const subject = input.newAccount
		? `Confirm your email for ${siteName}`
		: `Sign in to ${siteName}`;
	const action = input.newAccount
		? `Open this link to confirm your email and create your account on ${siteName}:`
		: `Open this link to sign in to ${siteName}:`;
	const button = input.newAccount ? "Confirm and sign in" : "Sign in";
	const expiry = "The link works once and expires in 15 minutes.";
	const ignore = "If you didn't ask for it, you can ignore this email.";
	return {
		to: input.to,
		subject,
		text: `${action}\n\n${link}\n\n${expiry}\n${ignore}\n`,
		html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 560px; margin: 0 auto; padding: 24px;">
<p>${escapeHtml(action)}</p>
<p><a href="${escapeHtml(link)}" style="display: inline-block; padding: 10px 20px; border-radius: 6px; background: #1f2937; color: #ffffff; text-decoration: none;">${escapeHtml(button)}</a></p>
<p style="font-size: 14px; color: #555555;">${escapeHtml(expiry)} ${escapeHtml(ignore)}</p>
</body>
</html>`,
	};
}

/** The email that confirms an account deletion. Nothing is deleted until the reader presses the button on the page it links to. */
export function buildDeletionEmail(input: {
	to: string;
	link: string;
	siteName: string;
}): SignInEmail {
	const { siteName, link } = input;
	const subject = `Confirm deleting your account on ${siteName}`;
	const action = `You asked to delete your account on ${siteName}. Open this link to confirm:`;
	const note =
		"Nothing is deleted until you press the button on that page. The link works once and expires in 15 minutes.";
	const ignore = "If you didn't ask for this, ignore this email: your account stays as it is.";
	return {
		to: input.to,
		subject,
		text: `${action}\n\n${link}\n\n${note}\n${ignore}\n`,
		html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 560px; margin: 0 auto; padding: 24px;">
<p>${escapeHtml(action)}</p>
<p><a href="${escapeHtml(link)}" style="display: inline-block; padding: 10px 20px; border-radius: 6px; background: #1f2937; color: #ffffff; text-decoration: none;">Review and delete my account</a></p>
<p style="font-size: 14px; color: #555555;">${escapeHtml(note)} ${escapeHtml(ignore)}</p>
</body>
</html>`,
	};
}
