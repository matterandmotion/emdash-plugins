# @matterandmotion/emdash-payments

Supporter tiers and access for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers subscribe through Stripe, pledge on Patreon or join on Ko-fi, tip, or buy things once; the plugin keeps a ledger of who supports at which tier and who bought what, and the site asks it one question before showing anything gated: does this reader hold this tier, or own this product?

> **Status: pre-release (0.x).** Stripe subscriptions, tips and purchases (also for guests), refunds and disputes, Patreon memberships, Ko-fi, linked emails, the supporters list, access granted by hand, the admin pages and dashboard widget, supporter-only comments, private supporter feeds and the site components (support button, buy button, tip jar, links to your Patreon and Ko-fi pages, locked panel, account sections) work. Settings and routes may change between minor versions.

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
- **Two rules the plugin enforces itself:** comments on the collections you list are for supporters only (a `comment:beforeCreate` hook), and a supporter's private feed token works only while they hold a tier (`feeds/verify`, checked live).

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

1. **Encryption key.** As for Stripe: the Patreon tokens and secrets are saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY`.
2. **API client.** On Patreon, open [Clients & API Keys](https://www.patreon.com/portal/registration/register-clients) and create a client (API version 2; any redirect URI on your site, it isn't used). Make this client **only for this site**: don't use it to log in to anything, and don't paste its tokens into another tool or plugin. Copy four values from it into the plugin's settings:
   - **Client ID** into *Patreon client ID*;
   - **Client Secret** into *Patreon client secret*;
   - **Creator's Access Token** into *Patreon creator access token*;
   - **Creator's Refresh Token** into *Patreon creator refresh token*.

   A creator's own token has every scope, including `campaigns.members` (to read members), `campaigns.members[email]` (to see their email, which is how patrons are matched to readers) and `w:campaigns.webhook` (to unpause the webhook after reconnecting).

   Patreon's creator tokens expire (about a month). With all four values the plugin renews the access token by itself: in the nightly check once fewer than 7 days remain, and after Patreon refuses it. Each renewal returns a new pair, and the old refresh token stops working, so **never press "Refresh token" on Patreon's client page** while the plugin uses the client: that spends the pair the plugin keeps, and it then needs reconnecting (below). Saving the four values starts a renewal at once (the next time the plugin talks to Patreon, or when the overview opens), which checks them. If you later change the client ID or secret, paste the client's current tokens with them: the plugin keeps its renewed pair encrypted under the client secret, so a new secret starts again from the pasted tokens.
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
- The overview's Patreon tab shows the token's renewal: its state, when it expires, the last renewal and the last error. **Renew now** renews it at once, whatever its expiry.
- **When the connection breaks** (Patreon refuses to renew the token, or refuses it when the nightly check reads your members, and renewing doesn't help):
  - **Alert.** The plugin emails the address in *Alert email*, at most once a day until it's fixed, saying what broke and how to fix it (with a link to the overview when the site's URL is set). It needs the site's email set up; without either, the overview and the Supporters widget still say so.
  - **Hold.** Patreon supporters keep the access they had when it broke, for up to 14 days, so nobody loses access while the plugin can't see renewals. The hold ends 14 days after the break, or once the first full nightly check after the fix has corrected everyone, whichever comes first. Stripe, Ko-fi and manual access aren't affected. The overview says while a hold is on and until when.
  - **Reconnect.** On Patreon's client page, copy the client's current **Creator's Access Token** and **Creator's Refresh Token** into the settings. If they're the ones already pasted, press "Refresh token" there first to get a new pair (this is the one time to press it), then paste both. The plugin uses the new pair at once, then checks every member again.
- Webhook events that couldn't be applied meanwhile wait: Patreon retries them for about a week. After repeated failures Patreon may pause the webhook. After reconnecting, the plugin unpauses it if Patreon lets it (webhooks made through the API by this client); otherwise the overview says so: unpause it on the webhooks page, and Patreon resends what it queued.
- Patrons manage their pledges on Patreon. Deleting an account on the site cancels nothing there.

**Upgrading from a version without renewal.** A site with only the creator access token keeps working as before, using the token as pasted, until it expires. The overview lists what's missing; add the client ID, the client secret and the refresh token of the same client to turn renewal on.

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

Signed-in readers tip with `checkout/tip` `{ amount, message? }` (in the currency's smallest unit, within `tipMin` and `tipMax` or one of `tipPresets`; the message is up to 500 characters, kept with the order and never public) and buy with `checkout/product` `{ product, price? }`. Both use Stripe Checkout in payment mode, reuse the reader's Stripe customer (or create one), and answer `{ ok, url }`. A finished checkout writes an order and, for a purchase, the reader's access to the product.

Readers who aren't signed in pay with `checkout/guest`, a public route:

```js
const result = await fetch("/_emdash/api/plugins/mm-payments/checkout/guest", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ kind: "tier", tier: "supporter", email, turnstileToken }),
	// or { kind: "product", product: "artbook" }, or { kind: "tip", amount: 500, message? }
}).then((response) => response.json());
if (result.data.ok) location.href = result.data.url;
// result.data.error: "invalid-kind", "invalid-amount", "invalid-message", "invalid-email", "unknown-tier", "unknown-product",
// "no-price", "rate-limited", "turnstile-failed", "busy", "guest-checkout-off", "not-configured" or "stripe-error"
```

A guest's payment belongs to nobody until a reader signs in with the address they paid with, or links it (see "Linked emails"); then it counts like any other. Guest checkouts are limited to 5 an hour per client network (an IPv6 /64 counts as one client; the network is stored only as a keyed hash) and to `guestCheckoutsPerHour` for the whole site (30 by default; 0 turns guest checkout off). With a `turnstileSecretKey`, each guest checkout also needs a [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) token from a widget on the support page (`turnstileToken`); failed checks don't use up the site's allowance. The checks run so that a request refused writes nothing: first whether the site's allowance for the hour is used up (`busy`), then Turnstile, then the client network's limit (one small document per network and hour), and only then the request counts against the site's allowance. So a flood from many networks stops writing once the site is busy, and requests a network makes past its own limit don't use up the site's.

## Refunds and disputes

- A **full refund** (`charge.refunded`) or a **dispute** (`charge.dispute.created`) marks the payment's order `refunded` or `disputed`, and takes away the access the payment gave: the purchase, or, for a subscription renewal, the subscription. A **partial refund** only marks the order (`partially_refunded`, with the amount refunded).
- The revocation **sticks**: later subscription events and the nightly Patreon check never undo it. Refunding a renewal doesn't cancel the subscription, so cancel it in Stripe if you mean to end it. When you've settled it (a dispute won, say), clear it on the reader's page under **Supporters** (**Clear revocation**), or with `grants/clear-revocation` `{ grant }`; the grant's own dates apply again. The same page revokes access by hand (for a Ko-fi refund, say); the routes are `grants/list` `{ userId?, email? }` (a reader's grants, with their keys) and `grants/revoke` `{ grant, reason? }`.
- **How a refunded renewal is found.** From API version `2025-03-31.basil`, which the plugin pins, a Charge no longer names its invoice. The plugin lists the payment intent's invoice payments (`GET /v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_…`, with the invoice expanded) and takes the subscription from the invoice's `parent.subscription_details.subscription`. Webhook payloads from endpoints on older API versions still carry `charge.invoice`, which is read with `GET /v1/invoices/:id`. A refund for a subscription the plugin hasn't seen yet leaves a revoked placeholder, so the subscription stays revoked when it arrives.
- **A refund that overtakes its checkout.** A refund or dispute can reach the site before the checkout's own event, or while it's being applied. The plugin's one-off checkouts mark their payments (`payment_intent_data.metadata.kind`, which Stripe copies to the Charge), so a refund or dispute of a marked payment whose order isn't recorded yet answers 500: Stripe sends it again (for up to three days), and once the order exists the order and the access are both corrected. A disputed charge is read to see its mark.
- A refund or dispute of a payment the plugin didn't make (no mark, no subscription invoice) is recorded as ignored, and so is one for a customer whose account was deleted.

## Supporter emails

Site code can list a tier's current supporters to email them (for example about early access) with the hub-only `supporters/list` `{ tier?, cursor? }`: holders of the tier or a higher one (any tier without `tier`), 50 memberships a page, as `{ ok, supporters: [{ userId, email, tiers }], cursor }`. `email` is the address the supporter pays with; `userId` is the site user when the payment is linked to one (directly, or through a confirmed linked email). For access granted by hand to a user ID, which has no address of its own, `email` is the account's current email, read live (`users:read`), at most 12 accounts a call: a page that needs more stops early, and its `cursor` continues on the same page. A reader with several memberships can appear on more than one page, so dedupe by user and address. Revoked memberships are left out.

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

The [`EmailConfirm`](#components) component is that page's content, and `LinkedEmails` the account page's list and form.

A request for an address that is already linked, to this account or another, gets the same answer as a new one and sends nothing, so the route can't tell anyone which addresses are linked; an account that already has 10 addresses gets `too-many` for every address, linked or not. One account can link up to 10 addresses and make 5 requests an hour; one address gets at most 3 emails an hour. `emails/list` and `emails/unlink` `{ email }` complete the set.

**Checkouts and the billing portal use only the reader's own Stripe customer:** the one linked to their account, or one with their account email that isn't linked to anyone. A customer found only through a linked address (a membership paid as a guest with that address) still gives access while the address is linked, but the reader's own checkouts get a new customer instead of reusing it: reusing it would link it, and what it pays for, to the account for good, so unlinking the address (or a later account that signs up with it) wouldn't take the membership back. The billing portal doesn't open for that customer either; `getMyAccess` says `managedElsewhere: true`, and the `Memberships` component explains that such a membership is managed from the links in Stripe's emails to that address.

## Admin pages

The plugin adds a **Payments** folder to the admin's sidebar (Administrators only: the pages need `plugins:manage`), and a **Supporters** widget to the dashboard. They're Block Kit pages, so they work the same whether the plugin runs in-process or sandboxed. EmDash 1.7 shows plugin pages and dashboard widgets to every role that can open the admin, and plugins can't hide them, so Editors and other staff below Administrator also see the folder and the card. Opening them shows "Plugin error (403)" and nothing else: only Administrators can read them.

- **Payments overview:** setup problems (each provider's only once one of its settings is filled in, so a Patreon-only or Ko-fi-only site is never asked for Stripe keys; a site with none set up is asked to set one up); tiers, customers, active memberships and orders; one tab each for Stripe (mode, webhook URL, the events to tick, the restricted key's permissions), Patreon (webhook URL and triggers, the nightly check's progress, **Find campaign and tier IDs**, **Check patrons now**) and Ko-fi (webhook URL); and deliveries that failed and wait for the provider's retry.
- **Tiers:** the tiers with their Stripe prices (and amounts), Patreon tiers and Ko-fi tier names; add, edit and delete. One field per kind of reference: Stripe price IDs separated by commas, Patreon tiers as tick boxes from your campaign once the access token is saved (IDs otherwise), Ko-fi tier names one per line. A tier's slug is set when it's created (from the name, unless you give one) and can't change, because pages ask for the tier by it. Saving reads new Stripe prices from Stripe: an unknown or one-time price is refused; one Stripe can't answer for (no key yet, a missing permission) is saved with its amount unknown.
- **Products:** the same for products, with Stripe price IDs and Ko-fi shop item codes.
- **Supporters:** memberships and purchases, newest first, filtered by provider (Stripe, Patreon, Ko-fi, manual), status (current, ended, revoked) and tier, 25 or more a page. **Open** shows the reader: their customers, emails and linked emails, every grant (with **Revoke** and **Clear revocation**) and their orders. **Grant access manually** gives a tier or a product to a user ID or an email address, with an optional end date and a note.
- **Orders:** one-off payments, newest first, filtered by kind (tip, purchase, donation, shop order, commission) and status, with what was bought or the tip's message, and totals paid, refunded and net per currency (of the latest 1,000 that match).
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

**Support and account pages.** `getTiers(Astro)` lists the tiers, with their Stripe price IDs and `prices` (amount, currency and billing period, for the price, or a monthly or yearly choice) and Patreon tier IDs. For account pages, `getMyAccess(Astro)` returns the signed-in reader's `access/me` (tiers, products, memberships, `canManage`, `managedElsewhere`) and `getLinkedEmails(Astro)` their linked addresses and supporter-emails choice; both run the reader's own route in-process as the signed-in user, so use them only on pages you don't cache. The [components](#components) wrap all of this; to build your own, signed-in readers start a checkout or open the billing portal from the browser:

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

`access/me` returns the reader's tiers, products and memberships (provider, active, status, when access ends or ended, whether it renews; one taken away by an admin, a refund or a dispute ended then), for an account page. Patreon and Ko-fi memberships are managed there.

**Products, tips and the supporter wall.**

```astro
---
import { getAccess, getCheckoutOptions, getSupporterWall, noStore } from "@matterandmotion/emdash-payments/astro";

