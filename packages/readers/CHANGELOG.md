# @matterandmotion/emdash-readers

## 0.1.1

### Patch Changes

- a92bdde: Report the right plugin version. 0.1.0 told EmDash it was 0.0.0, so the admin's plugin list showed 0.0.0; nothing else used the number.

## 0.1.0

### Minor Changes

- de6d571: First release. Readers get accounts on your site by email: they enter their address, follow the link, confirm with one button, and become EmDash Subscribers, so comments and other plugins' reader features work for them. Sign-up can be open, by invitation, or limited to email domains, with rate limits, a site-wide cap on sign-in emails and optional Cloudflare Turnstile, all set in the admin. The package adds the sign-in, account and sign-out pages (in your own layout if you like), a display name for commenting, a JSON download of the reader's data, and account deletion confirmed by email, which also clears the reader's data from the plugins you list (`purgeTargets`, such as `emdash-bookmarks`, `emdash-notify` and `emdash-payments`). Add `readerGuard()` to `src/middleware.ts` to keep readers out of the admin, the media library API and MCP. Needs EmDash 1.7.0 or later, EmDash's own sign-in (not an external provider such as Cloudflare Access), and an email provider such as EmDash's SMTP settings.
