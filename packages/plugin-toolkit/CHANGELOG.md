# @matterandmotion/emdash-plugin-toolkit

## 0.1.0

### Minor Changes

- 9e58b63: First release of `emdash-engagement`: likes, view counts and all-time or weekly top lists, counted from the browser with daily-salted visitor hashes, plus an `Engagement.astro` component and `/astro` helpers. The toolkit adds `typedStore()`, `withinLimit()` and `pruneExpired()`, which `emdash-notify` now uses.
- 171ffaf: First release. `emdash-series` numbers installments automatically, adds previous/next navigation (a public route and `/astro` helpers), JSON-LD structured data, reserved series slugs and an admin health report. The toolkit adds `rejectSave()` for refusing saves from `content:beforeSave`.
