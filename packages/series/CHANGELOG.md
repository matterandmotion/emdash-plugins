# @matterandmotion/emdash-series

## 0.1.1

### Patch Changes

- 0158722: Structured data now gives the series URL as a full URL (it was a path, such as `/the-lighthouse`, on sites without a configured site URL), and resolves a canonical URL that's a path against the page's URL.

## 0.1.0

### Minor Changes

- 171ffaf: First release. `emdash-series` numbers installments automatically, adds previous/next navigation (a public route and `/astro` helpers), JSON-LD structured data, reserved series slugs and an admin health report. The toolkit adds `rejectSave()` for refusing saves from `content:beforeSave`.
