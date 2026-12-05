// A supporter's private feed: what they can read early (emdash-releases),
// for feed readers, which can't sign in. The URL carries the reader's token
// from emdash-payments (`?token=…`, shown on /account/membership); the
// plugin checks it and the reader's tier live on every request. A missing,
// unknown, rotated or revoked token, or a lapsed membership, gets the same
// 404. Never cached: no route cache rule, and `private, no-store`.
import { feedResponse } from "@matterandmotion/emdash-feeds";
import {
	feedTokenFrom,
	privateFeedHeaders,
	verifyFeedToken,
} from "@matterandmotion/emdash-payments/astro";
import { listEarlyAccess } from "@matterandmotion/emdash-releases/astro";
import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = async (context) => {
	const headers = privateFeedHeaders();
	const token = feedTokenFrom(context.url);
	const access = await verifyFeedToken(context, token);
	if (!access || !token) {
		return new Response("Not found", {
			status: 404,
			headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
		});
	}
	const now = new Date().toISOString();
	// listEarlyAccess() gives titles and slugs only for entries canRead allows.
	const entries = await listEarlyAccess(context, {
		collection: "episodes",
		canRead: access.canRead,
	});
	const readable = entries.flatMap((entry) =>
		entry.state === "open" && entry.slug ? [{ ...entry, slug: entry.slug }] : [],
	);
	const siteUrl = (context.site ?? new URL(context.url.origin)).href;
	return feedResponse(
		{
			title: "Early access for supporters",
			siteUrl,
			feedUrl: `${context.url.pathname}?token=${encodeURIComponent(token)}`,
			description: "Episodes supporters can read before everyone else.",
			items: readable.map((entry) => ({
				url: `/early/${entry.slug}`,
				title: entry.title ?? entry.slug ?? "Episode",
				// When it opened to supporters (a members-only episode: when it was marked), so
				// items don't look new on every poll.
				published: entry.openAt ?? entry.earlyAccessAt ?? now,
				summary:
					entry.kind === "members"
						? "For supporters only."
						: `Early access. Public on ${entry.releaseAt?.slice(0, 10) ?? "a later date"}.`,
			})),
		},
		"rss",
		{ cacheControl: headers["Cache-Control"], headers },
	);
};
