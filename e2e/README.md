# Leak suite

`leak-probe.mjs` checks whether an identity can reach unpublished entries through any read surface. An identity is an anonymous visitor, a reader's session cookie or a bearer token. Unpublished entries are scheduled early-access entries and members-only drafts.

**What it probes:**
- the content REST API: lists by status, single entries, revisions, previews and trash;
- search;
- MCP;
- the media API;
- sitemaps and feeds;
- public page routes.

A probe counts as a leak when the response is 2xx and its body or `Location` header contains a canary: a unique string or ID that belongs only to the unpublished entries.

```
node e2e/leak-probe.mjs --base http://127.0.0.1:4931 --label anonymous \
  --canary LEAKCANARY123 --entry episodes:<id>:<slug> --media <mediaId>:<storageKey> \
  --page "/episodes/{slug}" --path /rss.xml
```

Pass `--cookie "astro-session=…"` or `--bearer <token>` to probe as a signed-in reader.

**Exit codes:** 0 means no leaks, 1 means at least one leak, 2 means the probe itself failed.

**Status.** The probe started in phase 0's verification spikes. Against EmDash 1.6.0 with the planned reader guard in place, it found no leaks for anonymous visitors or readers. It runs in CI once `emdash-readers` can create reader sessions on the demo site (phase 2).
