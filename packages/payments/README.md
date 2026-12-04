# @matterandmotion/emdash-payments

Supporter tiers and access for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers subscribe through Stripe or pledge on Patreon, the plugin keeps a ledger of who supports at which tier, and the site asks it one question before showing anything gated: does this reader hold this tier?

> **Status: pre-release (0.x).** Stripe subscriptions, Patreon memberships and linked emails work. Ko-fi, one-off payments and the admin pages come next. Settings and routes may change between minor versions.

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

- **Tiers** have a rank (higher ranks include lower ones) and the Stripe prices and Patreon tiers that give them. A reader holds a tier while one of their memberships pays for one of its prices or Patreon tiers.
- **Webhooks keep the ledger.** Stripe and Patreon send signed events to the plugin. It checks the signature over the raw body, records each delivery once, re-reads the subscription or member from the provider (so events arriving late or out of order can't roll anything back), and updates the reader's membership.
- **A nightly check catches what webhooks missed.** It pages through the Patreon campaign's members, a few pages a run, and closes memberships of patrons who left or stopped paying.
- **Memberships belong to readers** through the site user who started a Stripe checkout, through the reader's account email, or through other addresses the reader proved they own (linked emails). Patrons are matched by the email Patreon has for them.
- **The site decides what is gated.** Pages ask `getAccess()` (or `emdash-releases`' `getEarlyEntry` with `tierCheck()`), and the plugin answers yes or no. Public plugin routes never decide access.

Changing which prices or Patreon tiers give a tier applies to existing supporters at once, because memberships record what was paid for and tiers decide what that unlocks.

## Access rules

| Stripe subscription | Access |
|---|---|
| `active`, `trialing` | Until the end of the paid period, plus two days for the renewal to arrive |
| Cancelled at period end | Until the end of the paid period |
| `past_due` (a renewal failed; Stripe retries) | For `graceDays` after the unpaid period started (3 by default) |
| `canceled`, `unpaid`, `paused`, `incomplete` | None |

To take access away at once (a refund, a dispute), cancel the subscription immediately in Stripe.

| Patreon member (`patron_status`, last charge) | Access |
|---|---|
| `active_patron`, last charge `Paid`, `Pending` or none yet | Until `next_charge_date` plus two days for the renewal; without it, the last charge date plus the pledge cadence (`pledge_cadence` months) plus two days |
| `active_patron` with no charge dates (a gift, a trial) | 35 days from the last read; the nightly check renews it while the membership lasts |
| `declined_patron`, or last charge `Declined` (Patreon retries) | For `graceDays` after the declined charge (3 by default) |
| `former_patron` still entitled to a tier (left with a paid period running) | Until the last charge date plus the pledge cadence |
| `former_patron` otherwise, free members (no patron status), deleted members | None |
| Last charge `Refunded`, `Refunded by Patreon` or `Fraud` | None |

A patron holds the site tiers mapped to their `currently_entitled_tiers`, so a patron with no tier (a custom amount) holds none. Patrons who hide their email from creators can't be matched to a reader yet.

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

## Setting up Patreon

The creator does these steps with their own Patreon account. Patreon has no test mode: test with your own pledge, or with the test button on Patreon's webhooks page.

1. **Encryption key.** As for Stripe: the Patreon token and secret are saved encrypted, so the site needs `EMDASH_ENCRYPTION_KEY`.
2. **API client.** On Patreon, open [Clients & API Keys](https://www.patreon.com/portal/registration/register-clients) and create a client (API version 2; any redirect URI on your site, it isn't used). Copy its **Creator's Access Token** into the plugin's settings as *Patreon creator access token*. A creator's own token has every scope, including `campaigns.members` (to read members) and `campaigns.members[email]` (to see their email, which is how patrons are matched to readers).
3. **Campaign ID.** Call the `patreon/campaigns` admin route (as for `tiers/save`). It lists your campaigns and their tiers with their IDs. Paste the campaign's ID into *Patreon campaign ID*.
4. **Webhook.** On Patreon's [webhooks page](https://www.patreon.com/portal/registration/register-webhooks), add a webhook:
   - URL: `https://<your site>/_emdash/api/plugins/mm-payments/webhooks/patreon`
   - Triggers: `members:create`, `members:update`, `members:delete`, `members:pledge:create`, `members:pledge:update`, `members:pledge:delete`

   Copy the webhook's secret into *Patreon webhook secret*.
5. **Tiers.** Map each Patreon tier to a site tier (one Patreon tier gives one site tier; a site tier can have Stripe prices and Patreon tiers):

   ```json
   { "slug": "supporter", "name": "Supporter", "rank": 1, "stripePrices": ["price_1Abc…"], "patreonTiers": ["1234567"] }
   ```

6. **First import.** Call the `patreon/sync` admin route to read your current patrons now, instead of waiting for the night. It works through a few pages a minute until it's done.

**Keeping it running.**
- If the access token stops working (it expired, or you refreshed it on the clients page), the overview says the nightly check stopped, and webhook events fail to apply. Paste the new token: Patreon retries failed webhooks for about a week, and the nightly check catches up.
- After repeated failures Patreon may pause the webhook. Unpause it on the webhooks page; Patreon then resends what it queued.
- Patrons manage their pledges on Patreon. Deleting an account on the site cancels nothing there.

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

`access/me` returns the reader's tiers and memberships (provider, active, status, when access ends, whether it renews), for an account page. Patreon memberships are managed on Patreon.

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

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST webhooks/stripe` | Public, signed | Stripe events. |
| `POST webhooks/patreon` | Public, signed | Patreon `members:*` events (`X-Patreon-Signature`, HMAC-MD5). |
| `POST checkout/create` | Signed-in readers | `{ tier, price? }`: a Stripe Checkout URL. |
| `POST portal` | Signed-in readers | A Stripe billing portal URL. |
| `POST access/me` | Signed-in readers | The reader's tiers and memberships. |
| `POST emails/link` | Signed-in readers | `{ email }`: emails a confirmation link. |
| `POST emails/confirm` | Signed-in readers | `{ token }`: confirms the address for the signed-in reader. |
| `POST emails/unlink` | Signed-in readers | `{ email }`: removes a linked address or an open request. |
| `POST emails/list` | Signed-in readers | The reader's linked addresses and open requests. |
| `POST access/check` | Hub-only | `{ userId, email?, tier? }`: `{ allowed, reason, tiers }`. `email` must be one the reader has proven. |
| `POST account/export` | Hub-only | `{ userId, email? }`: the reader's customers, memberships and linked emails. |
| `POST account/purge` | Hub-only | `{ userId, email? }`: cancels the reader's live Stripe subscriptions, then deletes their customers, memberships and linked emails. Deletes nothing if a cancellation fails. Cancels nothing on Patreon. |
| `POST tiers/list` | Hub-only, admins | The tiers, highest first. |
| `POST tiers/save` | Admins | `{ slug, name, rank, description?, stripePrices?, patreonTiers? }`. A price or Patreon tier gives one tier only. |
| `POST tiers/delete` | Admins | `{ slug }`. |
| `POST patreon/campaigns` | Admins | The creator's Patreon campaigns and tiers, with their IDs. |
| `POST patreon/sync` | Admins | Starts the Patreon check now (the first import). |
| `POST events` | Admins | The webhook log, newest first: `{ state?, cursor? }`. |
| `POST overview` | Admins | Setup problems, the webhook URLs, the Patreon check's progress, counts and recent events. |

Hub-only routes need `plugins:manage`, which readers never have; site code calls them in-process.

## Data and limits

- **Storage:** one `events` document per delivery (kept 90 days; Patreon sends no event ID, so a delivery is keyed by a hash of its trigger and body), one `customers` document per Stripe customer or Patreon user (email, and the site user when known), one `grants` document per subscription or Patreon membership, the `tiers`, and one `linked_emails` document per linked or requested address (keyed by the SHA-256 of the address; open requests are deleted once they expire).
- **Stripe API:** requests pin API version `2025-03-31.basil`; webhook payloads may use any version.
- **Patreon API:** v2 (`www.patreon.com/api/oauth2/v2`): one member read per webhook, and pages of 100 members for the nightly check, which keeps its cursor in KV and reads up to five pages a run, a run a minute, until the campaign is done. It stays within a sandboxed plugin's 30 calls a run.
- **Rate limits:** a reader can start 20 checkouts or portal sessions an hour, and make 5 link requests an hour.
- **Cron:** an hourly sweep marks lapsed memberships ended and deletes old events and expired link requests; the Patreon check runs nightly at 03:15 UTC.
- Capabilities: `network:request` (`api.stripe.com` and `www.patreon.com` only) and `email:send` (confirmation links, through the site's email settings).

## License

MIT
