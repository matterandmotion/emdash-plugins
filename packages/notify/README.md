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
| Speed | 100 emails per request, up to 600 a minute | One email at a time, up to 10 a minute (fewer when the mail server is slow) |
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
3. **A task running every minute sends the notice**: with Resend in batches of 100, with the site's email one at a time. It saves its place before each batch or email goes out, so nobody gets a notice twice: a batch whose answer never arrived is sent again with the same readers under the same idempotency key, which Resend doesn't send twice, and a run cut off during an email skips that reader. Each reader gets one email even if several of their subscriptions match. Before sending, it checks that the entry is still published, and it drops a notice that waited longer than the recency window.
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

## Supporter emails

Notify can also email a site's supporters, for example when an entry opens to them early. Plugins can't call each other, so trusted site code joins three of them, calling their hub-only routes in-process:

1. [`emdash-releases`](https://github.com/matterandmotion/emdash-plugins/tree/main/packages/releases#readme) `gated/opened`: early-access entries that opened since the last run (title, slug, tier; no content);
2. [`emdash-payments`](https://github.com/matterandmotion/emdash-plugins/tree/main/packages/payments#readme) `supporters/list`: who holds each entry's tier (readers who opted out there, and revoked memberships, are left out);
3. notify `supporters/queue`: one message per entry, sent by notify's `supporters` task.

`sendSupporterEmails(options)` from `@matterandmotion/emdash-notify/astro` does all three, and keeps its place in notify between runs. Run it periodically, in one of two ways:

- **Any target: the `supporterEmails()` plugin.** It runs the task on EmDash's own cron (every five minutes by default), on Node and on Cloudflare, and gives administrators a `run` route (`POST /_emdash/api/plugins/mm-supporter-emails/run`) to run it at once:

  ```js
  // astro.config.mjs
  import notify from "@matterandmotion/emdash-notify";
  import { supporterEmails } from "@matterandmotion/emdash-notify/supporters";

  emdash({
  	plugins: [releases, payments, notify, supporterEmails({ earlyPath: "/early/{slug}" })],
  });
  ```

- **Cloudflare: your Worker's own Cron Trigger.** Extend `EmDashWorker`, handle your expression and pass the rest on, and add the expression to `triggers.crons` in `wrangler.jsonc`. This keeps the work out of EmDash's cron run, which runs its tasks one after another:

  ```ts
  // src/worker.ts (wrangler.jsonc: "triggers": { "crons": ["* * * * *", "*/5 * * * *"] })
  import { EmDashWorker } from "@emdash-cms/cloudflare/worker";
  import { sendSupporterEmails } from "@matterandmotion/emdash-notify/astro";

  export { EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";

  export default class SiteWorker extends EmDashWorker {
  	override scheduled(controller: ScheduledController) {
  		if (controller.cron !== "*/5 * * * *") return super.scheduled(controller);
  		this.ctx.waitUntil(sendSupporterEmails({ earlyPath: "/early/{slug}" }).then(console.log));
  	}
  }
  ```

  On Node, call `sendSupporterEmails()` from any scheduler that runs inside the site's server process, or use the plugin.

Use one of the two, not both. Options (all optional):

| Option | Default | Meaning |
|---|---|---|
| `earlyPath` | `/early/{slug}` | The early-access page, with `{collection}`, `{id}`, `{slug}` and `{series}`. An entry missing a value the pattern needs is skipped. In code, `link(entry)` can build it instead. |
| `defaultTier` | every supporter | The tier to email when an entry, its series and the releases settings name none. |
| `subject` | `Early access: {title}` | With `{title}` and `{site}`. |
| `intro` | `Supporters can read this before everyone else:` | The line above the title. |
| `releases`, `payments`, `notify` | `mm-releases`, `mm-payments`, `mm-notify` | Plugin IDs, for registry installs. |
| `timeBudgetMs` | `25000` | A run stops starting new work after this long; the next run carries on. |
| `schedule` (plugin only) | `*/5 * * * *` | When EmDash's cron runs the task (UTC). |

**What readers get.** One email per entry: the intro, the title linking to the early-access page, a line saying they get it because they support the site, and a link to stop these emails. Nothing of the entry itself; the early-access page checks the reader's access again. With Resend the email also carries `List-Unsubscribe`, which stops only supporter emails. Readers can also opt out in their account (`emdash-payments`' `emails/preferences`).

**How it stays at most once.**
- Each run reads entries that opened since the last one. The first run only records the time, so turning this on never emails about entries that opened before. Runs hold a lease in notify (`supporters/task`), so two never overlap, and a run that stops early (time budget, error) saves its place.
- Notify keeps one delivery per (entry, address), and per (entry, site user) when payments knows the user, so a reader who pays with two addresses gets one email, and running the task again over the same time sends nothing new.
- A Resend batch is keyed by the deliveries in it, and the key is saved on them before the request. A batch whose answer never arrived (or whose run was cut off) goes again alone, with the same deliveries under the same key, so Resend sends nothing twice and newer deliveries wait for their own batch. Through the site's email, each delivery is marked sent just before its email goes out.
- Each address gets its own `supporters` subscription record. Stopping supporter emails (the manage page, or one click in the mail app) leaves the public announcements alone, and leaving the announcements leaves supporter emails alone. A bounce or complaint stops both. Supporter emails come back from the manage page only for an address that had them.
- A message stops at the entry's public release (`expiresAt`): an email still waiting then is dropped.

**Needs:** the site's address (EmDash's site URL, or `EMDASH_SITE_URL`), because the links in an email must be absolute; without it `supporters/queue` answers `no-site-url` and the task tries again next time. Sending set up as for announcements (Resend, or the site's own email); the announced collections don't matter. `emdash-payments`' *Supporter emails* setting turned on (the default); when it's off the task sends nothing and moves on.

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
| `POST stats` | Administrators | How email is sent (`delivery`: `resend`, `site` or null), setup problems, subscriber counts, the last 10 notices, and supporter emails (`supporterEmails`: supporter records by status, deliveries waiting, the last 5 messages). |
| `POST export` | Administrators | `{ cursor? }` → 100 subscriptions per page. |
| `POST account/export` | Administrators and site code | `{ userId, email? }` → `{ ok: true, data: { email, subscriptions, supporterEmails, suppression } }`: the account email's subscriptions, the `supporters` records of the reader's other addresses (found by user), each with its address, scope, status and dates, without link tokens; the supporter emails waiting for any of them; and an opt-out kept from an earlier deletion of the account email, if any. |
| `POST account/purge` | Administrators and site code | `{ userId, email? }` → `{ ok: true, deleted: { subscriptions, deliveries }, suppressed }`: deletes what `account/export` lists, keeping a hash of each address that had opted out (see below). `{ ok: false, error: "incomplete", deleted }` when there was more than a page of anything; call again (`emdash-readers` does). A second call deletes nothing. |
| `POST supporters/queue` | Administrators and site code | `{ message: { key, title, url, subject?, intro?, expiresAt? }, recipients }` → `{ ok, queued, skipped: { duplicate, optedOut, invalid } }`. Up to 50 recipients a call, as addresses or `{ email, userId? }`; each gets a message key once. `url` is absolute or a path on the site. Errors: `invalid-message`, `invalid-recipients`, `not-configured`, `no-site-url`. |
| `POST supporters/task` | Administrators and site code | The supporter-email task's progress and lease: `{ action: "take" }` → `{ ok, lease, task }` or `busy`; `{ action: "save", lease, task, release? }`; `{ action: "read" }`. |

`account/export` and `account/purge` follow the shape `emdash-readers` expects from the plugins it calls for account export and deletion: list `mm-notify` in `readers({ purgeTargets })`. Site code calls them in-process; over HTTP they need an administrator.

A reader's other addresses (linked, or paid with through Patreon, Ko-fi or a guest checkout) are found by user: when site code names the user in `supporters/queue` (`sendSupporterEmails()` does, from `emdash-payments`' `supporters/list`), the address's `supporters` record and its waiting emails carry a keyed hash of the user ID. Public subscriptions belong to an address, not an account: those of the account email are deleted, and another address's own manage link removes its public subscriptions.

