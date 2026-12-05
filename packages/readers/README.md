# @matterandmotion/emdash-readers

Reader accounts for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers sign in with a link sent to their email address; the first link creates their account. Accounts are ordinary EmDash users with the **Subscriber** role, so comments, `Astro.locals.user` and private plugin routes work for them as they do for anyone. Readers choose a public display name to comment under, and can download their data and delete their account from the account page. A guard keeps readers out of the admin, the media library API and MCP.

> **Status: pre-release (0.x), not on npm yet.** Options, settings and routes may change between minor versions.

```
pnpm add @matterandmotion/emdash-readers
```

It needs EmDash 1.7.0 or later, an email provider (EmDash's SMTP settings or an `email:deliver` plugin) and Astro sessions (EmDash's adapters set them up).

## Setup

`readers()` returns the three parts a site registers: a settings plugin, the sign-in provider and an Astro integration with the pages.

```js
// astro.config.mjs
import readers from "@matterandmotion/emdash-readers";

const reader = readers({
	signUp: "open", // the default policy until an admin changes it
	layout: "./src/layouts/Base.astro", // optional: render the pages in your layout
	purgeTargets: ["mm-bookmarks", "mm-notify", "mm-payments"], // plugins holding reader data; payments last
});

export default defineConfig({
	integrations: [
		emdash({
			database,
			storage,
			plugins: [reader.plugin],
			authProviders: [reader.authProvider],
		}),
		reader.integration,
	],
});
```

Then add the guard to `src/middleware.ts`. EmDash's own middleware runs first, so `locals.user` is already set for sessions and bearer tokens.

```ts
// src/middleware.ts
import { readerGuard } from "@matterandmotion/emdash-readers/middleware";

export const onRequest = readerGuard();
// With middleware of your own: export const onRequest = sequence(readerGuard(), yours);
```

