# @matterandmotion/emdash-readers

Reader accounts for any [EmDash CMS](https://github.com/emdash-cms/emdash) site. Readers sign in with a link sent to their email address; the first link creates their account. Accounts are ordinary EmDash users with the **Subscriber** role, so comments, `Astro.locals.user` and private plugin routes work for them as they do for anyone. A guard keeps readers out of the admin, the media library API and MCP.

> **Status: pre-release (0.x), not on npm yet.** Account export and deletion come next. Options, settings and routes may change between minor versions.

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
3. The email holds a link to `/sign-in?token=…`. Opening it shows a **Sign in** button rather than signing in straight away, so mail scanners that open links don't use the token up.
4. The button signs the reader in, creating their Subscriber account first if the sign-up policy allows it (the policy is checked again at this point). Following the link proves the reader controls the address, so the account's email counts as verified.

Details:
- **Tokens** are 256-bit random strings that work once and expire after 15 minutes. Only their SHA-256 hash is stored, in the provider's own storage, so EmDash's built-in sign-in routes never accept them.
- **Sessions** start with `session.regenerate()` before the user is set, as EmDash's own sign-ins do, so a session ID planted in the browser beforehand doesn't become signed in.
- **Staff accounts** (Contributor and above) and disabled accounts get no link: staff sign in through `/_emdash/admin`.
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

Without the settings plugin, sign-in still works with the options below and no Turnstile.

**Turnstile.** Create a widget in the Cloudflare dashboard for your site's hostname, then paste its site key and secret key into the settings. The plugin keeps the secret: it checks tokens itself, and no route returns the key. For testing, Cloudflare publishes keys that always pass (site key `1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`) or always fail (secret `2x0000000000000000000000000000000AA`).

## Options

`readers({ … })` in `astro.config.mjs`:

| Option | Default | Notes |
|---|---|---|
| `signUp` | `"open"` | The sign-up policy until an admin saves the settings. |
| `allowedDomains` | `[]` | Default allowed domains. |
| `rateLimits` | see below | `{ perEmail: { max, windowSeconds }, perIp: { max, windowSeconds } }`. |
| `afterSignIn` | `/account` | Where readers land after signing in, unless the form carried `next`. |
| `afterSignOut` | `/` | Where readers land after signing out. |
| `layout` | the package's plain layout | A layout component for the pages, relative to the project root. It gets `title` and `description` props and the page in its default slot. |
| `pages` | all `true` | `{ signIn, checkEmail, account, signOut }`: set one to `false` to leave it out. |
| `purgeTargets` | `[]` | Plugin IDs that hold per-reader data, for account export and deletion. Reserved: not used yet. |

## Pages

| Path | What it does |
|---|---|
| `/sign-in` | The email form; with `?token=`, the confirm button; with `?next=/path`, where to go afterwards. Says so when the site has no email provider. |
| `/sign-in/check-email` | Where the form lands: "a sign-in link is on its way". |
| `/account` | Who is signed in, and the sign-out button. Anonymous visitors go to `/sign-in?next=/account`. |
| `/sign-out` | `POST` from the site's own pages signs out (the `Origin` must be the site's). `GET` leads to `/account`. |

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

`SignInForm.astro` takes `state={await getSignInState(Astro)}` the same way.

**Styling.** The markup is plain HTML with `readers-` classes, styled through CSS custom properties you can set on `:root`: `--readers-max-width`, `--readers-padding`, `--readers-gap`, `--readers-radius`, `--readers-border`, `--readers-accent`, `--readers-on-accent`, `--readers-muted`, `--readers-error`, `--readers-notice`, and, in the default layout, `--readers-font`, `--readers-text` and `--readers-background`.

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
| `POST /_emdash/api/auth/readers/send` | Public, same origin | `{ email, next?, "cf-turnstile-response"? }` as a form (redirects) or JSON. Answers `{ success, message }` for every address; `400 INVALID_EMAIL`, `400 TURNSTILE_FAILED`, `429 RATE_LIMITED` (with `Retry-After`) or `503 EMAIL_NOT_CONFIGURED`. |
| `POST /_emdash/api/auth/readers/verify` | Public, same origin | `{ token }`: signs in. `400 INVALID_TOKEN`, `410 TOKEN_EXPIRED`, `403 SIGNUP_CLOSED` or `403 ACCOUNT_DISABLED`. |
| `POST /_emdash/api/plugins/mm-readers/settings` | Hub-only | The settings, without the Turnstile secret. |
| `POST /_emdash/api/plugins/mm-readers/turnstile/verify` | Hub-only | `{ token, remoteIp? }` → `{ ok, codes }`. |

Form posts get a `303` to the next page, or back to `/sign-in?error=<code>`, which explains the code. Hub-only routes need `plugins:manage`; the sign-in routes call them in-process.

## Data and limits

- **Users** are EmDash users (role 10). The package stores no profile data of its own.
- **Storage** (auth-provider storage, namespace `auth:readers`): sign-in tokens (hash, address, account, 15-minute expiry), rate-limit windows and a random salt. Expired tokens and windows are deleted now and then as links are sent.
- **Rate limits** for sending links: 3 per address per 15 minutes and 20 per client network per hour, counted under salted hashes (no address or IP is stored). An IPv6 client counts as its /64 network, as in EmDash core. The client IP comes from Cloudflare's headers on Cloudflare, or from the headers in EmDash's `trustedProxyHeaders` (or `EMDASH_TRUSTED_PROXY_HEADERS`) behind your own proxy; with neither, only the per-address limit applies.
- **Turnstile** calls `challenges.cloudflare.com` (capability `network:request`).

## License

MIT
