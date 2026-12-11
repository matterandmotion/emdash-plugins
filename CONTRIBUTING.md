# Contributing

Thanks for helping. The design and its reasoning are in [docs/architecture.md](docs/architecture.md). Please read the design principles (§3) and conventions (§12) before opening a pull request.

## Setup

You need Node 22.16 or newer and pnpm 11.

```
pnpm install
pnpm check      # lint, neutrality check, typecheck and tests
pnpm build
```

`pnpm typecheck` also runs `astro check` on every `.astro` file: the demo site, and the components and pages packages ship as source (`tools/astro-check`). That check uses its own TypeScript 6, because Astro's checker can't use TypeScript 7 yet; everything else uses the workspace's TypeScript 7.

## Ground rules

- **Packages here must work on any EmDash site.** Don't name, document, test or configure anything around one kind of site. `pnpm check:neutral` enforces the obvious cases.
- **Sandbox-safe code.** Plugin code can't import `node:*` and must stay within the sandbox limits (50 ms CPU and 30 bridge calls per invocation, 256 KiB bundles). Use the toolkit's crypto and idempotency helpers.
- **Idempotent handlers.** Hooks and webhooks can run more than once. Use `once()` or storage conditional writes.
- **Changesets.** Any change to a published package needs one: run `pnpm changeset`.

## Formatting

Biome formats and lints TypeScript, JavaScript and JSON (tabs, double quotes, 100 columns). Run `pnpm format` before committing. Markdown is left as written.
