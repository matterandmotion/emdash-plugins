/**
 * Email content. Deliberately plain: one link, readable without images, a
 * text part for every HTML part, and the manage link in every email.
 */

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** Fills `{title}`, `{site}` and `{series}`; unknown placeholders stay as they are. */
export function fillTemplate(template: string, values: Record<string, string>): string {
	return template
		.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
}

const STYLE =
	"font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111;max-width:36rem";
const SMALL = "font-size:13px;color:#555";

function page(body: string): string {
	return `<!doctype html><html><body style="${STYLE}">${body}</body></html>`;
}

export interface Message {
	subject: string;
	html: string;
	text: string;
}

export function confirmationMessage(input: {
	site: string;
	scopeLabel: string;
	confirmUrl: string;
}): Message {
	const site = escapeHtml(input.site);
	const url = escapeHtml(input.confirmUrl);
	return {
		subject: `Confirm your subscription to ${input.site}`.slice(0, 200),
		html: page(
			`<p>Please confirm that you want email about ${escapeHtml(input.scopeLabel)} from ${site}.</p>` +
				`<p><a href="${url}">Confirm my subscription</a></p>` +
				`<p style="${SMALL}">If you didn't ask for this, ignore this email and you won't hear from us again.</p>`,
		),
		text:
			`Please confirm that you want email about ${input.scopeLabel} from ${input.site}:\n\n` +
			`${input.confirmUrl}\n\n` +
			"If you didn't ask for this, ignore this email and you won't hear from us again.\n",
	};
}

export function notificationMessage(input: {
	subject: string;
	site: string;
	title: string;
	url: string;
	scopeLabel: string;
	manageUrl: string;
}): Message {
	const url = escapeHtml(input.url);
	const manage = escapeHtml(input.manageUrl);
	return {
		subject: input.subject,
		html: page(
			`<p>New on ${escapeHtml(input.site)}:</p>` +
				`<p style="font-size:20px;margin:0 0 1em"><a href="${url}"><strong>${escapeHtml(input.title)}</strong></a></p>` +
				`<p><a href="${url}">Read it now</a></p>` +
				`<hr style="border:none;border-top:1px solid #ddd">` +
				`<p style="${SMALL}">You're receiving this because you subscribed to ${escapeHtml(input.scopeLabel)}. ` +
				`<a href="${manage}">Manage or unsubscribe</a>.</p>`,
		),
		text:
			`New on ${input.site}: ${input.title}\n\n${input.url}\n\n` +
			`You're receiving this because you subscribed to ${input.scopeLabel}.\n` +
			`Manage or unsubscribe: ${input.manageUrl}\n`,
	};
}

/**
 * An email site code sends to supporters (`supporters/queue`): a short intro,
 * the title and the link, and nothing of the entry itself. The footer says
 * why the reader got it and links to the manage page, where they can stop
 * these emails without touching their other subscriptions.
 */
export function supporterMessage(input: {
	subject: string;
	site: string;
	intro: string;
	title: string;
	url: string;
	manageUrl: string;
}): Message {
	const url = escapeHtml(input.url);
	const manage = escapeHtml(input.manageUrl);
	return {
		subject: input.subject,
		html: page(
			`<p>${escapeHtml(input.intro)}</p>` +
				`<p style="font-size:20px;margin:0 0 1em"><a href="${url}"><strong>${escapeHtml(input.title)}</strong></a></p>` +
				`<p><a href="${url}">Read it now</a></p>` +
				`<hr style="border:none;border-top:1px solid #ddd">` +
				`<p style="${SMALL}">You're receiving this because you're a supporter of ${escapeHtml(input.site)}. ` +
				`<a href="${manage}">Stop these emails</a>.</p>`,
		),
		text:
			`${input.intro}\n\n${input.title}\n${input.url}\n\n` +
			`You're receiving this because you're a supporter of ${input.site}.\n` +
			`Stop these emails: ${input.manageUrl}\n`,
	};
}
