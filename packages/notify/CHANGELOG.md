# @matterandmotion/emdash-notify

## 0.2.0

### Minor Changes

- 0c9aedc: Sends through the site's own email (EmDash's email settings, such as its built-in SMTP sender) when no Resend API key is set. Emails go out one at a time, about 10 to 20 a minute, with the place saved after each, and without one-click unsubscribe headers or bounce handling, which stay Resend features. The plugin now declares the `email:send` capability, and the stats route reports which method is in use.

## 0.1.0

### Minor Changes

- c262618: First release: email subscriptions per site, collection or series, with double opt-in, one-click unsubscribe, batched Resend delivery from a cron task, bounce and complaint webhooks, admin stats, export and purge, and `/astro` helpers for subscription pages.

### Patch Changes

- 9e58b63: First release of `emdash-engagement`: likes, view counts and all-time or weekly top lists, counted from the browser with daily-salted visitor hashes, plus an `Engagement.astro` component and `/astro` helpers. The toolkit adds `typedStore()`, `withinLimit()` and `pruneExpired()`, which `emdash-notify` now uses.
