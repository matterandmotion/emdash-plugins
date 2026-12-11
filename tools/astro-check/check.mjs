#!/usr/bin/env node
// Type-checks every .astro file in this repo with @astrojs/check, the checker
// behind `astro check`. `pnpm typecheck` runs it, so `pnpm check` and CI do too.
//
// The workspace compiles with TypeScript 7, whose native compiler doesn't ship
// the JavaScript API that Astro's language server is built on (`astro check`
// refuses TypeScript 7), so this private package installs TypeScript 6 for the
// check only. @astrojs/check loads the TypeScript installed next to it, never
// the workspace's.
//
// Each target is one TypeScript project. An Astro project is synced first
// (`astro sync` writes .astro/types.d.ts) and checked with its own tsconfig,
// which covers its .ts files too. Package components aren't part of an Astro
// project, so a tsconfig here gathers them with the packages' compiler options.
// Every .astro file must belong to a target or be listed in `excluded` with a
// reason. Errors fail the check; warnings are printed, hints are not.

import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "@astrojs/check";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");

// The TypeScript @astrojs/check loads (it resolves `typescript` from its own folder).
const checkerTs = createRequire(fileURLToPath(import.meta.resolve("@astrojs/check")))(
	"typescript",
).version;
console.info(`@astrojs/check with TypeScript ${checkerTs}`);

/**
 * `root`: the folder checked, relative to the repo. `tsconfig`: relative to
 * `root` (default: its tsconfig.json). `sync`: run `astro sync` there first.
 */
const targets = [
	{ name: "demo site", root: "fixtures/demo-site", sync: true },
	{ name: "package components", root: "tools/astro-check", tsconfig: "tsconfig.packages.json" },
];

/** .astro files deliberately left unchecked: repo-relative path → reason. */
const excluded = {};

/** The files a tsconfig makes the checker look at, as the language server reads it. */
function rootFiles(tsconfig) {
	const parsed = ts.parseJsonSourceFileConfigFileContent(
		ts.readJsonConfigFile(tsconfig, ts.sys.readFile),
		ts.sys,
		dirname(tsconfig),
		undefined,
		tsconfig,
		undefined,
		[{ extension: "astro", isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
	);
	return parsed.fileNames.map((file) => resolve(file));
}

function astroSync(dir) {
	const astro = createRequire(join(dir, "package.json")).resolve("astro/package.json");
	const result = spawnSync(process.execPath, [join(dirname(astro), "bin/astro.mjs"), "sync"], {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		throw new Error(`astro sync failed in ${relative(repo, dir)}`);
	}
}

let failed = false;

// Coverage: every .astro file (tracked, or new and not ignored) is checked or excluded.
const covered = new Set();
for (const target of targets) {
	const dir = resolve(repo, target.root);
	for (const file of rootFiles(resolve(dir, target.tsconfig ?? "tsconfig.json"))) covered.add(file);
}
const astroFiles = execFileSync(
	"git",
	["ls-files", "--cached", "--others", "--exclude-standard", "--", "*.astro"],
	{ cwd: repo, encoding: "utf8" },
)
	.split("\n")
	.filter(Boolean);
const missing = astroFiles.filter((file) => !covered.has(resolve(repo, file)) && !excluded[file]);
if (missing.length > 0) {
	failed = true;
	console.error(
		`These .astro files aren't checked by any target (add them to one, or to \`excluded\` with a reason):\n${missing.map((file) => `  ${file}`).join("\n")}\n`,
	);
}

for (const target of targets) {
	const dir = resolve(repo, target.root);
	const started = performance.now();
	console.info(`\n== ${target.name} (${target.root})`);
	if (target.sync) astroSync(dir);
	const shouldFail = await check({
		root: dir,
		tsconfig: target.tsconfig,
		watch: false,
		minimumSeverity: "warning",
		minimumFailingSeverity: "error",
	});
	if (shouldFail) failed = true;
	console.info(`(${((performance.now() - started) / 1000).toFixed(1)} s)`);
}

if (failed) {
	console.error("\nastro check failed.");
	process.exitCode = 1;
}