The plugin and the provider are native (they run in-process and can't be sandboxed or installed from the registry).

**EmDash's own sign-in only.** On sites whose admin signs in through an external provider such as Cloudflare Access, EmDash answers every auth-provider route with `400 NOT_SUPPORTED` (outside `astro dev`), so reader sign-in can't work there; the sign-in page says that reader accounts aren't available.

## How sign-in works

1. A reader enters their address on `/sign-in`.
2. The site answers at once, with the same message for every address. Only afterwards, past the response, does it look the address up and send the email, so neither the answer nor its timing tells anyone whether an address has an account.
3. The email holds a link to `/sign-in?token=…`. Opening it shows a **Sign in** button rather than signing in straight away, so mail scanners that open links don't use the token up. The page names the account the link signs in to (the address it was sent to), and when another reader is already signed in in that browser, it says that the link signs them out there. So a link someone forwards ("confirm your support here") can't quietly sign a visitor in to the sender's account.
4. The button signs the reader in, creating their Subscriber account first if the sign-up policy allows it (the policy is checked again at this point). Following the link proves the reader controls the address, so the account's email counts as verified. When the link creates the account, the page also asks for a [display name](#display-names-and-comments) (optional).

Details:
- **Tokens** are 256-bit random strings that work once and expire after 15 minutes. Only their SHA-256 hash is stored, in the provider's own storage, so EmDash's built-in sign-in routes never accept them.
- **Sessions** start with `session.regenerate()` before the user is set, as EmDash's own sign-ins do, so a session ID planted in the browser beforehand doesn't become signed in.
- **Staff accounts** (Contributor and above) and disabled accounts get no link: staff sign in through `/_emdash/admin`. The role is checked again when a link is used, so a link doesn't sign in to an account that has become staff since it was sent (`403 STAFF_SIGN_IN`), nor to a staff account created since for the address a new-account link went to.
- **Tokens and the URL.** The confirm page (and the account-deletion page) sends `Cache-Control: private, no-store` and `Referrer-Policy: strict-origin`, so the token in its URL isn't cached, and a `Referer` from the page carries only the site's origin. (Not `no-referrer`: with it, browsers send `Origin: null` on the page's form post, and EmDash refuses it as cross-site.)
- **The email** goes out as a system email, so plugin `email:beforeSend` and `email:afterSend` hooks never see the link.

## Settings

The plugin's settings page (*Plugins → Readers*) holds:

| Setting | Default | Notes |
|---|---|---|
| `signUp` | `readers({ signUp })`, else `open` | Who can create an account: `open` (anyone who confirms an address), `invite` (only the invited addresses) or `domains` (only addresses at the allowed domains). Existing accounts can always sign in. |
| `allowedDomains` | `readers({ allowedDomains })` | For `domains`: one per line or comma-separated. Exact matches only (`example.org` doesn't allow `mail.example.org`). |
| `invitedEmails` | — | For `invite`: one per line or comma-separated. |
| `turnstileSiteKey` | — | Optional Cloudflare Turnstile check on the sign-in form. |
| `turnstileSecretKey` | — | Secret, so the site needs `EMDASH_ENCRYPTION_KEY`. Turnstile is on only when both keys are saved. |
| `signInEmailsPerHour` | `100` | The most sign-in emails the whole site sends in an hour, 1 to 100,000. Past it, the form answers "try again later" (`429 SITE_RATE_LIMITED`) for every address. Only emails actually sent count, so requests for refused addresses don't use it up. It's the backstop when the site can't tell clients apart by IP (see [Data and limits](#data-and-limits)). |

**The settings plugin is required.** The sign-in routes read these settings from it, in-process, on every request. When they can't, they refuse rather than fall back to the options below, which would drop the invite list, the allowed domains and Turnstile:

| The settings plugin… | Sign-in (`/sign-in`, send, verify) | Everything else |
|---|---|---|
| is disabled in the admin, or the site never registered `reader.plugin` | **Off.** `/sign-in` says "Reader sign-in is turned off on this site"; send and verify answer `403 SIGN_IN_OFF`. A link that was sent before isn't used up, and works again once the plugin is enabled. | Signed-in readers keep their session and their account pages (name, export, deletion, sign-out), so they can still take their data or delete their account. The guard keeps blocking readers. The hourly prune task doesn't run (EmDash pauses a disabled plugin's cron tasks); nothing new is stored meanwhile. |
| can't answer (an error, an unexpected answer) | **That request is refused:** "try again in a few minutes" (`503 SIGN_IN_UNAVAILABLE`, `Retry-After: 60`). A form post to verify goes back to the same confirm page; the link isn't used up. | Unaffected: they don't read the settings. |

**Turnstile.** Create a widget in the Cloudflare dashboard for your site's hostname, then paste its site key and secret key into the settings. The plugin keeps the secret: it checks tokens itself, and no route returns the key. For testing, Cloudflare publishes keys that always pass (site key `1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`) or always fail (secret `2x0000000000000000000000000000000AA`).

## Options

`readers({ … })` in `astro.config.mjs`:

| Option | Default | Notes |
|---|---|---|
| `signUp` | `"open"` | The sign-up policy until an admin saves the settings. |
| `allowedDomains` | `[]` | Default allowed domains. |
| `rateLimits` | see below | `{ perEmail, perIp, exportsPerAccount, deletionEmailsPerAccount, nameChangesPerAccount }`, each `{ max, windowSeconds }`. The site-wide cap is a setting (`signInEmailsPerHour`). |
| `afterSignIn` | `/account` | Where readers land after signing in, unless the form carried `next`. |
| `afterSignOut` | `/` | Where readers land after signing out. |
| `layout` | the package's plain layout | A layout component for the pages, relative to the project root. It gets `title` and `description` props and the page in its default slot. |
| `pages` | all `true` | `{ signIn, checkEmail, account, signOut, exportData, deleteAccount, accountDeleted, displayName }`: set one to `false` to leave it out. |
| `purgeTargets` | `[]` | Plugin IDs that hold per-reader data, in the order deletion purges them; list any whose purge can't be undone (`mm-payments`) last. See [Purge targets](#purge-targets). |

## Pages

| Path | What it does |
|---|---|
| `/sign-in` | The email form; with `?token=`, the confirm button naming the account (and, when the link creates the account, an optional display name field), or why the link no longer works; with `?next=/path`, where to go afterwards. Says so when the site has no email provider, and when reader sign-in is off. |
| `/sign-in/check-email` | Where the form lands: "a sign-in link is on its way". |
| `/account` | Who is signed in, the "Display name" section, the "Your data" section (export and deletion) and the sign-out button. Anonymous visitors go to `/sign-in?next=/account`. |
| `/account/name` | `POST` from the site's own pages sets, changes or (when empty) removes the display name, then comes back to `/account#display-name`, or goes on to `next`. `GET` leads to the section. |
| `/sign-out` | `POST` from the site's own pages signs out (the `Origin` must be the site's). `GET` leads to `/account`. |
| `/account/export` | `POST` from the site's own pages downloads the signed-in reader's data as JSON. `GET` leads to `/account`. |
| `/account/delete` | Signed in: what deleting does, and the button that emails a confirmation link. With `?token=` (from that email, any browser): the confirm button. |
| `/account/deleted` | Where a confirmed deletion lands. |

Every page sends `Cache-Control: private, no-store`; don't give them route cache rules.

**Overriding a page.** Create the page in your site (`src/pages/account.astro`, `src/pages/sign-in.astro`, …): the integration sees it and doesn't inject its own. Your page can reuse the package's pieces:

```astro
---
// src/pages/account.astro
import { getReader, noStore } from "@matterandmotion/emdash-readers/astro";
import AccountShell from "@matterandmotion/emdash-readers/components/AccountShell.astro";
import Base from "../layouts/Base.astro";

noStore(Astro);
const reader = getReader(Astro);
if (!reader) return Astro.redirect("/sign-in?next=/account", 303);
---
<Base title="Your account">
	<AccountShell reader={reader}>
		<section class="readers-section"><h2>Membership</h2>…</section>
	</AccountShell>
</Base>
```

`SignInForm.astro` takes `state={await getSignInState(Astro)}` the same way, and `DeleteAccount.astro` takes `state={await getDeletePageState(Astro)}` (redirect first when `state.view === "redirect"`, and set `Astro.response.status = state.status`). `AccountShell` includes the "Display name" section (`DisplayName.astro`) and the "Your data" section (`AccountData.astro`); pass `displayName={false}` or `data={false}` to leave one out or place it yourself.

**Styling.** The markup is plain HTML with `readers-` classes, styled through CSS custom properties you can set on `:root`: `--readers-max-width`, `--readers-padding`, `--readers-gap`, `--readers-radius`, `--readers-border`, `--readers-accent`, `--readers-on-accent`, `--readers-muted`, `--readers-error`, `--readers-notice`, and, in the default layout, `--readers-font`, `--readers-text` and `--readers-background`.

## Display names and comments

A reader's display name is the EmDash user's `name`: public, shown next to their comments. EmDash's `CommentForm` posts a signed-in user's name as the comment's author name and shows no name field, and the comments API refuses an empty one, so **a signed-in reader without a name can't comment with the stock form** (it answers `400 Invalid request data`).

Readers choose a name in two places:
- **On first sign-in.** When the emailed link creates the account, its confirm page has an optional "Display name" field. Only that page knows the account is new, and only after the reader followed the link, so nothing tells anyone else which addresses have accounts. An unusable name sends the reader back to the same page with the reason; the link isn't used up.
- **On the account page.** The "Display name" section (`DisplayName.astro`, inside `AccountShell`) posts to `/account/name` with the same origin check as the other account forms. Leaving the field empty removes the name. Changes are limited to 10 an hour per account (`rateLimits.nameChangesPerAccount`); saving the same name again doesn't count. Comments already posted keep the name they were posted under (EmDash stores it with each comment).

**The rules.** Leading and trailing whitespace is trimmed and runs of whitespace inside become one space. Then the name must have 1 to 50 characters (Unicode code points, so a valid name always fits the comments API's 100-unit limit), no control characters or line breaks, no invisible formatting characters (bidi overrides, zero-width spaces; the zero-width joiners that emoji and some scripts need are fine), at least one visible character, and nothing that looks like an email address (`someone@example.org` anywhere in it, full-width `＠` included), since a reader typing their address would publish it. `parseDisplayName()` (from `/astro` or `/browser`) applies them.

**Names that copy staff or the site.** Not blocked. EmDash's comment list marks every comment from an account the same way ("Site member"), staff included, so a list of reserved names would protect little and is easy to get around with look-alike letters. Comments go through the collection's moderation setting, an administrator can rename any account in the admin (*Users*), and disabling or deleting the account works as for any user.

**Staff accounts** are left alone: the section shows a note instead of the form, and `/account/name` refuses them. An administrator names staff in the admin.

**Showing the prompt instead of a form that fails.** On a page rendered for the visitor, check the signed-in reader on the server:

```astro
---
import { CommentForm } from "emdash/ui/comments";
import { getReader, needsDisplayName } from "@matterandmotion/emdash-readers/astro";
import DisplayNamePrompt from "@matterandmotion/emdash-readers/components/DisplayNamePrompt.astro";
---
{needsDisplayName(getReader(Astro))
	? <DisplayNamePrompt />
	: <CommentForm collection="posts" contentId={post.id} />}
```

`DisplayNamePrompt` says "Set a display name to comment." with a link to `/account?next=<this page>#display-name`; once the name is saved the reader comes back (`next`, `text` and `link` props change the target and wording). EmDash never stores a render for a signed-in visitor in the route cache, so the prompt can't reach anyone else. If your cache can serve its anonymous copy to signed-in readers, they get the form's own name and email fields, which work for them: the comment is posted under the typed name, with the account's address and link.

**In the browser**, for a comment area decided client-side (for example on a page served from a shared cache), use EmDash's own `GET /_emdash/api/auth/me`, which answers for the session cookie with `{ data: { id, email, name, role, … } }` and `401` when nobody is signed in (EmDash's visual-editing toolbar uses it the same way). `@matterandmotion/emdash-readers/browser` wraps it:

```js
import { displayNameUrl, fetchSignedInUser, needsDisplayName } from "@matterandmotion/emdash-readers/browser";

const user = await fetchSignedInUser(); // null when signed out
if (needsDisplayName(user)) {
	// Replace the comment form with a link to displayNameUrl(location.pathname).
}
```

It's one request per call, so call it when it matters (when the visitor opens the comment form, say), not on every page view.

## Account export and deletion

The account page's "Your data" section has two buttons.

**Export my data** downloads a JSON file (`Content-Disposition: attachment`, `Cache-Control: private, no-store`) with:
- the account: ID, email, display name, avatar URL, role, whether the address is verified, when it was created, updated and last signed in. Nothing about sessions, tokens or passkeys;
- the reader's comments (any status), without their IP hashes, user agents or moderation data;
- each purge target's `account/export` answer, by plugin ID, as `{ status: "ok", data }`, `{ status: "error", error }` or `{ status: "unavailable", reason: "no-export-route" }`. A target that fails or has no export is listed, not fatal.

Exports are limited to 5 an hour per account (`rateLimits.exportsPerAccount`).

**Delete my account** works in two steps:
1. The button emails the account's address a link to `/account/delete?token=…` (3 an account per 15 minutes, `rateLimits.deletionEmailsPerAccount`). The token is 256 random bits, stored only as a hash under its own prefix (so it can never sign anyone in, and a sign-in link can never delete), works once and expires in 15 minutes.
2. The link opens a page that explains what goes and what stays, with a confirm button (`POST`, so mail scanners can't delete anyone). It works in any browser, since following the link proves the address.

Confirming:
1. uses the token up, and checks the account still exists, still has the address the link went to, and isn't staff;
2. calls each purge target's `account/purge` in the order of `purgeTargets`, with `{ userId, email }`. The first failure stops the run: nothing after it is called, the account stays, and the page says which target failed and offers **Try again** (a fresh token). Purges are idempotent, so trying again, or asking for a new link from the account page, finishes the job;
3. deletes the account's other sign-in and deletion links, including links sent to its address before the account existed (which would otherwise create it again);
4. deletes the EmDash user, ends the session in the confirming browser (when it's the deleted account's), and redirects to `/account/deleted`.

**How the user is deleted.** EmDash 1.7 has no API that deletes a user (the admin can only disable one). The package calls `deleteUser(id)` on EmDash's own auth adapter (`@emdash-cms/auth`, the same adapter it creates accounts with), which deletes the `users` row and nothing else. The database then does the rest, through EmDash's foreign keys: passkeys, sign-in and invite tokens, OAuth accounts, API and OAuth tokens (so the reader's bearer tokens stop working), authorization codes and edit locks are deleted with it; comments, bylines and editorial notes keep their row but lose the link to the user. Other sessions of the account stop signing anyone in at once, because EmDash finds no user for them.

**What stays.**
- **Comments.** They can't be deleted through the plugin API. They stay under the name and address given when posting, unlinked from the account; the pages say so and suggest contacting the site. Admins can delete them in the comments inbox.
- **Patreon.** `emdash-payments` cancels live Stripe subscriptions in its own purge (when it's a target, the pages say so), but Patreon memberships are managed on Patreon: the pages tell readers to cancel there.
- **Rate-limit counters** (salted hashes, no address or account) expire on their own and are pruned.

Staff accounts (Contributor and above) can export their data but can't delete themselves here: the account page doesn't offer it, and both steps refuse.

### Purge targets

A purge target is a plugin that keeps data about readers. List its plugin ID in `purgeTargets`, in the order deletion should run. **Targets whose purge has effects outside the site that can't be undone go last**: `mm-payments` cancels the reader's Stripe subscriptions. The run stops at the first failure and nothing is rolled back, so with payments listed before a target that then fails, the reader keeps their account, still signed in, but has lost their paid membership until they try again; listed last, it runs only once everything else has succeeded. The recommended order is `["mm-bookmarks", "mm-notify", "mm-payments"]`.

A target must implement two **hub-only** routes (`permission: "plugins:manage"`): the package calls them in-process, which doesn't check permissions, while readers can't call them over HTTP.

```
POST account/export  { userId: string, email?: string | null }
  → { ok: true, data: <JSON-serialisable, no secrets or provider tokens> }
POST account/purge   { userId: string, email?: string | null }
  → { ok: true, deleted: { <collection>: <count>, … } }   or   { ok: false, error: "<code>" }
```

- `email`, when given, is lowercase and proven: always on deletion (the reader followed the emailed link), and on export only when the account's address is verified (true for accounts this package creates).
- Both must be idempotent: a second purge succeeds with zero counts.
- A purge that runs out of its own budget answers `{ ok: false, error: "incomplete" }`; the package calls it again, up to 20 times. Other `ok: false` codes stop the run and are shown to the reader (`stripe-error` gets its own wording).
- The older answer `{ deleted: <number> }` (no `ok`, as `emdash-notify` 0.2 answered) counts as success. Any other answer, a thrown error, or a missing plugin or route counts as a failure; on export they're listed as such. When you remove a target plugin from the site, delete its data first, then remove it from `purgeTargets`.

`emdash-bookmarks`, `emdash-payments` and `emdash-notify` (from 0.3) implement both routes.

## The reader guard

`readerGuard()` answers `403` to any signed-in caller below Contributor, by session or bearer token, on:

| Path | Why |
|---|---|
| `/_emdash/api/media*` | Subscribers hold `media:read`, which lists the whole media library, images of unpublished entries included. |
| `/_emdash/api/mcp*` | A reader can mint a bearer token (OAuth device flow) and use MCP with it. |
| `/_emdash/admin*` | Readers have nothing to do in the admin. |

Media files (`/_emdash/api/media/file/…`) stay open, as they are to everyone: pages embed them, and a file is reachable only by its key. The content API stays open too, because it returns only published entries; keep anything readers shouldn't see unpublished (as `emdash-releases` does). Paths are matched case-insensitively, after decoding, and under a base path.

Options: `minRole` (default 20, Contributor) and `extraPaths` (more prefixes to block for readers).

## Routes

| Route | Access | Purpose |
|---|---|---|
| `POST /_emdash/api/auth/readers/send` | Public, same origin | `{ email, next?, "cf-turnstile-response"? }` as a form (redirects) or JSON. Answers `{ success, message }` for every address; `400 INVALID_EMAIL`, `403 SIGN_IN_OFF`, `503 SIGN_IN_UNAVAILABLE`, `400 TURNSTILE_FAILED`, `429 SITE_RATE_LIMITED` or `429 RATE_LIMITED` (both with `Retry-After`), or `503 EMAIL_NOT_CONFIGURED`. |
| `POST /_emdash/api/auth/readers/verify` | Public, same origin | `{ token, name? }`: signs in; `name` is the display name of an account the link creates (ignored for existing accounts). Checked before the link is used up, so it still works afterwards: `400 NAME_TOO_LONG`, `NAME_INVALID_CHARACTERS` or `NAME_LOOKS_LIKE_EMAIL`, `403 SIGN_IN_OFF` and `503 SIGN_IN_UNAVAILABLE` (a form post goes back to the confirm page). Then `400 INVALID_TOKEN`, `410 TOKEN_EXPIRED`, `403 SIGNUP_CLOSED`, `403 STAFF_SIGN_IN` or `403 ACCOUNT_DISABLED`. |
| `POST /_emdash/api/plugins/mm-readers/settings` | Hub-only | The settings, without the Turnstile secret. Also schedules the plugin's `prune` cron task if it's missing. |
| `POST /_emdash/api/plugins/mm-readers/turnstile/verify` | Hub-only | `{ token, remoteIp? }` → `{ ok, codes }`. |

Form posts get a `303` to the next page, or back to `/sign-in?error=<code>`, which explains the code. Hub-only routes need `plugins:manage`; the sign-in routes call them in-process.

## Data and limits

- **Users** are EmDash users (role 10). The display name is the user's `name`, written through EmDash's auth adapter (`createUser` at sign-up, `updateUser` on the account page). The package stores no profile data of its own.
- **Storage** (auth-provider storage, namespace `auth:readers`): sign-in and deletion tokens, rate-limit windows and a random per-site salt. A token's document holds the token's hash (its ID), the account ID (or none, for a link that creates the account), a keyed hash of the address it went to, where to go next and its 15-minute expiry. Only a link that creates an account keeps the address itself, which it needs to create the account.
- **Deleting an account** deletes all its tokens: by account ID, and by the address hash, which also catches new-account links sent before the account existed. Nothing in the provider's storage names the account afterwards (rate-limit windows hold only salted hashes).
- **Pruning.** Expired tokens and rate-limit windows are deleted after every sign-in, on 5% of sends, and hourly by the settings plugin's `prune` cron task (scheduled when the plugin is activated, or by its settings route on sites that had the plugin before). So an unused link's document lasts about an hour past its expiry at most, as long as the plugin is enabled.
- **EmDash tables read directly:** `users.last_login_at` (written at sign-in, read for the export) and `_emdash_comments` (the reader's comments, for the export and the deletion page), since EmDash has no API for either.
- **Rate limits** for sending links: 3 per address per 15 minutes, 20 per client network per hour, and the site-wide `signInEmailsPerHour` cap (100 by default). The first two are counted under salted hashes (no address or IP is stored). A `+tag` doesn't make a new address for the count (`me+1@example.org` counts as `me@example.org`; the email still goes to the exact address). An IPv6 client counts as its /64 network, as in EmDash core. The client IP comes from Cloudflare's headers on Cloudflare, or from the headers in EmDash's `trustedProxyHeaders` (or `EMDASH_TRUSTED_PROXY_HEADERS`) behind your own proxy. **With neither** (a Node site that isn't told which proxy header to trust), there's no per-client limit: only the per-address limit and the site-wide cap stop a script from making the site send sign-in emails to made-up addresses, and a script can use the cap up for everyone for the rest of the hour. Set `EMDASH_TRUSTED_PROXY_HEADERS` behind a proxy. Per account: 5 exports an hour, 3 deletion emails per 15 minutes and 10 display-name changes an hour, counted under salted hashes of the account ID.
- **Turnstile** calls `challenges.cloudflare.com` (capability `network:request`).

## License

MIT
