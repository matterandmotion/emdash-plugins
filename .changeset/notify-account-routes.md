---
"@matterandmotion/emdash-notify": minor
---

Adds a hub-only `account/export` route (`{ email }` → the address's subscriptions, without link tokens) and changes the answer of `account/purge`: it now returns `{ ok: true, deleted: { subscriptions: <n> } }` instead of `{ deleted: <n> }`. Code that reads the old `deleted` number needs updating. Both routes accept `{ email }` or `{ userId, email }`, the shape `emdash-readers` uses for account export and deletion. Finished notices also no longer keep the last address they emailed.
