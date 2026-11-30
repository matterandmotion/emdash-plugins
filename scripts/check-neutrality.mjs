#!/usr/bin/env node
// Fails when a package in this repo assumes a particular kind of site.
//
// Packages here must work on any EmDash site, so their code, docs, manifests and
// tests must not mention a vertical or depend on a site kit. Schema.org type names
// (e.g. ComicSeries) are allowed because emdash-series offers them as one profile
// among several; anything else needs an explicit `neutrality-allow` comment on the
// same line, which reviewers should question.

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const scanRoots = ["packages"];
const skipDirs = new Set(["node_modules", "dist", ".astro", ".wrangler", "coverage"]);
const textExtensions = /\.(?:[cm]?[jt]sx?|astro|json|jsonc|md|mdx|ya?ml|css|html|txt)$/;

/** Words that tie a package to one vertical. Matched case-insensitively. */
const banned = /\b(?:web)?comics?\b|\bmanga\b|\bwebtoons?\b|\btoocheke\b|\btapas\b|webcomic/i;
/** Exact schema.org type names that may appear. */
const allowedTokens = /\bComic(?:Series|Issue|Story|CoverArt)\b/g;
/** Packages that belong to site kits and must never be dependencies here. */
const bannedDependencies = /^@matterandmotion\/emdash-(?:comics|webcomic-cli)$/;

const problems = [];

async function walk(dir) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (skipDirs.has(entry.name)) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await walk(path);
		else if (textExtensions.test(entry.name)) await scanFile(path);
	}
}

async function scanFile(path) {
	const text = await readFile(path, "utf8");
	const rel = relative(root, path);
	text.split("\n").forEach((line, i) => {
		if (line.includes("neutrality-allow")) return;
		const cleaned = line.replace(allowedTokens, "");
		const match = cleaned.match(banned);
		if (match) problems.push(`${rel}:${i + 1}: mentions "${match[0]}"`);
	});
	if (path.endsWith("package.json")) {
		const pkg = JSON.parse(text);
		for (const field of [
			"dependencies",
			"devDependencies",
			"peerDependencies",
			"optionalDependencies",
		]) {
			for (const name of Object.keys(pkg[field] ?? {})) {
				if (bannedDependencies.test(name))
					problems.push(`${rel}: depends on site-kit package ${name}`);
			}
		}
	}
}

for (const dir of scanRoots) {
	await walk(join(root, dir)).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
}

if (problems.length > 0) {
	console.error("Neutrality check failed. Packages in this repo must not assume a kind of site:\n");
	for (const problem of problems) console.error(`  ${problem}`);
	process.exit(1);
}
console.log("Neutrality check passed.");
