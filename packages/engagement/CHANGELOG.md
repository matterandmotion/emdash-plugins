# @matterandmotion/emdash-engagement

## 0.1.1

### Patch Changes

- 0158722: The view count reads "1 view" instead of "1 views". The new `viewLabel` prop sets the word after a count of one; `viewsLabel` covers other counts, chosen by the page language's plural rules. Counts no longer drop back after the visitor's own view or like (a reload within the 30-second cache showed "0 views" right after "1 view").

## 0.1.0

### Minor Changes

- 9e58b63: First release of `emdash-engagement`: likes, view counts and all-time or weekly top lists, counted from the browser with daily-salted visitor hashes, plus an `Engagement.astro` component and `/astro` helpers. The toolkit adds `typedStore()`, `withinLimit()` and `pruneExpired()`, which `emdash-notify` now uses.
