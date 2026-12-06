import { getPublicPageByInstagramHandle } from "@/lib/hypeup/lens-repo";
import { PORTFOLIO_METRIC_LABEL } from "@/lib/hypeup/portfolio-metrics";
import {
  DISCOVERY_LIMIT,
  readUiCount,
  type DiscoveryItem,
  type DiscoveryResult,
} from "./discovery";

function publicImage(value: string | null): string | null {
  if (!value) return null;
  if (value.startsWith("/api/lens/profile-photo?")) return value;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export async function discoverPublishedLensProfile(
  username: string,
): Promise<DiscoveryResult | null> {
  const page = await getPublicPageByInstagramHandle(username);
  if (!page) return null;
  const items = new Map<string, DiscoveryItem>();
  for (const work of page.works) {
    if (items.size >= DISCOVERY_LIMIT) break;
    const post =
      /^https:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(p|reel)\/([\w-]+)\/?(?:\?[^#]*)?$/.exec(
        work.postUrl ?? "",
      );
    if (!post || items.has(post[2])) continue;
    const reel =
      work.mediaType === "REELS" ||
      work.formatLabel === "릴스" ||
      post[1] === "reel";
    const count = (key: keyof typeof PORTFOLIO_METRIC_LABEL) =>
      readUiCount(
        work.stats.find(({ label }) => label === PORTFOLIO_METRIC_LABEL[key])
          ?.value,
      );
    items.set(post[2], {
      id: post[2],
      kind: reel ? "reel" : "post",
      url: `https://www.instagram.com/${reel ? "reel" : "p"}/${post[2]}/`,
      imageUrl: publicImage(work.coverUrl),
      title: work.title,
      likes: count("likes"),
      comments: count("comments"),
      views: count("views"),
    });
  }
  return {
    source: "lens",
    username,
    name: page.displayName,
    avatarUrl: publicImage(page.avatarUrl),
    lensUsername: page.username,
    followers:
      page.channels.find(({ key }) => key === "instagram")?.followers ?? null,
    following: null,
    mediaCount: null,
    items: [...items.values()],
    reelsUnavailable: false,
  };
}
