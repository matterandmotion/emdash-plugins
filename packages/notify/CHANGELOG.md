# @matterandmotion/emdash-notify

## 0.3.0

### Minor Changes

- 3d9d627: Adds a hub-only `account/export` route (`{ email }` → the address's subscriptions, without link tokens) and changes the answer of `account/purge`: it now returns `{ ok: true, deleted: { subscriptions: <n> } }` instead of `{ deleted: <n> }`. Code that reads the old `deleted` number needs updating. Both routes accept `{ email }` or `{ userId, email }`, the shape `emdash-readers` uses for account export and deletion. Finished notices also no longer keep the last address they emailed.
- 4405f62: Fixes from the phase 2 review. The cron tasks now count their bridge calls and stop while they can still save their place, so sending through the site's own email no longer runs past Cloudflare's 30-call limit (up to 10 emails a minute, down from the 10–20 the README claimed), and nobody is emailed twice when a run is cut off. A Resend batch whose answer was lost is retried with exactly the same readers under the same idempotency key, so deliveries queued meanwhile are no longer marked sent without being sent. `account/export` and `account/purge` also find the supporter records and waiting supporter emails of a reader's other addresses, by a keyed hash of the user ID stored when site code names the user in `supporters/queue`; `account/purge` keeps a hash of each address that had opted out, bounced or complained (a new `suppressions` collection), answers `suppressed` (how many), and answers `{ ok: false, error: "incomplete" }` when there's more than a page to delete. Error messages are saved without email addresses, and idle runs delete old supporter deliveries every minute instead of 100 an hour.
- dd3a24d: Adds supporter emails: hub-only `supporters/queue` (one message to up to 50 addresses, at most once per address and per site user) and `supporters/task` (the site task's progress and lease) routes, a `supporters` cron task that sends them, and their own `supporters` scope, so supporters can stop these emails without leaving the public announcements. `sendSupporterEmails()` in `@matterandmotion/emdash-notify/astro` emails supporters when an entry opens to them early (with `emdash-releases` and `emdash-payments`), and `supporterEmails()` from the new `@matterandmotion/emdash-notify/supporters` export runs it on EmDash's cron. `account/purge` now also reports `deleted.deliveries`, `account/export` lists waiting supporter emails, `stats` counts supporter records apart from public subscriptions, and a bounce or complaint also stops supporter emails.

## 0.2.0

### Minor Changes

- 0c9aedc: Sends through the site's own email (EmDash's email settings, such as its built-in SMTP sender) when no Resend API key is set. Emails go out one at a time, about 10 to 20 a minute, with the place saved after each, and without one-click unsubscribe headers or bounce handling, which stay Resend features. The plugin now declares the `email:send` capability, and the stats route reports which method is in use.

## 0.1.0

### Minor Changes

- c262618: First release: email subscriptions per site, collection or series, with double opt-in, one-click unsubscribe, batched Resend delivery from a cron task, bounce and complaint webhooks, admin stats, export and purge, and `/astro` helpers for subscription pages.

### Patch Changes

- 9e58b63: First release of `emdash-engagement`: likes, view counts and all-time or weekly top lists, counted from the browser with daily-salted visitor hashes, plus an `Engagement.astro` component and `/astro` helpers. The toolkit adds `typedStore()`, `withinLimit()` and `pruneExpired()`, which `emdash-notify` now uses.