noStore(Astro);
const owned = await getAccess(Astro, { product: "artbook" }); // reason "no-product" or "unknown-product" when not
const options = await getCheckoutOptions(Astro); // currency, tip bounds and presets, products, guest checkout, links
const wall = await getSupporterWall(Astro, { limit: 12 }); // [{ name, message }], empty unless turned on
---
```

The wall's names and messages come from supporters: render them as text (Astro's `{…}` escapes them), never as HTML.

`options.links` is `{ patreon, kofi }`: the addresses of your public Patreon and Ko-fi pages from the `patreonPageUrl` and `kofiPageUrl` settings (`https://` only; null when unset), for "Join on Patreon" links. `SupportLinks` renders them.

**Building your own components.** `@matterandmotion/emdash-payments/astro/ui` is the logic the components use, with no DOM, for your own scripts and markup: `routeBase(pluginId)`, `signInUrl`, `callRoute` (a plugin route with the reader's session), `startCheckout` and `openPortal` (the components' checkout steps: the reader's route, then the portal, guest checkout or the sign-in page), `guestOffer` (whether guest checkout can work on this page), `errorText` and `CHECKOUT_ERRORS` (the components' default messages for the checkout error codes), `formatAmount`, `parseAmount`, `priceChoices`, `singlePrice`, `membershipState`, `formatDate`, `formatLastDay` (the last day of access that ends at a given time), `pageLinks` and `httpsUrl`. It's TypeScript source, like `/astro`, and safe in the browser.

