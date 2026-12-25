# @matterandmotion/emdash-payments

## 0.1.1

### Patch Changes

- 6f67edc: Clearer prices and dates for readers, and clearer states for admins.
  
  - `SupportButton` shows what a tier costs ("$3 a month") when it has one price. Before, readers only saw the price in Stripe's checkout. New labels: `perDay`, `perWeek`, `perMonth`, `perYear`, `everyDays`, `everyWeeks`, `everyMonths` and `everyYears`.
  - `TipJar` shows the amount field only once "Another amount" is chosen.
  - A membership taken away by an admin, a refund or a dispute shows the day that happened on the account page, not the end date it was given for. Access itself always ended at once.
  - Access given through a date reads "Active until" that date, not the day after.
  - The Supporters page marks memberships that won't renew, and the dashboard widget says when there's no recurring revenue instead of "not known yet".
  - New in `/astro/ui`: `singlePrice` and `formatLastDay`.

## 0.1.0

### Minor Changes

- de6d571: First release. Readers can support your site through Stripe subscriptions, tips and one-off purchases (signed in, or as guests), Patreon memberships or Ko-fi, and your pages ask one question before showing anything gated: does this reader hold this tier, or own this product (`getAccess()` and `tierCheck()` from `/astro`)? Memberships and purchases are matched to readers by the account that paid, their account email, or other addresses they confirm by email. Refunds and disputes take access away until you clear it, and you can grant access by hand. Admin pages cover setup, tiers, products, supporters, orders, linked emails and the webhook log, with a dashboard widget for memberships and recurring revenue. Optional extras: supporter-only comments on the collections you choose, private RSS feeds for supporters, a public wall of Ko-fi supporters, and ready-made components (support, buy and tip buttons, links to your Patreon and Ko-fi pages, a locked panel, and account sections for memberships, linked emails and the private feed). Readers' data can be exported and deleted through `emdash-readers`. You'll need `EMDASH_ENCRYPTION_KEY` set before saving any keys, and each provider set up as the README describes (a Stripe restricted key and webhook, a Patreon API client and webhook, a Ko-fi verification token). With the client's ID, secret and creator tokens, the Patreon token is renewed automatically; if Patreon stops accepting it, you get an alert by email and on the admin pages, and patrons keep their access for up to 14 days while you reconnect. Works on EmDash 1.6 and later, in-process or sandboxed; it asks for network access (Stripe, Patreon, Cloudflare Turnstile), sending email and reading user accounts.
