#!/usr/bin/env node
// Leak suite for the demo site: can anyone without access read unpublished
// entries (early access, members-only and plain drafts, scheduled posts,
// unpublished edits) or their images through any read surface? Runs on the
// site's Node build, so CI needs no dev server, dev bypass or email.
//
//   pnpm smoke                                   # builds the site (EMDASH_DATA_DIR=.smoke)
//   node e2e/leak-suite.mjs --start              # own server on port 4932, fresh database
//   node e2e/leak-suite.mjs --start --json leaks.json
//   node e2e/leak-suite.mjs --remote --base https://<site> --fixture leak-fixture.json
//
// The runner (leak-lib.mjs) and the probes (leak-probe.mjs) are shared with
// emdash-webcomic-kit; this file holds the demo site's pages and content.
// See e2e/README.md.
import { block, DAY, pngBytes, runLeakSuite, upload } from "./leak-lib.mjs";

const SERIES = "the-long-road"; // seed: 7 days of early access, tier "supporter"

/** Text canaries are letters and digits only, so search probes can use them. */
const searchable = (text) => /^[A-Za-z0-9]{6,}$/.test(text);

/**
 * Unpublished content, each piece with its own canaries:
 * - posts: a scheduled post and a draft (featured image, category and tag,
 *   a menu item pointing at the scheduled one);
 * - episodes in The Long Road: early access open now (out in 3 days), early
 *   access not open yet (out in 10 days), a members-only draft, and a
 *   published episode with an unpublished edit (new text and image).
 */
async function createFixtures({ base, admin, api, stamp }) {
	const canaries = [];
	const media = [];
	const entries = [];
	const canary = (group, kind) => {
		const value = `LK${group.toUpperCase()}${kind}${stamp}`;
		canaries.push({ value, group });
		return value;
	};
	const image = async (group) => {
		const filename = `lk-${group}-file-${stamp.toLowerCase()}.png`;
		canaries.push({ value: filename, group });
		const alt = canary(group, "ALT");
		const item = await upload(base, admin, { bytes: pngBytes(`${group}-${stamp}`), filename, alt });
		media.push({ ...item, group });
		return { item, alt };
	};
	const imageField = ({ item, alt }) => ({
		id: item.id,
		provider: "local",
		src: item.url,
		filename: item.filename,
		mimeType: item.mimeType,
		width: item.width,
		height: item.height,
		alt,
		meta: { storageKey: item.storageKey },
	});
	const imageBlock = ({ item, alt }) => ({
		_type: "image",
		_key: `i${item.id.slice(-6)}`,
		asset: { _ref: item.id, url: item.url },
		alt,
		width: item.width,
		height: item.height,
	});
	const create = async (collection, group, data) => {
		const slug = `lk-${group}-${stamp.toLowerCase()}`;
		const { item } = await api("POST", `content/${collection}`, { slug, data });
		const entry = { collection, id: item.id, slug: item.slug, series: data.series ?? null, group };
		entries.push(entry);
		return entry;
	};
	const at = (days) => new Date(Date.now() + days * DAY).toISOString();

	// Posts.
	const scheduledPost = await create("posts", "scheduled", {
		title: `Scheduled ${canary("scheduled", "TITLE")}`,
		excerpt: `Excerpt ${canary("scheduled", "EXCERPT")}`,
		content: [block(`Body ${canary("scheduled", "BODY")}`)],
		featured_image: imageField(await image("scheduled")),
	});
	await api("POST", `content/posts/${scheduledPost.id}/schedule`, { scheduledAt: at(30) });
	const draftPost = await create("posts", "draft", {
		title: `Draft ${canary("draft", "TITLE")}`,
		excerpt: `Excerpt ${canary("draft", "EXCERPT")}`,
		content: [block(`Body ${canary("draft", "BODY")}`)],
		featured_image: imageField(await image("draft")),
	});
	for (const [taxonomy, slug] of [
		["category", "development"],
		["tag", "opinion"],
	]) {
		const { terms } = await api("GET", `taxonomies/${taxonomy}/terms`);
		const term = terms.find((t) => t.slug === slug);
		for (const post of [scheduledPost, draftPost])
			await api("POST", `content/posts/${post.id}/terms/${taxonomy}`, { termIds: [term.id] });
	}

	// Episodes (emdash-releases opens the early-access windows).
	const episode = async (group, number, extra = {}) =>
		create("episodes", group, {
			title: `Episode ${canary(group, "TITLE")}`,
			series: SERIES,
			number,
			content: [block(`Body ${canary(group, "BODY")}`), imageBlock(await image(group))],
			...extra,
		});
	const early = await episode("early", 901);
	await api("POST", `content/episodes/${early.id}/schedule`, { scheduledAt: at(3) });
	const later = await episode("later", 902);
	await api("POST", `content/episodes/${later.id}/schedule`, { scheduledAt: at(10) });
	const members = await episode("members", 903, { members_only: true });

	// Menu items pointing at unpublished entries (EmDash leaves them out for readers).
	for (const [entry, group] of [
		[scheduledPost, "scheduled"],
		[members, "members"],
	])
		await api("POST", "menus/primary/items", {
			type: "post",
			label: `Menu ${canary(group, "MENU")}`,
			referenceCollection: entry.collection,
			referenceId: entry.id,
		});

	// A published episode with an unpublished edit.
	const published = {
		title: `PUBTITLE${stamp}`,
		body: `PUBBODY${stamp}`,
	};
	const pending = await create("episodes", "pending", {
		title: `Published ${published.title}`,
		series: SERIES,
		number: 900,
		content: [block(`Body ${published.body}`)],
	});
	await api("POST", `content/episodes/${pending.id}/publish`, {});
	await api("PUT", `content/episodes/${pending.id}`, {
		data: {
			title: `Published ${published.title} ${canary("pending", "TITLE")}`,
			content: [
				block(`Body ${published.body} ${canary("pending", "BODY")}`),
				imageBlock(await image("pending")),
			],
		},
	});

	for (const entry of entries) {
		const { item } = await api("GET", `content/${entry.collection}/${entry.id}`);
		entry.revisionId = item.draftRevisionId ?? null;
	}
	return {
		entries,
		media,
		canaries,
		published: { ...pending, texts: [published.title, published.body] },
	};
}