## Supporter-only comments

List collections in the *Supporter-only comments* setting (`supporterCommentCollections`, slugs separated by commas, such as `chapters, posts`), and only these commenters get through there:
- **supporters:** readers who hold a tier, or the tier in *Tier needed to comment* (`supporterCommentTier`) or a higher one. They're found like `getAccess` finds them: by user ID, account email and confirmed linked emails;
- **staff:** Contributors and above, always.

Anonymous comments and readers without the tier are refused. Comments on other collections are untouched. The rule is a `comment:beforeCreate` hook, which EmDash runs for every comment, staff included (its event names the collection and the commenter's user ID; the hook reads the user's role and account email with `users:read`).

**What the commenter sees.** EmDash answers a refused comment with `403` and `{ "error": { "code": "COMMENT_REJECTED", "message": "Comment was rejected" } }`; EmDash's `<CommentForm>` shows that message under the form (or its `labels.error`, which replaces every error message). Tell readers before they type, for example with a line above the form on those collections ("Comments here are for supporters"), or show the form only to supporters on a page you don't cache (`getAccess(Astro)`).

**The rule on a page.** `getCommentRule(Astro, collection)` tells a page what the hook enforces there, in one in-process call (`comments/rule`) with nothing about the reader, so cached pages can use it:

```astro
---
import { getCommentRule } from "@matterandmotion/emdash-payments/astro";

const rule = await getCommentRule(Astro, "chapters");
// { supportersOnly: boolean, tier: PublicTier | null, minRank: number }
---
{rule.supportersOnly && <p>Comments here are for supporters{rule.tier && ` (${rule.tier.name} or higher)`}.</p>}
```

`minRank` is the rank a commenter's best tier needs, counting a reader without a tier as 0: `0` when the collection isn't listed (anyone), `1` for any tier, the tier's rank when *Tier needed to comment* names one, and `Infinity` when it names a tier that doesn't exist (the hook then lets nobody but staff through, and `tier` is null). A page's script can compare it with the reader's best rank from `access/me`; staff (Contributors and above) always pass. It reads the same cached rule as the hook, so it follows a changed setting within 30 seconds, plus however long the page is cached. When the plugin can't be reached it answers `supportersOnly: false`; the hook still decides each comment.

**Readers need a name to comment.** For a signed-in user, EmDash's `<CommentForm>` (1.7.0) sends the account's name as the author name and shows no name field, and the comment API requires one: accounts without a name (such as `emdash-readers` sign-ups) get `400 VALIDATION_ERROR` ("Invalid request data") before this rule runs.

**Cost.** EmDash calls the hook for every comment on the site. The plugin keeps the rule in memory for 30 seconds (per server process, or per sandbox isolate on Cloudflare), and every route that reads the settings refreshes it, so a comment on a collection the rule doesn't list costs no bridge calls once the rule is cached, and one when it isn't. A comment on a listed collection costs up to 7. **A changed setting applies within 30 seconds.** If the hook fails on a listed collection (storage down), the submission fails rather than letting the comment through.

**The new capability.** The hook needs `users:read` ("Read user accounts" in the admin). Sites that install the plugin in `astro.config` (`plugins: [payments]` or `sandboxed: [payments]`) get it with the package: nothing to approve. A registry install's update stops with "Payments is requesting additional permissions: Read user accounts" (EmDash's `CAPABILITY_ESCALATION`) until an administrator confirms it.

## Private supporter feeds

Feed readers can't sign in, so a supporter's private feed carries a token in its URL (`/feed/supporters.xml?token=…`). The site builds the feed; the plugin gives out tokens and checks them.

