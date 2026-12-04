# @matterandmotion/emdash-payments

Supporter tiers and access for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers subscribe through Stripe, pledge on Patreon or join on Ko-fi, tip, or buy things once; the plugin keeps a ledger of who supports at which tier and who bought what, and the site asks it one question before showing anything gated: does this reader hold this tier, or own this product?

> **Status: pre-release (0.x).** Stripe subscriptions, tips and purchases (also for guests), refunds and disputes, Patreon memberships, Ko-fi, linked emails, the supporters list, access granted by hand, and the admin pages and dashboard widget work. Settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-payments
```

```js
// astro.config.mjs
import payments from "@matterandmotion/emdash-payments";

emdash({ database, storage, plugins: [payments] });
```

It's a standard-format plugin, so it also runs sandboxed (`sandboxed: [payments]`). Use one install path per site.

## How it works

- **Tiers** have a rank (higher ranks include lower ones) and the Stripe prices, Patreon tiers and Ko-fi tiers that give them. A reader holds a tier while one of their memberships pays for one of them.
- **Products** are things bought once (an ebook, a bundle, an archive pass): a slug with the Stripe prices and Ko-fi shop items that give it. They have no rank; a page asks for one by slug.
- **Orders** record each one-off payment (a tip, a purchase, a Ko-fi donation or shop order): amount, currency, kind and status. No card or address data.
- **Webhooks keep the ledger.** Stripe, Patreon and Ko-fi send events to the plugin. It checks the signature (Ko-fi: the verification token) over the raw body, records each delivery once, re-reads the subscription, member or checkout from the provider where it can (so events arriving late or out of order can't roll anything back), and updates the reader's membership, order or purchase.
- **A nightly check catches what webhooks missed.** It pages through the Patreon campaign's members, a few pages a run, and closes memberships of patrons who left or stopped paying.
- **Memberships and purchases belong to readers** through the site user who started a Stripe checkout, through the reader's account email, or through other addresses the reader proved they own (linked emails). Patrons, Ko-fi supporters and guests (who paid without signing in) are matched by the email they paid with.
- **The site decides what is gated.** Pages ask `getAccess()` (or `emdash-releases`' `getEarlyEntry` with `tierCheck()`), and the plugin answers yes or no. Public plugin routes never decide access.

Changing which prices or Patreon or Ko-fi tiers give a tier (or which items give a product) applies to existing supporters at once, because memberships and purchases record what was paid for, and tiers and products decide what that unlocks. A price or shop item belongs to one tier or one product, never both.

## Access rules

| Stripe subscription | Access |
|---|---|
| `active`, `trialing` | Until the end of the paid period, plus two days for the renewal to arrive |
| Cancelled at period end | Until the end of the paid period |
| `past_due` (a renewal failed; Stripe retries) | For `graceDays` after the unpaid period started (3 by default) |
| `canceled`, `unpaid`, `paused`, `incomplete` | None |

A refund or a dispute takes access away at once and keeps it away until an admin clears it (see "Refunds and disputes").

| Patreon member (`patron_status`, last charge) | Access |
|---|---|
| `active_patron`, last charge `Paid`, `Pending` or none yet | Until `next_charge_date` plus two days for the renewal; without it, the last charge date plus the pledge cadence (`pledge_cadence` months) plus two days |
| `active_patron` with no charge dates (a gift, a trial) | 35 days from the last read; the nightly check renews it while the membership lasts |
| `declined_patron`, or last charge `Declined` (Patreon retries) | For `graceDays` after the declined charge (3 by default) |
| `former_patron` still entitled to a tier (left with a paid period running) | Until the last charge date plus the pledge cadence |
| `former_patron` otherwise, free members (no patron status), deleted members | None |
| Last charge `Refunded`, `Refunded by Patreon` or `Fraud` | None |

A patron holds the site tiers mapped to their `currently_entitled_tiers`, so a patron with no tier (a custom amount) holds none. Patrons who hide their email from creators can't be matched to a reader yet.

| Ko-fi payment | Access |
|---|---|
| Membership payment (`is_subscription_payment`) with a `tier_name` | The site tier mapped to that Ko-fi tier name, until a month after the payment plus `graceDays`; each payment extends it |
| Membership payment without a tier | None (Ko-fi sends no tier to map) |
| Shop order | The products mapped to the items' direct link codes, with no end |
| Donation, commission | None (an order, and a supporter wall entry when public) |

Ko-fi sends no cancellations, so a membership lapses when its payments stop.

| Purchase (Stripe one-off) | Access |
|---|---|
| A price mapped to a product | The product, with no end, unless the price's metadata sets `access_days` (then that many days from the payment) |
| Refunded in full, or disputed | None, until an admin clears it |
| Refunded in part | Unchanged (the order is marked) |

| Granted by hand (Supporters page, or `grants/manual`) | Access |
|---|---|
| A tier or a product for a user ID | That account, until the end of the end date (UTC), or with no end |
| A tier or a product for an email address | Any reader who proves the address (account email or linked email), until the end date, or with no end |
| Revoked | None, until an admin clears it |

## Setting up Stripe

Start in test mode; the steps are the same for live mode, with live keys.

1. **Encryption key.** The Stripe keys are saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY` (`npx emdash secrets generate`; on Cloudflare, `wrangler secret put EMDASH_ENCRYPTION_KEY`). Keep a copy: losing it loses every saved secret.
2. **API key.** In Stripe, create a restricted key with:
   - **Write** for Checkout Sessions (starting checkouts, and re-reading finished one-off checkouts), Customer portal and Subscriptions (cancelling on account deletion);
   - **Read** for Customers (subscriptions are read with their customer), PaymentIntents and Charges (a finished one-off checkout is re-read with its payment and charge, to see refunds and disputes; a dispute that names only its charge is looked up), Invoices (a refunded or disputed renewal is traced to its subscription through the invoice payments list, `GET /v1/invoice_payments`), and Prices (a tier's prices are read when it is saved, to refuse unknown and one-time prices and keep their amounts for the revenue figures).

   Paste it into the plugin's settings as *Stripe API key*. If a call lacks a permission, Stripe's error message (in the webhook log and the overview) names the one to add.
3. **Webhook.** In Stripe's Workbench, add a webhook endpoint with a *snapshot* payload:
   - URL: `https://<your site>/_emdash/api/plugins/mm-payments/webhooks/stripe`
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`, `customer.updated`, `charge.refunded`, `charge.dispute.created`

   Paste its signing secret (`whsec_…`) into the plugin's settings. (`checkout.session.async_payment_succeeded` completes one-off payments made with a delayed payment method, such as a bank debit; `charge.refunded` and `charge.dispute.created` take access away.) If you set the endpoint up before, add the three new events to it.
4. **Customer portal.** In Stripe's billing settings, save the customer portal settings once (cancellation, payment methods, and plan switching between your tiers' prices). Readers manage their membership there.
5. **Tiers.** Create a product and a recurring price for each tier in Stripe, then add the tiers on the plugin's **Tiers** page (Payments → Tiers in the admin), or with the `tiers/save` route:

   ```json
   { "slug": "supporter", "name": "Supporter", "rank": 1, "description": "Read new chapters early.", "stripePrices": ["price_1Abc…"] }
   ```

6. **Products and tips (optional).** For things sold once, create a product with a one-time price in Stripe, then add a site product on the **Products** page (or with the `products/save` route). To limit how long a purchase gives access (an archive pass for a year, say), set the price's metadata `access_days` (here `365`). Tips need nothing in Stripe: set `currency`, `tipMin`, `tipMax` and `tipPresets` in the plugin's settings.

   ```json
   { "slug": "artbook", "name": "Artbook", "description": "Every sketch, as a PDF.", "stripePrices": ["price_1Def…"] }
   ```

The **Payments overview** page (and the `overview` route) lists anything missing, the webhook URL and events to give Stripe, the restricted key's permissions, and webhook events that failed to apply.

## Setting up Patreon

The creator does these steps with their own Patreon account. Patreon has no test mode: test with your own pledge, or with the test button on Patreon's webhooks page.

1. **Encryption key.** As for Stripe: the Patreon token and secret are saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY`.
2. **API client.** On Patreon, open [Clients & API Keys](https://www.patreon.com/portal/registration/register-clients) and create a client (API version 2; any redirect URI on your site, it isn't used). Copy its **Creator's Access Token** into the plugin's settings as *Patreon creator access token*. A creator's own token has every scope, including `campaigns.members` (to read members) and `campaigns.members[email]` (to see their email, which is how patrons are matched to readers).
3. **Campaign ID.** On the Payments overview, open the **Patreon** tab and click **Find campaign and tier IDs** (or call the `patreon/campaigns` admin route). It lists your campaigns and their tiers with their IDs. Paste the campaign's ID into *Patreon campaign ID*.
4. **Webhook.** On Patreon's [webhooks page](https://www.patreon.com/portal/registration/register-webhooks), add a webhook:
   - URL: `https://<your site>/_emdash/api/plugins/mm-payments/webhooks/patreon`
   - Triggers: `members:create`, `members:update`, `members:delete`, `members:pledge:create`, `members:pledge:update`, `members:pledge:delete`

   Copy the webhook's secret into *Patreon webhook secret*.
5. **Tiers.** Map each Patreon tier to a site tier (one Patreon tier gives one site tier; a site tier can have Stripe prices and Patreon tiers). Once the access token is saved, the Tiers page offers your campaign's tiers to tick; the route takes their IDs:

   ```json
   { "slug": "supporter", "name": "Supporter", "rank": 1, "stripePrices": ["price_1Abc…"], "patreonTiers": ["1234567"] }
   ```

6. **First import.** Click **Check patrons now** on the overview's Patreon tab (or call the `patreon/sync` admin route) to read your current patrons now, instead of waiting for the night. It works through a few pages a minute until it's done.

**Keeping it running.**
- If the access token stops working (it expired, or you refreshed it on the clients page), the overview says the nightly check stopped, and webhook events fail to apply. Paste the new token: Patreon retries failed webhooks for about a week, and the nightly check catches up.
- After repeated failures Patreon may pause the webhook. Unpause it on the webhooks page; Patreon then resends what it queued.
- Patrons manage their pledges on Patreon. Deleting an account on the site cancels nothing there.

## Setting up Ko-fi

The creator does these steps with their own Ko-fi account. Ko-fi has no test mode, but its webhooks page sends test payments.

1. **Encryption key.** As for Stripe: the Ko-fi verification token is saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY`.
2. **Webhook URL.** Signed in to Ko-fi, open the [webhooks page](https://ko-fi.com/manage/webhooks) (part of Ko-fi's API settings). Paste `https://<your site>/_emdash/api/plugins/mm-payments/webhooks/kofi` as the webhook URL and save it.
3. **Verification token.** On the same page, open **Advanced** and copy the **Verification Token**. Paste it into the plugin's settings as *Ko-fi verification token*. Until it's set, the webhook answers 503.
4. **Test.** Use the page's test buttons (a donation, a membership, a shop order). The **Webhook log** page (and the `events` admin route) lists each delivery with what it changed.
5. **Tiers.** Map your Ko-fi membership tiers to site tiers by name on the Tiers page, one per line (Ko-fi sends the tier's name; it's compared without regard to case or extra spaces):

   ```json
   { "slug": "supporter", "name": "Supporter", "rank": 1, "stripePrices": ["price_1Abc…"], "kofiTiers": ["Coffee Club"] }
   ```

6. **Shop items (optional).** Map shop items to products by their direct link code, the last part of the item's link (`ko-fi.com/s/<code>`):

   ```json
   { "slug": "artbook", "name": "Artbook", "stripePrices": ["price_1Def…"], "kofiShopItems": ["1a2b3c4d5e"] }
   ```

7. **Supporter wall (optional).** Turn on *Supporter wall* to list public donations (names and messages only) through `supporters/wall`.

**How Ko-fi deliveries are handled.** Ko-fi has no API to read a payment back, so the delivery is all the plugin knows. Each delivery is recorded once by its `message_id`, and each payment once by its `kofi_transaction_id`, so a delivery sent again, or the same payment in a new delivery, changes nothing. A membership only moves forward: its grant is written with the payment's `timestamp`, so a payment delivered after a later one is recorded but ignored. Supporters are matched to readers by the email Ko-fi sends; payments without an email are recorded but can't give access. Anything but a 200 makes Ko-fi send the delivery again, "a reasonable number of times with the same message_id" (Ko-fi's help centre), so a payment the plugin fails to apply (answered 500, and listed in the overview) is applied on a retry, and a delivery answered 503 while the site's storage indexes are still being created (P23) is recorded on a retry too. Ko-fi sends no refunds: revoke access yourself on the Supporters page (or with `grants/revoke`).

## Tips, purchases and guest checkout

Signed-in readers tip with `checkout/tip` `{ amount }` (in the currency's smallest unit, within `tipMin` and `tipMax` or one of `tipPresets`) and buy with `checkout/product` `{ product, price? }`. Both use Stripe Checkout in payment mode, reuse the reader's Stripe customer (or create one), and answer `{ ok, url }`. A finished checkout writes an order and, for a purchase, the reader's access to the product.

Readers who aren't signed in pay with `checkout/guest`, a public route:

```js
const result = await fetch("/_emdash/api/plugins/mm-payments/checkout/guest", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ kind: "tier", tier: "supporter", email, turnstileToken }),
	// or { kind: "product", product: "artbook" }, or { kind: "tip", amount: 500 }
}).then((response) => response.json());
if (result.data.ok) location.href = result.data.url;
// result.data.error: "invalid-kind", "invalid-amount", "invalid-email", "unknown-tier", "unknown-product",
// "no-price", "rate-limited", "turnstile-failed", "busy", "guest-checkout-off", "not-configured" or "stripe-error"
```

A guest's payment belongs to nobody until a reader signs in with the address they paid with, or links it (see "Linked emails"); then it counts like any other. Guest checkouts are limited to 5 an hour per client network (an IPv6 /64 counts as one client; the network is stored only as a keyed hash) and to `guestCheckoutsPerHour` for the whole site (30 by default; 0 turns guest checkout off). With a `turnstileSecretKey`, each guest checkout also needs a [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) token from a widget on the support page (`turnstileToken`); failed checks don't use up the site's allowance.

## Refunds and disputes

- A **full refund** (`charge.refunded`) or a **dispute** (`charge.dispute.created`) marks the payment's order `refunded` or `disputed`, and takes away the access the payment gave: the purchase, or, for a subscription renewal, the subscription. A **partial refund** only marks the order (`partially_refunded`, with the amount refunded).
- The revocation **sticks**: later subscription events and the nightly Patreon check never undo it. Refunding a renewal doesn't cancel the subscription, so cancel it in Stripe if you mean to end it. When you've settled it (a dispute won, say), clear it on the reader's page under **Supporters** (**Clear revocation**), or with `grants/clear-revocation` `{ grant }`; the grant's own dates apply again. The same page revokes access by hand (for a Ko-fi refund, say); the routes are `grants/list` `{ userId?, email? }` (a reader's grants, with their keys) and `grants/revoke` `{ grant, reason? }`.
- **How a refunded renewal is found.** From API version `2025-03-31.basil`, which the plugin pins, a Charge no longer names its invoice. The plugin lists the payment intent's invoice payments (`GET /v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_…`, with the invoice expanded) and takes the subscription from the invoice's `parent.subscription_details.subscription`. Webhook payloads from endpoints on older API versions still carry `charge.invoice`, which is read with `GET /v1/invoices/:id`. A refund for a subscription the plugin hasn't seen yet leaves a revoked placeholder, so the subscription stays revoked when it arrives.
- A refund or dispute of a payment the plugin didn't make is recorded as ignored.

## Supporter emails

Site code can list a tier's current supporters to email them (for example about early access) with the hub-only `supporters/list` `{ tier?, cursor? }`: holders of the tier or a higher one (any tier without `tier`), 50 memberships a page, as `{ ok, supporters: [{ userId, email, tiers }], cursor }`. `email` is the address the supporter pays with; `userId` is the site user when the payment is linked to one (directly, or through a confirmed linked email). A reader with several memberships can appear on more than one page, so dedupe by user and address. Revoked memberships are left out.

Readers opt out with `emails/preferences` `{ supporterEmails: false }` (and back in with `true`; without a value it returns the current choice). Opted-out readers are left out by user and by their account email. Turn *Supporter emails* off to refuse the route altogether (`{ ok: false, error: "disabled" }`).

## Linked emails

Readers who pay with another address (their Patreon email, or a Stripe checkout made without signing in) link it to their account:

1. The reader asks to link an address: `emails/link` `{ email }`.
2. The plugin emails a confirmation link to that address, through the site's own email settings (EmDash's email, such as SMTP). The link opens the site page set as `linkConfirmPath` (`/account/emails/confirm` by default) with `?token=…`, and works for 24 hours.
3. On that page, the reader, signed in to the same account, confirms with a button that calls `emails/confirm` `{ token }`. The token only works for the account that asked for it, so a link sent to someone else's inbox can't attach their address to another account. The page uses a button rather than confirming on load, so mail scanners that open links confirm nothing.
4. Confirmed addresses count in every access check, like the account email.

```js
// The confirm page's button handler (call() as in "Site pages" below)
const token = new URLSearchParams(location.search).get("token");
const result = await call("emails/confirm", { token });
// result.ok and result.email, or result.error: "invalid-token" (another account, or a broken
// link), "expired", "linked-elsewhere" or "sign-in"
```

A request for an address that is already linked, to this account or another, gets the same answer as a new one and sends nothing, so the route can't tell anyone which addresses are linked. One account can link up to 10 addresses and make 5 requests an hour; one address gets at most 3 emails an hour. `emails/list` and `emails/unlink` `{ email }` complete the set.

## Admin pages

The plugin adds a **Payments** folder to the admin's sidebar (Administrators only: the pages need `plugins:manage`), and a **Supporters** widget to the dashboard. They're Block Kit pages, so they work the same whether the plugin runs in-process or sandboxed.

- **Payments overview:** setup problems; tiers, customers, active memberships and orders; one tab each for Stripe (mode, webhook URL, the events to tick, the restricted key's permissions), Patreon (webhook URL and triggers, the nightly check's progress, **Find campaign and tier IDs**, **Check patrons now**) and Ko-fi (webhook URL); and deliveries that failed and wait for the provider's retry.
- **Tiers:** the tiers with their Stripe prices (and amounts), Patreon tiers and Ko-fi tier names; add, edit and delete. One field per kind of reference: Stripe price IDs separated by commas, Patreon tiers as tick boxes from your campaign once the access token is saved (IDs otherwise), Ko-fi tier names one per line. A tier's slug is set when it's created (from the name, unless you give one) and can't change, because pages ask for the tier by it. Saving reads new Stripe prices from Stripe: an unknown or one-time price is refused; one Stripe can't answer for (no key yet, a missing permission) is saved with its amount unknown.
- **Products:** the same for products, with Stripe price IDs and Ko-fi shop item codes.
- **Supporters:** memberships and purchases, newest first, filtered by provider (Stripe, Patreon, Ko-fi, manual), status (current, ended, revoked) and tier, 25 or more a page. **Open** shows the reader: their customers, emails and linked emails, every grant (with **Revoke** and **Clear revocation**) and their orders. **Grant access manually** gives a tier or a product to a user ID or an email address, with an optional end date and a note.
- **Orders:** one-off payments, newest first, filtered by kind (tip, purchase, donation, shop order, commission) and status, with totals paid, refunded and net per currency (of the latest 1,000 that match).
- **Linked emails:** confirmed addresses and open requests, searched by address or user ID; remove one or cancel a request.
- **Webhook log:** every delivery (kept 90 days), filtered by provider and state, with attempts, the object and the note or last error.
- **Supporters widget:** active memberships per tier, and recurring revenue: the list prices of renewing Stripe memberships, normalised to a month, from the amounts the Tiers page read (before discounts, taxes and fees; Patreon, Ko-fi and manual memberships are counted but not priced). The figures are counted hourly, a few pages of memberships a minute on big sites, and right away with **Count again**. A reader with two memberships of a tier counts twice.

**Granting access by hand.** A user ID gives that account access; an email address gives it to whoever proves the address (their account email or a linked one), like a patron's. Access lasts to the end of the end date (UTC), or has no end. Granting the same tier or product to the same reader again replaces the earlier grant (its end date, note and any revocation). Manual grants count everywhere a payment does: `access/check`, `getAccess`, `access/me`, `supporters/list`, the widget, `account/export` (with the note) and `account/purge`. Deleting a tier or product makes its manual grants give nothing until one with the same slug is added again. The `grants/manual` route does the same for scripts.

## Site pages

The `/astro` helpers call the plugin in-process.

```astro
---
// A gated page
import { getAccess, noStore } from "@matterandmotion/emdash-payments/astro";

noStore(Astro); // Cache-Control: private, no-store
const access = await getAccess(Astro, { tier: "supporter" });
---
{access.allowed ? <article>…</article> : <a href="/support">Become a supporter</a>}
```

With `emdash-releases`, pass `tierCheck(Astro)` as the access check:

```astro
---
import { getEarlyEntry } from "@matterandmotion/emdash-releases/astro";
import { noStore, tierCheck } from "@matterandmotion/emdash-payments/astro";

noStore(Astro);
const result = await getEarlyEntry(Astro, { collection: "chapters", slug: Astro.params.slug, canRead: tierCheck(Astro) });
---
```

`getAccess` finds memberships by the reader's user ID, by their account email and by their confirmed linked emails. If your site's accounts don't prove their email addresses, pass `email: null`.

**Support and account pages.** `getTiers(Astro)` lists the tiers, with their Stripe price IDs (for a monthly or yearly choice) and Patreon tier IDs. Signed-in readers start a checkout or open the billing portal from the browser:

```js
async function call(route, body = {}) {
	const response = await fetch(`/_emdash/api/plugins/mm-payments/${route}`, {
		method: "POST",
		headers: { "content-type": "application/json", "X-EmDash-Request": "1" },
		body: JSON.stringify(body),
	});
	return (await response.json()).data;
}

const checkout = await call("checkout/create", { tier: "supporter" });
if (checkout.ok) location.href = checkout.url;
// checkout.error: "sign-in", "already-subscribed" (use the portal), "unknown-tier", "no-price", "not-configured", "rate-limited" or "stripe-error"

const portal = await call("portal");
if (portal.ok) location.href = portal.url;
```

`access/me` returns the reader's tiers, products and memberships (provider, active, status, when access ends, whether it renews), for an account page. Patreon and Ko-fi memberships are managed there.

**Products, tips and the supporter wall.**

```astro
---
import { getAccess, getCheckoutOptions, getSupporterWall, noStore } from "@matterandmotion/emdash-payments/astro";

noStore(Astro);
const owned = await getAccess(Astro, { product: "artbook" }); // reason "no-product" or "unknown-product" when not
const options = await getCheckoutOptions(Astro); // currency, tip bounds and presets, products, guest checkout
const wall = await getSupporterWall(Astro, { limit: 12 }); // [{ name, message }], empty unless turned on
---
```

The wall's names and messages come from supporters: render them as text (Astro's `{…}` escapes them), never as HTML.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `stripeSecretKey` | — | Restricted (`rk_…`) or secret (`sk_…`) key. Secret. |
| `stripeWebhookSecret` | — | The webhook endpoint's `whsec_…` signing secret. Secret. |
| `successPath` | `/account?support=thanks` | Where readers land after paying. |
| `cancelPath` | `/support` | Where readers land when they leave checkout. |
| `portalReturnPath` | `/account` | Where the billing portal sends readers back to. |
| `graceDays` | `3` | Days of access after a failed renewal, while Stripe or Patreon retries. `0` ends access at once. |
| `patreonAccessToken` | — | The creator's access token from Patreon's clients page. Secret. |
| `patreonWebhookSecret` | — | The Patreon webhook's secret. Secret. |
| `patreonCampaignId` | — | The campaign's numeric ID (`patreon/campaigns` lists it). |
| `linkConfirmPath` | `/account/emails/confirm` | The site page confirmation links open, with `?token=…`. |
| `currency` | `usd` | The currency tips are paid in. |
| `tipMin`, `tipMax` | `100`, `50000` | Tip bounds, in the currency's smallest unit. |
| `tipPresets` | `300, 500, 1000` | Up to six suggested tips (accepted even outside the bounds). |
| `guestCheckoutsPerHour` | `30` | Guest checkouts the whole site may start an hour; `0` turns guest checkout off. |
| `turnstileSecretKey` | — | Optional Cloudflare Turnstile secret; guest checkouts then need a token. Secret. |
| `kofiVerificationToken` | — | The Ko-fi webhook's verification token. Secret. |
| `supporterWall` | off | List public Ko-fi donations on `supporters/wall`. |
| `supporterEmails` | on | Allow `supporters/list`. |

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST webhooks/stripe` | Public, signed | Stripe events. |
| `POST webhooks/patreon` | Public, signed | Patreon `members:*` events (`X-Patreon-Signature`, HMAC-MD5). |
| `POST webhooks/kofi` | Public, token | Ko-fi payments (form-encoded `data`, checked by its verification token). |
| `POST checkout/create` | Signed-in readers | `{ tier, price? }`: a Stripe Checkout URL. |
| `POST checkout/tip` | Signed-in readers | `{ amount }`: a tip checkout URL. |
| `POST checkout/product` | Signed-in readers | `{ product, price? }`: a purchase checkout URL. |
| `POST checkout/guest` | Public, rate limited | `{ kind, tier? \| product? \| amount?, price?, email?, turnstileToken? }`: a checkout URL for readers who aren't signed in. |
| `GET supporters/wall` | Public | `?limit=`: public Ko-fi donations (names and messages), when turned on. |
| `POST portal` | Signed-in readers | A Stripe billing portal URL. |
| `POST access/me` | Signed-in readers | The reader's tiers and memberships. |
| `POST emails/link` | Signed-in readers | `{ email }`: emails a confirmation link. |
| `POST emails/confirm` | Signed-in readers | `{ token }`: confirms the address for the signed-in reader. |
| `POST emails/unlink` | Signed-in readers | `{ email }`: removes a linked address or an open request. |
| `POST emails/list` | Signed-in readers | The reader's linked addresses and open requests. |
| `POST emails/preferences` | Signed-in readers | `{ supporterEmails? }`: sets or reads the reader's choice of supporter emails. |
| `POST access/check` | Hub-only | `{ userId, email?, tier?, product? }`: `{ allowed, reason, tiers }`. `email` must be one the reader has proven. |
| `POST supporters/list` | Hub-only | `{ tier?, cursor? }`: current holders' user IDs and addresses, without readers who opted out. |
| `POST checkout/options` | Hub-only | The currency, tip bounds and presets, products and guest checkout. |
| `POST account/export` | Hub-only | `{ userId, email? }`: the reader's customers, memberships, orders, linked emails and preferences. |
| `POST account/purge` | Hub-only | `{ userId, email? }`: cancels the reader's live Stripe subscriptions, then deletes their customers, memberships, linked emails and preferences, and replaces their orders with anonymised totals (amount, currency, kind, status and day). Deletes nothing if a cancellation fails. Cancels nothing on Patreon or Ko-fi. |
| `POST tiers/list` | Hub-only, admins | The tiers, highest first. |
| `POST tiers/save` | Admins | `{ slug, name, rank, description?, stripePrices?, patreonTiers?, kofiTiers? }`. A price or Patreon or Ko-fi tier gives one tier only. New Stripe prices are read from Stripe (up to 12 a save): unknown (`unknown-price`) and one-time (`not-recurring`) prices are refused; prices Stripe can't answer for are saved without an amount (`warning: "prices-unread"`). |
| `POST tiers/delete` | Admins | `{ slug }`. |
| `POST products/list` | Hub-only, admins | The products. |
| `POST products/save` | Admins | `{ slug, name, description?, stripePrices?, kofiShopItems? }`. A price or shop item gives one product only, and never a tier. |
| `POST products/delete` | Admins | `{ slug }`. |
| `POST grants/list` | Admins | `{ userId?, email? }`: a reader's grants, with their keys and revocations. |
| `POST grants/revoke` | Admins | `{ grant, reason? }`: takes access away until cleared. |
| `POST grants/clear-revocation` | Admins | `{ grant }`: clears a revocation (after a refund, a dispute or `grants/revoke`). |
| `POST grants/manual` | Admins | `{ userId? \| email?, tier? \| product?, endsOn?, note? }`: grants access by hand (`endsOn` is a `YYYY-MM-DD` day; access lasts to its end, UTC). Errors: `no-reader`, `invalid-user`, `invalid-email`, `no-item`, `unknown-tier`, `unknown-product`, `invalid-end-date`. |
| `POST patreon/campaigns` | Admins | The creator's Patreon campaigns and tiers, with their IDs. |
| `POST patreon/sync` | Admins | Starts the Patreon check now (the first import). |
| `POST events` | Admins | The webhook log, newest first: `{ provider?, state?, cursor? }`. |
| `POST overview` | Admins | Setup problems, the webhook URLs (Stripe, Patreon, Ko-fi), the Patreon check's progress, counts, recent events and failed ones. |
| `POST admin` | Admins | The admin pages and the dashboard widget (EmDash's admin sends their Block Kit interactions here). |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process.

## Data and limits

- **Storage:** one `events` document per delivery (kept 90 days; Patreon sends no event ID, so a delivery is keyed by a hash of its trigger and body; Ko-fi's by its `message_id`), one `customers` document per Stripe customer, Patreon user or Ko-fi supporter (email, and the site user when known; a Ko-fi supporter is keyed by a hash of their email), one `grants` document per subscription, membership, purchase or manual grant, one `orders` document per one-off payment (no card or address data; names and messages only for public Ko-fi donations), the `tiers` and `products`, one `linked_emails` document per linked or requested address (keyed by the SHA-256 of the address; open requests are deleted once they expire), and one `preferences` document per reader who set a preference.
- **Stripe API:** requests pin API version `2025-03-31.basil`; webhook payloads may use any version.
- **Patreon API:** v2 (`www.patreon.com/api/oauth2/v2`): one member read per webhook, and pages of 100 members for the nightly check, which keeps its cursor in KV and reads up to five pages a run, a run a minute, until the campaign is done. It stays within a sandboxed plugin's 30 calls a run.
- **Rate limits:** a reader can start 20 checkouts (of any kind) or portal sessions an hour, and make 5 link requests an hour; guests 5 checkouts an hour per network, and `guestCheckoutsPerHour` site-wide.
- **Sandbox budget:** every route and webhook, and every admin page and action, stays within a sandboxed plugin's 30 bridge calls, counted in the tests, including retries after a concurrent write (the busiest are saving a tier with 12 new Stripe prices, 17, and `account/purge`, 16 with one live subscription).
- **Cron:** an hourly sweep marks lapsed memberships ended and deletes old events and expired link requests; the widget's figures are counted hourly (at :40, 1,000 memberships a run, continued a minute later until done) and kept in KV; the Patreon check runs nightly at 03:15 UTC.
- Capabilities: `network:request` (`api.stripe.com`, `www.patreon.com`, and `challenges.cloudflare.com` for Turnstile) and `email:send` (confirmation links, through the site's email settings). Ko-fi needs no API calls.

## License

MIT
