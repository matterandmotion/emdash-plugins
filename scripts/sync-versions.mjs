#!/usr/bin/env node
// Copies each package's version into the source constants that EmDash reads,
// after `changeset version` has bumped package.json. Native plugins report
// their version from code (the descriptor and definePlugin must agree), so it
// can't come from package.json at run time. Tests check the two match.
// (The same script as emdash-webcomic-kit's; add a target for each new native plugin.)
import { readFileSync, writeFileSync } from "node:fs";

const TARGETS = [
	{ manifest: "packages/readers/package.json", source: "packages/readers/src/options.ts" },
];
const CONSTANT = /export const VERSION = "[^"]*";/;

for (const { manifest, source } of TARGETS) {
	const { version } = JSON.parse(readFileSync(manifest, "utf8"));
	const text = readFileSync(source, "utf8");
	if (!CONSTANT.test(text)) throw new Error(`${source} has no VERSION constant`);
	const next = text.replace(CONSTANT, `export const VERSION = "${version}";`);
	if (next !== text) {
		writeFileSync(source, next);
		console.log(`${source}: VERSION = "${version}"`);
	}
}
