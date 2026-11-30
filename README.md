# EmDash Plugins

General-purpose plugins for [EmDash CMS](https://github.com/emdash-cms/emdash): payments and supporter access (Stripe, Patreon, Ko-fi), reader accounts, series and release schedules with early access, email notifications, likes and views, and feeds.

Each package works on its own on any EmDash site, whether that's a blog, a web serial, a podcast or a membership site. You configure each one to use your site's own content model.

All packages are free and open source (MIT). There are no paid tiers.

> **Status: phase 0 (foundations).** Nothing is published yet. The design is in [docs/architecture.md](docs/architecture.md), and feedback is welcome in issues.

## Packages

| Package | What it does |
|---|---|
| `@matterandmotion/emdash-payments` | Stripe, Patreon and Ko-fi. Supporter tiers, tips, access checks, patron-only comments, private feeds |
| `@matterandmotion/emdash-readers` | Reader accounts with magic-link sign-in, account pages, data export and deletion |
| `@matterandmotion/emdash-series` | Series and chapters for any collection: automatic numbering, navigation, structured data |
| `@matterandmotion/emdash-releases` | Release schedules, buffer alerts, hiatus mode, early access, members-only entries |
| `@matterandmotion/emdash-bookmarks` | Bookmarks, continue reading, follows |
| `@matterandmotion/emdash-notify` | "Email me when there's something new" for each series, sent through Resend |
| `@matterandmotion/emdash-engagement` | Likes, views, top lists |
| `@matterandmotion/emdash-feeds` | RSS, Atom and JSON Feed with images, a feed per series, private supporter feeds |
| `@matterandmotion/emdash-plugin-toolkit` | Helpers for writing EmDash plugins: schema checks, idempotency, crypto, migrations |

## Where it runs

- **Cloudflare Workers Paid** with D1. This is the primary target.
- **Self-hosted Node** with SQLite.

## Used by

- [`emdash-webcomic-kit`](https://github.com/matterandmotion/emdash-webcomic-kit), a complete webcomic site

## License

[MIT](LICENSE) © Matter & Motion
