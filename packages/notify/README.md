# @matterandmotion/emdash-notify

Email readers when something new is published on an [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers follow everything, one collection, or one series. Subscriptions use double opt-in, every email has one-click unsubscribe, and delivery goes through [Resend](https://resend.com).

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

## Setup

1. **Resend.** Create an account, verify your sending domain, and create an API key with sending access.
2. **Encryption key.** The API key is saved as a secret setting, which EmDash encrypts with `EMDASH_ENCRYPTION_KEY`. Set that environment variable (a Worker secret on Cloudflare) before saving, and keep it with your backups.
3. **Settings** (admin → Plugins → Notify): the API key, a from address on your verified domain, and the collections to announce. Nothing is sent until all three are set.
4. **Pages.** Add a subscribe form, a confirmation page and a manage page to your site (see below).
5. **Bounces (recommended).** In Resend, add a webhook for `email.bounced` and `email.complained` pointing at `https://<your site>/_emdash/api/plugins/mm-notify/webhooks/resend`, and paste its signing secret into the settings. Addresses that bounce or complain then stop receiving email.

## How it works

1. **A reader subscribes** through your form. The plugin emails a confirmation link to your confirmation page. Nothing else is sent until they confirm.
2. **You publish an entry** in an announced collection. If it was published within the last 48 hours (configurable), the plugin queues one notice for it. Republishing never sends again, and importing or republishing old entries never emails anyone.
3. **A task running every minute sends the notice** in batches of 100, saving its place after each batch. Each reader gets one email even if several of their subscriptions match. Before sending, it checks that the entry is still published, and it drops a notice that waited longer than the recency window.
4. **Every email** links to your manage page and carries `List-Unsubscribe` and `List-Unsubscribe-Post` headers, so mail apps show an unsubscribe button that works in one click.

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
| `fromAddress` | | `Name <address@your-domain>`; the domain must be verified in Resend. |
| `replyTo` | | Optional reply-to address. |
| `resendApiKey` | | Secret. |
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
| `POST stats` | Administrators | Setup problems, subscriber counts and the last 10 notices. |
| `POST export` | Administrators | `{ cursor? }` → 100 subscriptions per page. |
| `POST account/purge` | Administrators | `{ email }` → deletes the address's subscriptions. |

A token in a link belongs to one subscription, and lets whoever has it manage all subscriptions of that address. Tokens are signed with a key the plugin creates on first use; they don't expire, so old unsubscribe links keep working.

## Hooks

| Hook | Does |
|---|---|
| `content:afterPublish` | Queues a notice for a new entry in an announced collection. |
| `cron` (`drain`, every minute) | Sends queued notices in batches of 100 and deletes expired rate-limit counters. |
| `plugin:activate` | Schedules the task and logs missing settings. |

Capabilities: `content:read` and `network:request` (only to `api.resend.com`).

## Data and limits

- **Storage:** `subscriptions` (email, scope, status and timestamps), `notices` (one per announced entry, with send progress), `limits` (hashed-IP counters, deleted after two hours).
- **KV:** `state:link-key`, the token-signing key. Deleting it invalidates every link in past emails.
- **Personal data:** email addresses. `export` and `account/purge` cover access and erasure requests; IP addresses are never stored.
- **Throughput:** up to 600 emails a minute per site (six batches of 100). Resend's default limit is 10 requests a second.
- **Not yet:** scheduled digests, a catch-up task for entries published while sending was broken, and other email providers.

## License

MIT © Matter & Motion
