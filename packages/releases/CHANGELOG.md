# @matterandmotion/emdash-releases

## 0.1.0

### Minor Changes

- de6d571: First release. Supporters can read an entry a few days before it goes public, and members-only entries are never published at all: early-access entries stay scheduled and members-only entries stay drafts, so they never reach listings, feeds, search, the sitemap or the REST API, and your site shows them only to readers you allow, on a page that is never cached (`getEarlyEntry()` and `listEarlyAccess()` from `/astro`, with your own access check, such as `emdash-payments`' `tierCheck()`). Readers without access get one "for supporters" answer whatever the address, so a guessed link can't confirm that an unpublished entry exists. Each series can also have a posting schedule ("Mon, Thu 09:00 Europe/London"), a hiatus with an optional end date and a note, an hourly email when its queue of scheduled entries runs low, and a public status route for a "next chapter" banner; bulk uploads can reserve the next free release times (`slots/reserve`). Add the fields from `/profile` (`releaseProfile()`) to your series and installment collections, and set the series' early-access days and tier in the admin. After installing it on a site that already has scheduled entries, run the `rebuild` route until it returns no `next`. Works on EmDash 1.6 and later, in-process or sandboxed.
