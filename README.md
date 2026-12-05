# EmDash Plugins

General-purpose plugins for [EmDash CMS](https://github.com/emdash-cms/emdash): payments and supporter access (Stripe, Patreon, Ko-fi), reader accounts, series and release schedules with early access, email notifications, likes and views, and feeds.

Each package works on its own on any EmDash site, whether that's a blog, a web serial, a podcast or a membership site. You configure each one to use your site's own content model.

All packages are free and open source (MIT). There are no paid tiers.

> **Status: pre-release (0.x).** Five packages are on npm; four more were built in phase 2 and aren't published yet. The design is in [docs/architecture.md](docs/architecture.md), and feedback is welcome in issues.

## Packages

| Package | What it does | Status |
|---|---|---|
| [`@matterandmotion/emdash-payments`](packages/payments) | Stripe, Patreon and Ko-fi: supporter tiers, tips and purchases (also for guests), one access check for gated pages, supporter-only comments, private supporter feeds, admin pages | Not published yet |
| [`@matterandmotion/emdash-readers`](packages/readers) | Reader accounts with magic-link sign-in, display names, account pages, data export and deletion, and a guard that keeps readers out of the admin and media API | Not published yet |
| [`@matterandmotion/emdash-series`](packages/series) | Series and chapters for any collection: automatic numbering, navigation, structured data | On npm |
| [`@matterandmotion/emdash-releases`](packages/releases) | Early access and members-only entries, release schedules with slot reservations, hiatus mode, low-buffer alerts | Not published yet |
| [`@matterandmotion/emdash-bookmarks`](packages/bookmarks) | Bookmarks, continue reading and follows, with a guest mode that merges into the account on sign-in | Not published yet |
| [`@matterandmotion/emdash-notify`](packages/notify) | "Email me when there's something new" for everything, a collection or a series, through Resend or the site's own email; early-access emails for supporters | On npm |
| [`@matterandmotion/emdash-engagement`](packages/engagement) | Likes, views, top lists | On npm |
| [`@matterandmotion/emdash-feeds`](packages/feeds) | RSS, Atom and JSON Feed with images, for site-wide, per-series and private supporter feeds | On npm |
| [`@matterandmotion/emdash-plugin-toolkit`](packages/plugin-toolkit) | Helpers for writing EmDash plugins: schema checks, idempotency, typed storage and rate limits, crypto, migrations | On npm |

## Where it runs

- **Cloudflare Workers Paid** with D1. This is the primary target.
- **Self-hosted Node** with SQLite.

## Used by

- [`emdash-webcomic-kit`](https://github.com/matterandmotion/emdash-webcomic-kit), a complete webcomic site

## License

[MIT](LICENSE) © Matter & Motion
