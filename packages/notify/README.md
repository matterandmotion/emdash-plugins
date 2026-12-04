# @matterandmotion/emdash-notify

Email readers when something new is published on an [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers follow everything, one collection, or one series. Subscriptions use double opt-in, every email has an unsubscribe link, and delivery goes through [Resend](https://resend.com) or the site's own email (EmDash's email settings, such as SMTP).

> **Status: pre-release (0.x).** Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-notify
```

```js
// astro.config.mjs
import notify from "@matterandmotion/emdash-notify";

emdash({ database, storage, plugins: [notify] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [notify]`). Use one install path per site.

## Choosing how email is sent

Notify sends through Resend when a Resend API key is set, and through the site's own email otherwise.

| | Resend | The site's own email |
|---|---|---|
| Set up | A Resend account, a verified domain and an API key | EmDash's email settings: its built-in SMTP sender (in the admin, or `EMAIL_SMTP_*` variables) or an email provider plugin |
| Speed | 100 emails per request, up to 600 a minute | One email at a time, about 10 to 20 a minute |
| One-click unsubscribe headers | Yes | No: EmDash's messages can't carry custom headers. The link in every email still works. |
| Bounces and complaints | Stop further email, through a webhook | Arrive in the sender's mailbox; nothing stops further email |
| From address | The `fromAddress` setting | The site's email settings |

The site's own email suits a small list. Gmail and Yahoo require one-click unsubscribe headers from bulk senders (around 5,000 or more emails a day to their users), so switch to Resend well before that.

## Setup

1. **Email.** Either:
   - **Resend:** create an account, verify your sending domain, and create an API key with sending access; or
   - **the site's own email:** set up EmDash's email settings so the site can send email itself, for example over SMTP on port 587 or 465. On Cloudflare Workers, redeploy afterwards: EmDash's running instances read the selected email provider when they start, and saving the settings only updates the instance that handled the save (EmDash 1.6 and 1.7).
2. **Encryption key.** Secrets saved in the admin (the Resend API key, or an SMTP password) are encrypted with `EMDASH_ENCRYPTION_KEY`. Set that environment variable (a Worker secret on Cloudflare) before saving, and keep it with your backups.
3. **Settings** (admin → Plugins → Notify): the collections to announce, and for Resend the API key and a from address on your verified domain. Nothing is sent until these are set.
4. **Pages.** Add a subscribe form, a confirmation page and a manage page to your site (see below).
5. **Bounces (Resend, recommended).** In Resend, add a webhook for `email.bounced` and `email.complained` pointing at `https://<your site>/_emdash/api/plugins/mm-notify/webhooks/resend`, and paste its signing secret into the settings. Addresses that bounce or complain then stop receiving email.

## How it works

1. **A reader subscribes** through your form. The plugin emails a confirmation link to your confirmation page. Nothing else is sent until they confirm.
2. **You publish an entry** in an announced collection. If it was published within the last 48 hours (configurable), the plugin queues one notice for it. Republishing never sends again, and importing or republishing old entries never emails anyone.
3. **A task running every minute sends the notice**: with Resend in batches of 100, saving its place after each batch; with the site's email one at a time, saving its place after each email. Each reader gets one email even if several of their subscriptions match. Before sending, it checks that the entry is still published, and it drops a notice that waited longer than the recency window.
4. **Every email** links to your manage page. Through Resend it also carries `List-Unsubscribe` and `List-Unsubscribe-Post` headers, so mail apps show an unsubscribe button that works in one click.

A reader can follow:

| Scope | Gets |
|---|---|
| `all` | Every announced entry |
| `collection:<collection>` | Every entry in one collection |
| `series:<collection>:<series>` | One series (the entry's series field, default `series`) |

## Site pages

Plugin routes can only return data, so the pages that readers see belong to your site. The `/astro` helpers call the plugin in-process, so the pages are plain HTML forms:

```astro
---
// src/pages/subscribe/index.astro
import { NOTIFY_ERROR_MESSAGES, readSubscribeForm, scopeFor, subscribe } from "@matterandmotion/emdash-notify/astro";

Astro.response.headers.set("Cache-Control", "private, no-store");
let message = "";
if (Astro.request.method === "POST") {
	const result = await subscribe(Astro, await readSubscribeForm(Astro));
	message = result.ok ? "Check your inbox to confirm." : NOTIFY_ERROR_MESSAGES[result.error];
}
---
<form method="post">
	<input type="email" name="email" required />
	<input type="hidden" name="scope" value={scopeFor({ collection: "episodes" })} />
	<input type="text" name="website" hidden tabindex="-1" autocomplete="off" />
	<button>Subscribe</button>
</form>
<p>{message}</p>
```

| Helper | Use on |
|---|---|
| `subscribe(Astro, { email, scope?, website? })`, `readSubscribeForm(Astro)` | The subscribe form. `website` is a honeypot: keep the field hidden and empty. |
| `confirmSubscription(Astro, token)` | The confirmation page (`/subscribe/confirm?token=…` by default). Confirm on a button press (POST), not on page load, so link scanners can't confirm for people. |
| `manageSubscriptions(Astro, token, change?)` | The manage page (`/subscribe/manage?token=…`). Lists the address's subscriptions; `change` is `{ action: "unsubscribe", scope? }`, `{ action: "unsubscribe-all" }` or `{ action: "subscribe", scope }`. |
| `scopeFor({ collection?, series? })` | Builds scope strings. |
| `NOTIFY_ERROR_MESSAGES` | Default wording for each error. |

Pages that show these results must send `Cache-Control: private, no-store`. The demo site in this repository has complete examples in `fixtures/demo-site/src/pages/subscribe/`.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `collections` | *(empty)* | Comma-separated collections whose new entries are announced. |
| `seriesField` | `series` | Field holding an entry's series slug. |
| `recencyHours` | `48` | Only entries published this recently are announced. |
| `fromAddress` | | With Resend: `Name <address@your-domain>`, on a domain verified in Resend. Not used with the site's own email. |
| `replyTo` | | Optional reply-to address. |
| `resendApiKey` | | Secret. Leave empty to send through the site's own email. |
| `resendWebhookSecret` | | Secret, `whsec_…`, from the Resend webhook. |
| `confirmPath` | `/subscribe/confirm` | Your confirmation page (a path or an absolute URL). |
| `managePath` | `/subscribe/manage` | Your manage page. |
| `subjectTemplate` | `{title} — {site}` | Placeholders: `{title}`, `{site}`, `{series}`. |

## Routes

Under `/_emdash/api/plugins/mm-notify/` (`r_…` for registry installs):

| Route | Access | Purpose |
|---|---|---|
| `POST subscribe` | Public | `{ email, scope?, website? }` → `{ ok, error? }`. Rate-limited to 10 requests an hour per IP. Answers the same for new and existing subscribers. |
| `POST confirm` | Public | `{ token }` → `{ ok, scope, label, email }` (email masked). |
| `POST manage` | Public | `{ token, action?, scope? }` → the address's subscriptions. |
| `GET/POST unsubscribe?token=` | Public | The `List-Unsubscribe` target. POST (one-click, RFC 8058) unsubscribes; GET redirects to the manage page. |
| `POST webhooks/resend` | Public, signed | Resend `email.bounced` (permanent) and `email.complained` events. |
| `POST stats` | Administrators | How email is sent (`delivery`: `resend`, `site` or null), setup problems, subscriber counts and the last 10 notices. |
| `POST export` | Administrators | `{ cursor? }` → 100 subscriptions per page. |
| `POST account/export` | Administrators and site code | `{ email, userId? }` → `{ ok: true, data: { email, subscriptions } }`: the address's subscriptions (scope, status, dates), without link tokens. |
| `POST account/purge` | Administrators and site code | `{ email, userId? }` → `{ ok: true, deleted: { subscriptions } }`: deletes the address's subscriptions. A second call deletes nothing. |

`account/export` and `account/purge` follow the shape `emdash-readers` expects from the plugins it calls for account export and deletion: list `mm-notify` in `readers({ purgeTargets })`. Site code calls them in-process; over HTTP they need an administrator.

A token in a link belongs to one subscription, and lets whoever has it manage all subscriptions of that address. Tokens are signed with a key the plugin creates on first use; they don't expire, so old unsubscribe links keep working.

## Hooks

| Hook | Does |
|---|---|
| `content:afterPublish` | Queues a notice for a new entry in an announced collection. |
| `cron` (`drain`, every minute) | Sends queued notices in batches of 100 and deletes expired rate-limit counters. |
| `plugin:activate` | Schedules the task and logs missing settings. |

Capabilities: `content:read`, `network:request` (only to `api.resend.com`) and `email:send` (the site's own email).

## Data and limits

- **Storage:** `subscriptions` (email, scope, status and timestamps), `notices` (one per announced entry, with send progress), `limits` (hashed-IP counters, deleted after two hours).
- **KV:** `state:link-key`, the token-signing key. Deleting it invalidates every link in past emails.
- **Personal data:** email addresses. `export`, `account/export` and `account/purge` cover access and erasure requests; IP addresses are never stored. A notice keeps the last address it emailed only while it's being sent.
- **Throughput:** through Resend, up to 600 emails a minute per site (six batches of 100); Resend's default limit is 10 requests a second. Through the site's own email, about 10 to 20 a minute, within the email provider's own limits. A run cut off mid-send can email one reader twice; otherwise nobody gets a notice twice.
- **Not yet:** scheduled digests, a catch-up task for entries published while sending was broken, and other email providers.

## License

MIT © Matter & Motion