await runLeakSuite({
	name: "emdash-plugins demo site",
	siteDir: new URL("../fixtures/demo-site/", import.meta.url).pathname,
	port: 4932,
	setup: { title: "Demo", tagline: "Leak suite" },
	tier: "supporter",
	collections: ["posts", "episodes", "pages"],
	taxonomies: [
		{ name: "category", terms: ["development"] },
		{ name: "tag", terms: ["opinion"] },
	],
	menus: ["primary"],
	/** Collections whose public pages honour preview links. */
	previewCollections: ["posts"],
	/** Where an entry would show if it were published. */
	pagePaths: (e) =>
		["posts", "episodes"].includes(e.collection)
			? [`/${e.collection}/${e.slug}`, ...(e.id ? [`/${e.collection}/${e.id}`] : [])]
			: [],
	earlyPath: (e) => `/early/${e.slug}`,
	earlyIndexes: ["/early"],
	/** Listings, feeds, search pages and personal pages, as `[surface, path]`. */
	sitePaths: (texts) => [
		["listing", "/"],
		["listing", "/posts"],
		["listing", "/episodes"],
		["listing", "/category/development"],
		["listing", "/tag/opinion"],
		["listing", "/library"],
		["listing", "/support"],
		["listing", "/account"],
		["feed", "/rss.xml"],
		["feed", "/episodes/feed.xml"],
		["feed", "/episodes/feed.json"],
		...texts
			.filter(searchable)
			.slice(0, 8)
			.map((text) => ["search-page", `/search?q=${text}`]),
	],
	/** Public pages for the route-cache check (supporter first, then anonymous). */
	cachePaths: ["/", "/posts", "/episodes", "/rss.xml", "/episodes/feed.xml", "/sitemap.xml"],
	/** Private supporter feeds (emdash-payments feed tokens): skipped while they answer 404. */
	supporterFeeds: [
		{
			path: "/feed/supporters.xml",
			tokenRoute: "/_emdash/api/plugins/mm-payments/feeds/token",
		},
	],
	createFixtures,
});