- **`feeds/token`** (signed-in readers) answers `{ ok: true, token, createdAt }`: the reader's token, created on first use; `{ rotate: true }` replaces it, and the old URL stops working at once. **`feeds/revoke`** deletes it (`{ ok: true, revoked: 0 | 1 }`). Signed out: `{ ok: false, error: "sign-in" }` (or 401 over HTTP).
- **`feeds/verify`** (hub-only) `{ token, tier?, product? }` answers `{ ok: true, userId, tiers, products, readableTiers }` while the token's owner holds `tier` (or a higher one), owns `product`, or, with neither, holds any tier; otherwise `{ ok: false }`. Access is checked **live** on every request, so a lapsed, refunded or revoked membership stops the feed without rotating the token, and a renewal brings it back. The answer is the same `{ ok: false }` for a malformed, unknown, rotated or revoked token as for a reader without access: it never tells whether a token exists. `readableTiers` lists every tier ranked at or below the reader's highest, for filtering entries by tier.
- **Tokens** are 256 random bits as 52 lowercase base32 characters. One per reader, in `feed_tokens`, keyed by user ID. **The token is kept as is**, so the account page can show the feed URL again: it only guards entries kept in the same database, so storing a hash would protect nothing someone reading the database couldn't read directly, while a show-once token would have to be replaced (breaking every feed reader using it) each time the reader needs the URL. Lookups go by the token's SHA-256 (`tokenHash`, indexed), so the database never compares the secret itself, and the stored token is then compared in constant time.
- **Account data:** `account/purge` deletes the reader's token (`deleted.feed_tokens`); `account/export` says whether one exists (`privateFeed: { exists, createdAt }`), never the token.
- **Disabling a reader doesn't stop their feed.** EmDash's `ctx.users.get` returns disabled users like any other, with no flag to tell them apart, so a disabled reader's feed (and supporter emails, and supporter-only comments if they could still sign in) keep following their membership. When you disable a reader, also revoke their grants on the Supporters page (or with `grants/revoke`), and delete their feed token: deleting the account does both.

The site's feed endpoint (feed readers are anonymous, so it uses `withEmDashRuntime` under the hood, like `getAccess` on anonymous pages):

```ts
// src/pages/feed/supporters.xml.ts
import { feedResponse } from "@matterandmotion/emdash-feeds";
import { feedTokenFrom, privateFeedHeaders, verifyFeedToken } from "@matterandmotion/emdash-payments/astro";
import { listEarlyAccess } from "@matterandmotion/emdash-releases/astro";
import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = async (context) => {
	const headers = privateFeedHeaders(); // private, no-store; noindex; no referrer
	const token = feedTokenFrom(context.url);
	const access = await verifyFeedToken(context, token); // or { tier: "patron" }
	if (!access || !token) return new Response("Not found", { status: 404, headers });
	const entries = (await listEarlyAccess(context, { collection: "chapters" })).filter((entry) =>
		access.canRead(entry.tier),
	);
	return feedResponse(
		{
			title: "Early access",
			siteUrl: (context.site ?? new URL(context.url.origin)).href,
			feedUrl: `${context.url.pathname}?token=${token}`,
			items: entries.map((entry) => ({
				url: `/early/${entry.slug}`,
				title: entry.title ?? entry.slug,
				published: entry.earlyAccessAt ?? entry.releaseAt ?? new Date(),
			})),
		},
		"rss",
		{ cacheControl: headers["Cache-Control"], headers },
	);
};
```

