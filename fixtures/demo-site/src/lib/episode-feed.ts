// The episodes feed, built with emdash-feeds. Served as RSS (/episodes/feed.xml)
// and JSON Feed (/episodes/feed.json) from the same data.
import type { Feed, FeedFormat } from "@matterandmotion/emdash-feeds";
import { feedResponse } from "@matterandmotion/emdash-feeds";
import { getEmDashCollection, getSiteSettings } from "emdash";
import { getSiteLocale } from "../utils/locale";
import { resolveBlogSiteIdentity } from "../utils/site-identity";

interface Episode {
	slug: string;
	title: string;
	series: string;
	number: number;
	publishedAt?: Date | string | null;
}

const FEED_PATHS: Record<FeedFormat, string> = {
	rss: "/episodes/feed.xml",
	atom: "/episodes/feed.atom",
	json: "/episodes/feed.json",
};

export async function episodeFeedResponse(siteUrl: string, format: FeedFormat) {
	const { siteTitle } = resolveBlogSiteIdentity(await getSiteSettings());
	const { entries } = await getEmDashCollection("episodes", {
		orderBy: { published_at: "desc" },
		limit: 20,
	});
	const feed: Feed = {
		title: `Episodes — ${siteTitle}`,
		siteUrl,
		feedUrl: FEED_PATHS[format],
		description: "Every new episode, newest first.",
		language: getSiteLocale() ?? "en",
		items: entries.flatMap(({ data }) => {
			const episode = data as Episode;
			if (!episode.publishedAt) return [];
			return [
				{
					url: `/episodes/${episode.slug}`,
					title: episode.title,
					published: episode.publishedAt,
					summary: `Episode ${episode.number} of ${episode.series}.`,
					categories: [episode.series],
				},
			];
		}),
	};
	return feedResponse(feed, format);
}
