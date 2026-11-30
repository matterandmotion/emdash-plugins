# @matterandmotion/emdash-plugin-toolkit

Helpers for writing [EmDash CMS](https://github.com/emdash-cms/emdash) plugins. Every piece works the same in sandboxed plugins (workerd), in-process plugins and Node. The package has no dependencies and no `node:*` imports, and it is tree-shakeable.

> **Status: pre-release (0.x).** The API may change between minor versions.

```
pnpm add @matterandmotion/emdash-plugin-toolkit
```

## What's inside

### Contract checks

Plugins don't own a site's schema, so they check that the fields they're configured to use actually exist. Call this from `plugin:activate` and from your setup page.

```ts
import { checkContract, describeProblem } from "@matterandmotion/emdash-plugin-toolkit";

const report = await checkContract(ctx.schema, [
	{
		collection: settings.collection,
		fields: [
			{ field: "series", type: "string", indexed: true, purpose: "grouping entries" },
			{ field: "number", type: "integer", indexed: true },
		],
	},
]);
if (!report.ok) ctx.log.warn("Setup incomplete", report.problems.map(describeProblem));
```

### Idempotency and counters

These work with `ctx.storage.<collection>` and `ctx.kv`.

```ts
import { bumpCounterTo, incrementCounter, once } from "@matterandmotion/emdash-plugin-toolkit";

if (!(await once(ctx.storage.events, `stripe_${event.id}`, { receivedAt: Date.now() }))) return; // already handled
const next = await incrementCounter(ctx.storage.counters, `series_${slug}`); // atomic, creates on first use
await bumpCounterTo(ctx.storage.counters, `series_${slug}`, importedNumber); // never lowers
```

### Typed storage and rate limits

```ts
import { pruneExpired, typedStore, withinLimit } from "@matterandmotion/emdash-plugin-toolkit";

const subscribers = typedStore<Subscriber>(ctx.storage.subscribers); // typed get/put/query/updateIf
const limits = typedStore<LimitDoc>(ctx.storage.limits); // declare with "indexes": ["expiresAt"]
if (!(await withinLimit(limits, `ip:${hashedIp}`, 10))) return { ok: false, error: "rate-limited" };
await pruneExpired(limits); // from a cron task: deletes expired windows, 100 at a time
```

`withinLimit` counts fixed windows (an hour by default, `windowMs` to change it) with an atomic `updateIf`. Hash identifying keys such as IP addresses before passing them in.

### Crypto

The helpers live at `@matterandmotion/emdash-plugin-toolkit/crypto`:
- `hmacSha256` and `sha256`, which use WebCrypto.
- `md5` and `hmacMd5`, in pure JS. WebCrypto in Node has no MD5, and sandboxed bundles can't use `node:crypto`. Patreon still signs its webhooks with HMAC-MD5.
- `timingSafeEqual` and `timingSafeEqualStrings`, which compare in constant time and work everywhere.
- `toHex`, `fromHex`, `toBase32` and `utf8`.

```ts
import { hmacSha256, timingSafeEqualStrings, toHex } from "@matterandmotion/emdash-plugin-toolkit/crypto";

const expected = toHex(await hmacSha256(secret, `${timestamp}.${rawBody}`));
if (!timingSafeEqualStrings(expected, signature)) throw new Error("bad signature");
```

### Plugin IDs

`registryPluginId(publisherDid, slug)` computes the `r_…` ID that EmDash gives a plugin installed from the registry. The ID is the same on every site. `pluginRoutePath(id, route)` builds `/_emdash/api/plugins/<id>/<route>`.

### Hook helpers

- `guardAfterHook(name, handler)` logs failures instead of throwing them. That keeps a failure from stopping other plugins' after-hooks.
- `TimeBudget` lets batch loops stop well before the 5 s hook timeout.
- `rejectSave(reason)` is what a `content:beforeSave` hook returns to refuse a save with a message the editor sees. It works sandboxed and in-process, but only while the hook's `errorPolicy` is `"abort"` (the default): with `"continue"` EmDash drops the rejection. The hook's event holds only field data, with no slug, so rules about slugs belong in `content:beforePublish`.

### Schema migration planning

`planMigration(desired, liveCollections)` compares the collections and fields that packages declare against a live site's schema. It returns the steps to apply through EmDash's schema REST API. It only ever adds things or turns on `indexed`/`searchable`, and it reports type mismatches without changing anything.

## License

MIT