A token in a link belongs to one subscription, and lets whoever has it manage all subscriptions of that address. Tokens are signed with a key the plugin creates on first use; they don't expire, so old unsubscribe links keep working.

## Hooks

| Hook | Does |
|---|---|
| `content:afterPublish` | Queues a notice for a new entry in an announced collection. |
| `cron` (`drain`, every minute) | Sends queued notices: up to six batches of 100 through Resend, or up to ten emails through the site's own email, per run. Runs with nothing to send delete expired rate-limit counters, every 15 minutes. |
| `cron` (`supporters`, every minute) | Sends queued supporter emails: up to two Resend batches of 100, or up to ten through the site's own email, per run. When there's nothing to send: two storage reads, and finished deliveries past 90 days are deleted, up to 400 a run (messages once an hour). Scheduled on activation, and by `supporters/queue` on sites that had notify before. |
| `plugin:activate` | Schedules the tasks and logs missing settings. |

Capabilities: `content:read`, `network:request` (only to `api.resend.com`) and `email:send` (the site's own email).

## Data and limits

- **Storage:** `subscriptions` (email, scope, status and timestamps; supporter records use the scope `supporters` and may carry a keyed hash of the site user), `notices` (one per announced entry, with send progress), `limits` (hashed-IP counters, deleted after two hours), `messages` (one per supporter message: key, subject, title, link, expiry), `deliveries` (one per supporter message and address, or site user, keyed by a hash under the link key) and `suppressions` (opt-outs kept after account deletion, below). Finished deliveries and messages are deleted after 90 days.
- **KV:** `state:link-key`, the token-signing key. Deleting it invalidates every link in past emails. `state:supporter-task`, the supporter-email task's progress and lease.
- **Personal data:** email addresses. `export`, `account/export` and `account/purge` cover access and erasure requests; IP addresses are never stored. A notice keeps the last address it emailed only while it's being sent, and a supporter delivery keeps its address only until it's sent or skipped. Error messages are saved without addresses (mail servers often quote the recipient). Supporter addresses come from site code and stay on the server; they reach only the email provider.
- **What's kept after account deletion:** for each deleted address that had stopped supporter emails, bounced or complained, a `suppressions` entry: a hash of the address under the link key, the status and its date, and nothing else. A supporter's pledge on Patreon or Ko-fi can outlive their account on the site, so their address can come back through `emdash-payments`; the entry keeps it from being emailed again against their earlier choice (and keeps complaints from piling up on the site's sending reputation). It holds no address, so it identifies nobody on its own; `account/export` shows it for the account email. Finished deliveries (hashed IDs, no address, deleted after 90 days) stay for the dedupe.
- **Throughput:** each cron run is one sandbox invocation, with 30 bridge calls on Cloudflare; runs plan for 28, keep the calls they need to save their place, and save it before each send. Through Resend, up to 600 announcement emails a minute (six batches of 100, three calls each; Resend's default limit is 10 requests a second) and 200 supporter emails. Through the site's own email, up to 10 of each a minute (two calls per email: the save and the send), fewer when the mail server is slow (a run stops starting emails after about 10 seconds), so 10,000 readers take about 17 hours; announcements older than the recency window (48 hours by default) are dropped unsent, so lists of more than about 28,000 readers need Resend. Nobody gets a notice twice; a run cut off by the platform during a send can skip that one reader.
- **Not yet:** scheduled digests, a catch-up task for entries published while sending was broken, and other email providers.

## License

MIT © Matter & Motion