- `verifyFeedToken(context, token, { tier?, product? })` → `{ userId, tiers, products, readableTiers, canRead(tier) }` or `null` (answer `null` with a 404 that says nothing more). `canRead(null)` is true when the reader holds any tier.
- `feedTokenFrom(url)` reads `?token=` (null unless it has the token's shape).
- `privateFeedHeaders()` → `Cache-Control: private, no-store`, `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`. Send them on every answer, 404s included, and **give the endpoint no route cache rule**.
- Payments can't import `emdash-releases` (or the reverse): the site composes the two, as above. The token sits in the URL, so it can show up in server logs and in the feed reader's own sync service; readers rotate it from the account page (`PrivateFeed`) if it leaks.

## Components

Framework-free `.astro` components with small scripts, for the site's support and account pages. Import them from `@matterandmotion/emdash-payments/components/<Name>.astro`. They call the plugin's routes from the browser with the reader's session (`X-EmDash-Request: 1`), and announce results in an `aria-live` status line. All text comes from `labels` (and error messages from `errors`, by error code), so a site can translate or reword everything.

| Component | Use it on | What it shows |
|---|---|---|
| `SupportButton` | any page, cached or not | One tier's button: Stripe Checkout (`checkout/create`), with a monthly/yearly choice when the tier has both prices; the billing portal for readers who already subscribe through Stripe; guest checkout or the sign-in page for signed-out visitors. |
| `BuyButton` | any page, cached or not | One product's button: Stripe Checkout (`checkout/product`); guest checkout or the sign-in page for signed-out visitors. |
| `TipJar` | any page, cached or not | The suggested tips, another amount and an optional message (`checkout/tip`, or `checkout/guest` for guests). |
| `SupportLinks` | any page, cached or not | Links to your Patreon and Ko-fi pages (`getCheckoutOptions(Astro)?.links`); nothing when neither is set. No script. |
| `Locked` | any page (only its sign-in link follows `signedIn`) | The "for supporters" panel: the tier, a support link and a sign-in link. It takes nothing of the locked entry. |
| `Memberships` | **uncached pages only** (`noStore(Astro)`) | The reader's memberships (`access/me`): tier, where it's paid, renews or ends; **Manage billing** (Stripe's portal); links to manage Patreon and Ko-fi memberships; purchases. |
| `LinkedEmails` | **uncached pages only** | The reader's linked addresses and open requests, the add form (`emails/link`), remove buttons (`emails/unlink`) and the supporter-emails choice (`emails/preferences`). |
| `PrivateFeed` | the account page (its markup holds no token) | A button that reveals the reader's feed URL (`feeds/token`), with copy, **Get a new address** (rotate) and **Turn off** (revoke). |
| `EmailConfirm` | the `linkConfirmPath` page (`/account/emails/confirm`), uncached | The button that confirms a linked email (`emails/confirm`); signed-out readers get a sign-in link that returns to the page (with the token). Signed in, the token stays in the address bar, never in the markup. |

`SupportButton`, `BuyButton`, `TipJar`, `SupportLinks` and `Locked` hold nothing about the reader, so they're safe on cached pages: the click asks the server who is signed in (a `401` from the reader's route means signed out), and `signedIn` only skips that request and the sign-in hint. The account components render the signed-in reader's data on the server: put them only on pages that send `Cache-Control: private, no-store` and have no route cache rule. Signed out, they render a short "sign in" line and nothing else.

```astro
---
// src/pages/support.astro
import { getAccess, getCheckoutOptions, getTiers, noStore } from "@matterandmotion/emdash-payments/astro";
import BuyButton from "@matterandmotion/emdash-payments/components/BuyButton.astro";
import SupportButton from "@matterandmotion/emdash-payments/components/SupportButton.astro";
import SupportLinks from "@matterandmotion/emdash-payments/components/SupportLinks.astro";
import TipJar from "@matterandmotion/emdash-payments/components/TipJar.astro";

noStore(Astro);
const [tiers, access, options] = await Promise.all([getTiers(Astro), getAccess(Astro), getCheckoutOptions(Astro)]);
---
{tiers.map((tier) => <SupportButton tier={tier} signedIn={access.signedIn} guest={options?.guest} />)}
{options?.products.map((product) => <BuyButton product={product} signedIn={access.signedIn} guest={options.guest} />)}
<TipJar options={options} signedIn={access.signedIn} />
<SupportLinks links={options?.links} />
```

```astro
---
// src/pages/account/membership.astro (or sections of your /account page)
import { noStore } from "@matterandmotion/emdash-payments/astro";
import LinkedEmails from "@matterandmotion/emdash-payments/components/LinkedEmails.astro";
import Memberships from "@matterandmotion/emdash-payments/components/Memberships.astro";
import PrivateFeed from "@matterandmotion/emdash-payments/components/PrivateFeed.astro";

noStore(Astro);
---
<Memberships />
<LinkedEmails />
<PrivateFeed feedPath="/feed/supporters.xml" />
```

```astro
---
// src/pages/account/emails/confirm.astro
import { noStore } from "@matterandmotion/emdash-payments/astro";
import EmailConfirm from "@matterandmotion/emdash-payments/components/EmailConfirm.astro";
noStore(Astro);
---
<EmailConfirm />
```

### Props

Every component also takes `pluginId` (`r_…` for registry installs; default `mm-payments`), `labels`, `errors` and `class`.

**`SupportButton`**
| Prop | Default | |
|---|---|---|
| `tier` | required | A tier from `getTiers(Astro)`: `{ slug, name, prices? }`. `prices` (`[{ id, amount, currency, interval, intervalCount }]`) gives the monthly/yearly choice when it has a monthly and a yearly price; otherwise the button shows the first price ("$3 a month"), the one checkout takes. |
| `signedIn` | unknown | `access.signedIn`. Leave it out on cached pages. |
| `manage` | `false` | The button opens the billing portal (the reader holds the tier through Stripe: `getMyAccess(Astro)`'s `canManage`). A reader who subscribes through Stripe lands in the portal anyway. |
| `guest` | off | `getCheckoutOptions(Astro)?.guest` (`{ enabled, turnstile }`) or a boolean. |
| `turnstileSiteKey` | — | Your Turnstile site key, when guest checkout needs Turnstile. Loads Cloudflare's Turnstile script, the only external asset any component loads. Without it, a site that needs Turnstile sends signed-out visitors to sign in instead (the check could never pass). |
| `signInPath`, `returnPath` | `/sign-in`, this page | Signed-out visitors go to `<signInPath>?next=<returnPath>`. |
| `locale` | the server's | For the prices. |

Labels: `support` ("Support as <tier>"), `manage`, `billing`, `monthly`, `yearly`, `perDay`, `perWeek`, `perMonth` ("{amount} a month"), `perYear`, `everyDays`, `everyWeeks`, `everyMonths` ("{amount} every {count} months"), `everyYears`, `working`, `signIn`, `error`.

**`BuyButton`**
| Prop | Default | |
|---|---|---|
| `product` | required | A product from `getCheckoutOptions(Astro)?.products`, or any `{ slug, name }`. |
| `price` | its first | One of the product's Stripe prices (`stripePrices`). |
| `signedIn` | unknown | `access.signedIn`. Leave it out on cached pages. |
| `owned` | `false` | The reader owns the product (`getMyAccess(Astro)`'s `products`, or `getAccess(Astro, { product })`): the `owned` line instead of the button. Only on pages you don't cache; elsewhere a reader who owns it gets the `already-owned` message. |
| `guest`, `turnstileSiteKey`, `signInPath`, `returnPath` | | As for `SupportButton`. |

Labels: `buy` ("Buy <product>"), `owned`, `working`, `signIn`, `error`.

**`TipJar`**
| Prop | Default | |
|---|---|---|
| `options` | required | `getCheckoutOptions(Astro)`. Null, or no Stripe key: the `unavailable` text instead of the form. |
| `signedIn`, `turnstileSiteKey`, `signInPath`, `returnPath`, `locale` | | As for `SupportButton`. |
| `message` | `true` | Offer the message field (500 characters at most). |

Labels: `amount`, `other`, `otherField` ("Amount in USD"), `message`, `messageHint`, `submit`, `working`, `signIn`, `unavailable`, `invalidAmount` (names the bounds), `error`. With suggested amounts, the other field shows once "Another amount" is chosen. Amounts typed in it are in the currency's main unit (`7.50`); the tip jar converts them.

**`SupportLinks`**: `links` (required: `getCheckoutOptions(Astro)?.links`, or your own `{ patreon, kofi }`; only `https://` addresses are linked; null or none set renders nothing). Labels: `patreon` ("Join on Patreon"), `kofi` ("Support on Ko-fi"). It takes `class`, but no `pluginId` or `errors`.

**`Locked`**
| Prop | Default | |
|---|---|---|
| `tier` | any supporter | The tier's name, or a tier with `name`. |
| `signedIn` | unknown | The sign-in link shows unless this is `true`. |
| `supportPath` | `/support` | |
| `signInPath`, `returnPath` | `/sign-in`, this page | |
| `headingLevel` | `2` | |

Labels: `title`, `body`, `tier` ("Tier: {tier} or higher", shown when `tier` is given), `support`, `signIn`, `signInHint`. The default slot replaces the body; the tier line stays.

**`Memberships`**
| Prop | Default | |
|---|---|---|
| `access` | read by the component | `getMyAccess(Astro)`. |
| `supportPath` | `/support` | Linked when the reader has no membership. |
| `patreonUrl` | `https://www.patreon.com/settings/memberships` | Where patrons manage their membership. |
| `kofiUrl` | `https://ko-fi.com/` | Ko-fi supporters manage theirs under Account & Billing → Subscriptions (the `kofiHint` label says so). |
| `signInPath`, `locale` | | |

Labels: `empty`, `support`, `purchases`, `manageStripe`, `managePatreon`, `manageKofi`, `kofiHint`, `managedElsewhere` (shown when a Stripe membership is paid through one of the reader's linked addresses, which the billing portal doesn't open), `manual`, `renews` / `ends` / `ended` (with `{date}`), `endsNever`, `endedUndated`, `noTier`, `stripe`, `patreon`, `kofi`, `working`, `signedOut`, `signIn`, `unavailable`, `error`.

**`LinkedEmails`**
| Prop | Default | |
|---|---|---|
| `state` | read by the component | `getLinkedEmails(Astro)`: `{ emails: [{ email, status, confirmedAt?, requestedAt?, expiresAt? }], supporterEmails }`. |
| `accountEmail` | the signed-in user's | Shown above the list; `null` hides it. |
| `preferences` | `true` | Show the supporter-emails choice. |
| `locale` | | |

Labels: `intro`, `account` (`{email}`), `confirmed`, `pending` (`{date}`), `remove`, `removeLabel` (`{email}`), `cancel`, `cancelLabel` (`{email}`), `field`, `add`, `working`, `sent`, `removed` (`{email}`), `none`, `preference`, `saved`, `signedOut`, `unavailable`, `error`. After a request it always says the same thing, as the route does, whether or not the address can be linked.

**`PrivateFeed`**: `feedPath` (required: your feed endpoint, such as `/feed/supporters.xml`). Labels: `intro`, `show`, `field`, `copy`, `copied`, `rotate`, `confirmRotate`, `rotated`, `revoke`, `confirmRevoke`, `revoked`, `working`, `error`.

**`EmailConfirm`**: `signedIn` (default: `Astro.locals.user`), `accountPath` (`/account`), `signInPath`, `headingLevel` (`1`; `0` for none). Labels: `title`, `intro`, `confirm`, `working`, `done` (`{email}`), `account`, `signedOut`, `signIn`, `missing`, `error`.

**Error codes** (the `errors` prop's keys): the routes' codes (`not-configured`, `rate-limited`, `stripe-error`, `unknown-tier`, `unknown-product`, `no-price`, `already-owned`, `no-customer`, `invalid-amount`, `invalid-message`, `turnstile-failed`, `busy`, `guest-checkout-off`, `invalid-email`, `own-email`, `email-not-configured`, `too-many`, `send-failed`, `invalid-token`, `expired`, `linked-elsewhere`, `sign-in`), EmDash's (such as `STORAGE_INDEXES_NOT_READY`), and `network`. Anything without a message gets the `error` label. With guest checkout behind Turnstile, `SupportButton`, `BuyButton` and `TipJar` render the widget for visitors who may be signed out (given `turnstileSiteKey`), send its token as `turnstileToken`, and answer `turnstile-failed` (no token yet, or one siteverify refused) with "The security check didn't pass. Please complete it and try again.", resetting the widget for the next try.

### Styling

The markup is plain HTML with `mm-payments-…` classes and `data-mm-payments` attributes, styled by `components/payments.css` through CSS custom properties you can set on `:root` or any ancestor:

| Property | Default | |
|---|---|---|
| `--mm-payments-gap` | `0.75rem` | Space between parts. |
| `--mm-payments-radius` | `6px` | Corners of buttons, fields and panels. |
| `--mm-payments-border` | text colour at 35% | Borders of fields, choices and panels. |
| `--mm-payments-accent` | `#1f2937` | Button background, chosen amount. |
| `--mm-payments-on-accent` | `#ffffff` | Button text. |
| `--mm-payments-focus` | `#2563eb` | The focus ring. |
| `--mm-payments-muted` | text colour at 70% | Secondary text. |
| `--mm-payments-panel` | text colour at 5% | The `Locked` panel's background. |
| `--mm-payments-error` | `#b42318` | Error messages. |
| `--mm-payments-success` | `#067647` | Success messages. |

Without JavaScript the buttons do nothing (Stripe Checkout needs a request from the page); the text still reads.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `stripeSecretKey` | — | Restricted (`rk_…`) or secret (`sk_…`) key. Secret. |
| `stripeWebhookSecret` | — | The webhook endpoint's `whsec_…` signing secret. Secret. |
| `successPath` | `/account?support=thanks` | Where readers land after paying. |
| `cancelPath` | `/support` | Where readers land when they leave checkout. |
| `portalReturnPath` | `/account` | Where the billing portal sends readers back to. |
| `graceDays` | `3` | Days of access after a failed renewal, while Stripe or Patreon retries. `0` ends access at once. |
| `patreonClientId` | — | The Patreon API client's ID (a client made only for this site). |
| `patreonClientSecret` | — | The same client's secret. Secret. |
| `patreonAccessToken` | — | The client's Creator's Access Token. Pasting a new one (with its refresh token) replaces the pair the plugin keeps. Secret. |
| `patreonRefreshToken` | — | The client's Creator's Refresh Token. With the three above, the plugin renews the access token by itself; without them it uses the access token as pasted. Secret. |
| `patreonWebhookSecret` | — | The Patreon webhook's secret. Secret. |
| `patreonCampaignId` | — | The campaign's numeric ID (`patreon/campaigns` lists it). |
| `patreonPageUrl` | — | Your public Patreon page (`https://` only), returned by `checkout/options` for "Join on Patreon" links. Public. |
| `linkConfirmPath` | `/account/emails/confirm` | The site page confirmation links open, with `?token=…`. |
| `currency` | `usd` | The currency tips are paid in. |
| `tipMin`, `tipMax` | `100`, `50000` | Tip bounds, in the currency's smallest unit. |
| `tipPresets` | `300, 500, 1000` | Up to six suggested tips (accepted even outside the bounds). |
| `guestCheckoutsPerHour` | `30` | Guest checkouts the whole site may start an hour; `0` turns guest checkout off. |
| `turnstileSecretKey` | — | Optional Cloudflare Turnstile secret; guest checkouts then need a token. Secret. |
| `kofiVerificationToken` | — | The Ko-fi webhook's verification token. Secret. |
| `kofiPageUrl` | — | Your public Ko-fi page (`https://` only), returned by `checkout/options`. Public. |
| `supporterWall` | off | List public Ko-fi donations on `supporters/wall`. |
| `supporterEmails` | on | Allow `supporters/list`. |
| `supporterCommentCollections` | — | Collection slugs, separated by commas, where only supporters and staff may comment. Applies within 30 seconds. |
| `supporterCommentTier` | any tier | The tier (or a higher one) commenters there need. |
| `alertEmail` | — | Where an alert goes when the Patreon connection breaks, at most once a day until fixed. Needs the site's email. Empty: no emails (the overview and widget still warn). |

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST webhooks/stripe` | Public, signed | Stripe events. |
| `POST webhooks/patreon` | Public, signed | Patreon `members:*` events (`X-Patreon-Signature`, HMAC-MD5). |
| `POST webhooks/kofi` | Public, token | Ko-fi payments (form-encoded `data`, checked by its verification token). |
| `POST checkout/create` | Signed-in readers | `{ tier, price? }`: a Stripe Checkout URL. |
| `POST checkout/tip` | Signed-in readers | `{ amount, message? }`: a tip checkout URL. |
| `POST checkout/product` | Signed-in readers | `{ product, price? }`: a purchase checkout URL. |
| `POST checkout/guest` | Public, rate limited | `{ kind, tier? \| product? \| amount?, price?, message?, email?, turnstileToken? }`: a checkout URL for readers who aren't signed in. |
| `GET supporters/wall` | Public | `?limit=`: public Ko-fi donations (names and messages), when turned on. |
| `POST portal` | Signed-in readers | A Stripe billing portal URL. |
| `POST access/me` | Signed-in readers | The reader's tiers and memberships. |
| `POST emails/link` | Signed-in readers | `{ email }`: emails a confirmation link. |
| `POST emails/confirm` | Signed-in readers | `{ token }`: confirms the address for the signed-in reader. |
| `POST emails/unlink` | Signed-in readers | `{ email }`: removes a linked address or an open request. |
| `POST emails/list` | Signed-in readers | The reader's linked addresses and open requests. |
| `POST emails/preferences` | Signed-in readers | `{ supporterEmails? }`: sets or reads the reader's choice of supporter emails. |
| `POST feeds/token` | Signed-in readers | `{ rotate? }`: `{ ok, token, createdAt }`, the reader's private feed token (created on first use; `rotate: true` replaces it). |
| `POST feeds/revoke` | Signed-in readers | Deletes the reader's feed token: `{ ok, revoked }`. |
| `POST feeds/verify` | Hub-only | `{ token, tier?, product? }`: `{ ok: true, userId, tiers, products, readableTiers }` while the token's owner has access, else `{ ok: false }`. |
| `POST access/check` | Hub-only | `{ userId, email?, tier?, product? }`: `{ allowed, reason, tiers }`. `email` must be one the reader has proven. |
| `POST supporters/list` | Hub-only | `{ tier?, cursor? }`: current holders' user IDs and addresses, without readers who opted out. |
| `POST checkout/options` | Hub-only | The currency, tip bounds and presets, products, guest checkout, and `links` (`{ patreon, kofi }`, your public pages). |
| `POST comments/rule` | Hub-only | `{ collection }`: `{ supportersOnly, tier, minRank }`, the supporter-only comment rule there as the hook enforces it (`minRank` null when the setting names a tier that doesn't exist). Nothing about any reader. |
| `POST account/export` | Hub-only | `{ userId, email? }`: the reader's customers, memberships, orders, linked emails, preferences, and whether a private feed exists (`privateFeed: { exists, createdAt }`, never the token). `truncated: true` when there was more than one call can read (hundreds of grants or orders). |
| `POST account/purge` | Hub-only | `{ userId, email? }`: cancels the reader's live Stripe subscriptions, then deletes their memberships, replaces their orders with anonymised totals (amount, currency, kind, status and day), and deletes their customers, linked emails, preferences and feed token, keeping the tombstones described under "Data and limits". A reader with more than one call can do answers `{ ok: false, error: "incomplete", deleted }` (what it did so far); call it again until it answers `ok` (`emdash-readers` does). If a cancellation fails it answers `stripe-error` and deletes only the memberships it cancelled. Cancels nothing on Patreon or Ko-fi. |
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
| `POST patreon/renew` | Admins | Renews the Patreon access token now ("Renew now"): `{ ok, outcome, connection }`, where `outcome` is `renewed`, `refused`, `failed`, `busy`, `rate-limited`, `needs-reconnect`, `unsaved` or `unavailable`, and `connection` the state the overview shows (never a token). `renewal-not-set-up` without the four renewal values. |
| `POST events` | Admins | The webhook log, newest first: `{ provider?, state?, cursor? }`. |
| `POST overview` | Admins | Setup problems, the webhook URLs (Stripe, Patreon, Ko-fi), the Patreon check's progress and token renewal (`patreon.connection`: state, expiry, last renewal and error, a break and its hold; never a token), counts, recent events and failed ones. Newly pasted Patreon values are used (and renewed) when it's called. |
| `POST admin` | Admins | The admin pages and the dashboard widget (EmDash's admin sends their Block Kit interactions here). |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process.

## Data and limits

- **Storage:** one `events` document per delivery (kept 90 days; Patreon sends no event ID, so a delivery is keyed by a hash of its trigger and body; Ko-fi's by its `message_id`), one `customers` document per Stripe customer, Patreon user or Ko-fi supporter (email, and the site user when known; a Ko-fi supporter is keyed by a hash of their email), one `grants` document per subscription, membership, purchase or manual grant, one `orders` document per one-off payment (no card or address data; names and messages only for public Ko-fi donations), the `tiers` and `products`, one `linked_emails` document per linked or requested address (keyed by the SHA-256 of the address; open requests are deleted once they expire), one `preferences` document per reader who set a preference, one `feed_tokens` document per reader with a private feed (keyed by user ID, indexed by the token's SHA-256), `tombstones` (below), and one `connections` document, `patreon`: the creator's current Patreon token pair (encrypted with AES-GCM under a key derived from the client secret, so the renewed tokens aren't readable in the database or a backup without the settings), a keyed hash of the pasted values, the renewal state, and a broken connection's hold. It holds no reader's data, so `account/purge` and `account/export` leave it alone.
- **What account deletion keeps, and why.** `account/purge` deletes everything that names the reader and keeps three things, none of which holds a name, an address, a user ID or a message:
  - **anonymised order totals** (amount, currency, kind, status, amount refunded and the day), for the site's revenue figures;
  - **a tombstone per deleted Stripe customer** (`purged:<SHA-256 of the customer key>`, kept a year): the purge cancels the reader's subscriptions, and Stripe then sends events about them (the cancellation itself, a late renewal, a refund). Without it those events would write the customer, with the deleted reader's user ID and email, back into the ledger. With it they're recorded as ignored (a payment is kept as an order without customer, user, email or message, and gives no access);
  - **a tombstone per revoked membership** (`revoked:<SHA-256 of the grant key>` with the reason, `refunded`, `disputed` or `revoked by an admin`, and when; kept three years): a revocation after a refund or a chargeback is meant to stick, and Ko-fi memberships and Patreon pledges are keyed by things that come back (the supporter's address, the Patreon membership). When a provider creates that membership again, by a webhook or the nightly Patreon check, it's created revoked. Clearing the revocation on the Supporters page forgets the tombstone. An admin's own wording isn't kept, only "revoked by an admin". Revoked manual grants leave none: granting by hand again is a deliberate choice.
  Ko-fi and Patreon records of someone who still pays come back on their next payment or the nightly check, as before, matched to no account until a reader proves the address.
- **How much of a reader is read.** Access checks read a reader's customers (100 a call) and their current memberships and purchases (status active, newest first, 100 a call, customers 50 at a time because D1 takes about 100 parameters a statement) for up to 10 reads, so a reader's newest 600 or so current grants count; older ones past that wouldn't. Ended memberships are read only for `access/me`'s list (the newest 20), `account/export`, `account/purge` and the admin.
- **Stripe API:** requests pin API version `2025-03-31.basil`; webhook payloads may use any version.
- **Patreon API:** v2 (`www.patreon.com/api/oauth2/v2`): one member read per webhook, and pages of 100 members for the nightly check, which keeps its cursor in KV and reads up to five pages a run, a run a minute, until the campaign is done. It stays within a sandboxed plugin's 30 calls a run. Token renewals are a form-encoded POST to `www.patreon.com/api/oauth2/token` (nothing secret in a URL; the answer is never logged), at most one per run.
- **The Patreon hold and access checks.** While a hold is on, access checks treat a held Patreon membership as valid until the hold ends; the stored membership is unchanged. A check reads the connection record only when the reader has a Patreon membership past its end that is still marked active (the hourly sweep normally ends those within the hour), and keeps what it read in memory for a minute: no extra call for anyone else, one at most for those readers. Lists and counts (`supporters/list`, the widget's figures, the overview's active memberships) show memberships as stored. The sweep reads the record once a run and leaves held memberships alone.
- **Rate limits:** a reader can start 20 checkouts (of any kind) or portal sessions an hour, and make 5 link requests an hour; guests 5 checkouts an hour per network, and `guestCheckoutsPerHour` site-wide. Expired windows are deleted by the hourly sweep, 100 a round for as long as its call budget lasts.
- **Sandbox budget:** every route, webhook and hook, and every admin page and action, stays within a sandboxed plugin's 30 bridge calls, counted in the tests, including retries after a concurrent write and the Patreon token's renewal (the busiest are the hourly sweep with everything to do, 25; the nightly Patreon check at most 29 (one with a renewal, 28); a Patreon webhook delivery that renews the token after a 401 and retries, 15; one `account/purge` call, 23 for a reader with 150 orders, 60 customers and 120 grants, 18 with one live subscription and 20 orders; saving a tier with 20 new Stripe prices, 17; a Stripe purchase webhook, 15; `checkout/guest`, 13; `webhooks/patreon` with the token as pasted, 13; `feeds/verify` takes 8, the comment hook 0 on other collections once cached, up to 7 on listed ones, and `comments/rule` up to 2).
- **Cron:** an hourly sweep marks lapsed memberships ended (12 a run; during a Patreon hold, not the held ones) and deletes old events, expired link requests, expired tombstones and expired rate-limit windows, within 26 bridge calls; the widget's figures are counted hourly (at :40, 1,000 memberships a run, continued a minute later until done) and kept in KV; the Patreon check runs nightly at 03:15 UTC (and renews the token then when it's due); a one-shot `patreon-connection` task follows a change of the connection (the alert when it breaks; unpausing the webhook and a fresh check once it works again).
- Capabilities: `network:request` (`api.stripe.com`, `www.patreon.com`, and `challenges.cloudflare.com` for Turnstile), `email:send` (confirmation links and the Patreon alert, through the site's email settings) and `users:read` (the commenter's or feed owner's role and account email, for supporter-only comments and private feeds). Ko-fi needs no API calls.

## License

MIT
