---
"@matterandmotion/emdash-notify": minor
---

Adds supporter emails: hub-only `supporters/queue` (one message to up to 50 addresses, at most once per address and per site user) and `supporters/task` (the site task's progress and lease) routes, a `supporters` cron task that sends them, and their own `supporters` scope, so supporters can stop these emails without leaving the public announcements. `sendSupporterEmails()` in `@matterandmotion/emdash-notify/astro` emails supporters when an entry opens to them early (with `emdash-releases` and `emdash-payments`), and `supporterEmails()` from the new `@matterandmotion/emdash-notify/supporters` export runs it on EmDash's cron. `account/purge` now also reports `deleted.deliveries`, `account/export` lists waiting supporter emails, `stats` counts supporter records apart from public subscriptions, and a bounce or complaint also stops supporter emails.
