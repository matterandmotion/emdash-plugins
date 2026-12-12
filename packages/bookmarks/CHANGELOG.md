# @matterandmotion/emdash-bookmarks

## 0.1.0

### Minor Changes

- de6d571: First release. Signed-in readers can bookmark entries, pick up where they left off in each series ("continue reading") and follow a series or a whole collection; visitors who aren't signed in keep the same things in their browser, and they move into the account when they sign in. Only published entries can be saved, so nothing scheduled or unpublished shows up through it. The browser module works on cached pages, the `/astro` helpers build a reader's library page, and the reader's data is included in account export and deletion through `emdash-readers`. Each reader can keep 500 bookmarks, progress in 100 series and 100 follows by default (settings). Works on EmDash 1.6 and later, in-process or sandboxed.
