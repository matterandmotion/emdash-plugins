# @matterandmotion/emdash-notify

## 0.1.0

### Minor Changes

- c262618: First release: email subscriptions per site, collection or series, with double opt-in, one-click unsubscribe, batched Resend delivery from a cron task, bounce and complaint webhooks, admin stats, export and purge, and `/astro` helpers for subscription pages.

### Patch Changes

- 9e58b63: First release of `emdash-engagement`: likes, view counts and all-time or weekly top lists, counted from the browser with daily-salted visitor hashes, plus an `Engagement.astro` component and `/astro` helpers. The toolkit adds `typedStore()`, `withinLimit()` and `pruneExpired()`, which `emdash-notify` now uses.
