# @matterandmotion/emdash-payments

Supporter tiers and access for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers subscribe through Stripe, the plugin keeps a ledger of who supports at which tier, and the site asks it one question before showing anything gated: does this reader hold this tier?

> **Status: pre-release (0.x).** Stripe subscriptions work. Patreon, Ko-fi, one-off payments, linked emails and the admin pages come next. Settings and routes may change between minor versions.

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

- **Tiers** have a rank (higher ranks include lower ones) and the Stripe prices that give them. A reader holds a tier while one of their memberships pays for one of its prices.
- **Webhooks keep the ledger.** Stripe sends signed events to the plugin. It checks the signature over the raw body, records each event once, re-reads the subscription from Stripe (so events arriving late or out of order can't roll anything back), and updates the reader's membership.
- **Memberships belong to readers** through the site user who started the checkout, or through the reader's account email when someone paid without signing in.
- **The site decides what is gated.** Pages ask `getAccess()` (or `emdash-releases`' `getEarlyEntry` with `tierCheck()`), and the plugin answers yes or no. Public plugin routes never decide access.

Changing which prices give a tier applies to existing supporters at once, because memberships record what was paid for and tiers decide what that unlocks.

## Access rules

| Stripe subscription | Access |
|---|---|
| `active`, `trialing` | Until the end of the paid period, plus two days for the renewal to arrive |
| Cancelled at period end | Until the end of the paid period |
| `past_due` (a renewal failed; Stripe retries) | For `graceDays` after the unpaid period started (3 by default) |
| `canceled`, `unpaid`, `paused`, `incomplete` | None |

To take access away at once (a refund, a dispute), cancel the subscription immediately in Stripe.

## Setting up Stripe

Start in test mode; the steps are the same for live mode, with live keys.

1. **Encryption key.** The Stripe keys are saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY` (`npx emdash secrets generate`; on Cloudflare, `wrangler secret put EMDASH_ENCRYPTION_KEY`). Keep a copy: losing it loses every saved secret.
2. **API key.** In Stripe, create a restricted key with **Write** for Checkout Sessions, Customer portal and Subscriptions, and **Read** for Customers. Paste it into the plugin's settings as *Stripe API key*.
3. **Webhook.** In Stripe's Workbench, add a webhook endpoint with a *snapshot* payload:
   - URL: `https://<your site>/_emdash/api/plugins/mm-payments/webhooks/stripe`
   - Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`, `customer.updated`

   Paste its signing secret (`whsec_…`) into the plugin's settings.
4. **Customer portal.** In Stripe's billing settings, save the customer portal settings once (cancellation, payment methods, and plan switching between your tiers' prices). Readers manage their membership there.
5. **Tiers.** Create a product and a recurring price for each tier in Stripe, then save the tiers (an admin page comes later; for now, the `tiers/save` route):

   ```json
   { "slug": "supporter", "name": "Supporter", "rank": 1, "description": "Read new chapters early.", "stripePrices": ["price_1Abc…"] }
   ```

The `overview` route lists anything missing, the webhook URL to give Stripe, and webhook events that failed to apply.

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

`getAccess` finds memberships by the reader's user ID and by their account email. If your site's accounts don't prove their email addresses, pass `email: null`.

**Support and account pages.** `getTiers(Astro)` lists the tiers (with their Stripe price IDs, for a monthly or yearly choice). Signed-in readers start a checkout or open the billing portal from the browser:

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

`access/me` returns the reader's tiers and memberships (active, status, when access ends, whether it renews), for an account page.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `stripeSecretKey` | — | Restricted (`rk_…`) or secret (`sk_…`) key. Secret. |
| `stripeWebhookSecret` | — | The webhook endpoint's `whsec_…` signing secret. Secret. |
| `successPath` | `/account?support=thanks` | Where readers land after paying. |
| `cancelPath` | `/support` | Where readers land when they leave checkout. |
| `portalReturnPath` | `/account` | Where the billing portal sends readers back to. |
| `graceDays` | `3` | Days of access after a failed renewal, while Stripe retries. `0` ends access at once. |

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST webhooks/stripe` | Public, signed | Stripe events. |
| `POST checkout/create` | Signed-in readers | `{ tier, price? }`: a Stripe Checkout URL. |
| `POST portal` | Signed-in readers | A Stripe billing portal URL. |
| `POST access/me` | Signed-in readers | The reader's tiers and memberships. |
| `POST access/check` | Hub-only | `{ userId, email?, tier? }`: `{ allowed, reason, tiers }`. `email` must be one the reader has proven. |
| `POST account/purge` | Hub-only | `{ userId, email? }`: cancels the reader's live subscriptions, then deletes their records. Deletes nothing if a cancellation fails. |
| `POST tiers/list` | Hub-only, admins | The tiers, highest first. |
| `POST tiers/save` | Admins | `{ slug, name, rank, description?, stripePrices? }`. A price gives one tier only. |
| `POST tiers/delete` | Admins | `{ slug }`. |
| `POST events` | Admins | The webhook log, newest first: `{ state?, cursor? }`. |
| `POST overview` | Admins | Setup problems, the webhook URL, counts and recent events. |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process.

## Data and limits

- **Storage:** one `events` document per Stripe event (kept 90 days), one `customers` document per Stripe customer (email, and the site user when known), one `grants` document per subscription, and the `tiers`.
- **Stripe API:** requests pin API version `2025-03-31.basil`; webhook payloads may use any version.
- **Rate limit:** a reader can start 20 checkouts or portal sessions an hour.
- **Cron:** an hourly sweep marks lapsed memberships ended and deletes old events.
- Capabilities: `network:request` (`api.stripe.com` only).

## License

MIT
