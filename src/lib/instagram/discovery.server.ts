import { env } from "@/lib/env.server";
import {
  DISCOVERY_LIMIT,
  instagramImageUrl,
  type DiscoveryItem,
  type DiscoveryResponse,
  type DiscoveryResult,
} from "./discovery";

type PublicMedia = {
  id?: string;
  permalink?: string;
  media_product_type?: string;
  like_count?: number;
  comments_count?: number;
  view_count?: number;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
};

type GraphDiscovery = {
  business_discovery?: {
    username?: string;
    followers_count?: number;
    media_count?: number;
    media?: { data?: PublicMedia[] };
  };
  error?: { code?: number };
};

const instagram = "https://www.instagram.com";

function apiItem(media: PublicMedia): DiscoveryItem | null {
  const match =
    /^https:\/\/www\.instagram\.com\/(p|reel)\/([\w-]+)\/?(?:\?[^#]*)?$/.exec(
      media.permalink ?? "",
    );
  if (!match) return null;
  const reel = media.media_product_type === "REELS" || match[1] === "reel";
  return {
    id: match[2],
    url: `${instagram}/${reel ? "reel" : "p"}/${match[2]}/`,
    imageUrl: instagramImageUrl(
      media.thumbnail_url ??
        (media.media_type !== "VIDEO" ? media.media_url : null),
    ),
    kind: reel ? "reel" : "post",
    likes: media.like_count ?? null,
    comments: media.comments_count ?? null,
    views: reel ? (media.view_count ?? null) : null,
  };
}

async function discoverThroughApi(
  username: string,
): Promise<DiscoveryResult | null> {
  const token = env("IG_DISCOVERY_ACCESS_TOKEN");
  const accountId = env("IG_DISCOVERY_ACCOUNT_ID");
  if (!token || !accountId || !/^\d+$/.test(accountId)) return null;

  const url = new URL(`https://graph.facebook.com/v27.0/${accountId}`);
  const media = `media.limit(${DISCOVERY_LIMIT}){permalink,media_product_type,media_type,media_url,thumbnail_url,like_count,comments_count,view_count}`;
  url.searchParams.set(
    "fields",
    `business_discovery.username(${username}){username,followers_count,media_count,${media}}`,
  );
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5_000),
  });
  const data = (await response.json()) as GraphDiscovery;
  if (!response.ok) {
    // Meta rejects a username that is outside Business Discovery's coverage.
    if (data.error?.code === 100) return null;
    throw new Error("Instagram Business Discovery is unavailable");
  }
  const profile = data.business_discovery;
  if (!profile?.username) return null;
  return {
    source: "api",
    username,
    avatarUrl: null,
    followers: profile.followers_count ?? null,
    following: null,
    mediaCount: profile.media_count ?? null,
    items: (profile.media?.data ?? [])
      .map(apiItem)
      .filter((item) => item !== null),
    reelsUnavailable: false,
  };
}

const pending = new Map<string, Promise<DiscoveryResponse>>();
const browserErrors = {
  private: "비공개 계정이라 게시물과 릴스 지표를 볼 수 없어요.",
  restricted:
    "Instagram이 이 페이지를 공개 브라우저에 표시하지 않았어요. Instagram에서 직접 열어보세요.",
  unavailable:
    "공개 프로필 지표를 찾지 못했어요. 아이디와 계정 상태를 확인해 주세요.",
};

async function resolveDiscovery(username: string): Promise<DiscoveryResponse> {
  try {
    const { discoverPublishedLensProfile } =
      await import("./discovery-lens.server");
    const published = await discoverPublishedLensProfile(username);
    if (published) return { ok: true, result: published };
  } catch (error) {
    console.error(
      "Public creator lookup failed",
      error instanceof Error ? error.message : "unknown error",
    );
  }
  let profile: DiscoveryResult | null;
  try {
    profile = await discoverThroughApi(username);
  } catch {
    return {
      ok: false,
      username,
      error: "Instagram 조회를 완료하지 못했어요. 잠시 후 다시 시도해 주세요.",
    };
  }
  if (profile) return { ok: true, result: profile };

  if (env("IG_DISCOVERY_BROWSER_ENABLED") !== "true") {
    return {
      ok: false,
      username,
      error:
        env("IG_DISCOVERY_ACCESS_TOKEN") && env("IG_DISCOVERY_ACCOUNT_ID")
          ? "이 계정의 공개 지표를 가져오지 못했어요."
          : "Lens 공개 프로필에서 이 Instagram 계정을 찾지 못했어요.",
    };
  }
  const { discoverThroughBrowser, InstagramPageUnavailable } =
    await import("./discovery-browser.server");
  try {
    return { ok: true, result: await discoverThroughBrowser(username) };
  } catch (error) {
    return {
      ok: false,
      username,
      error:
        error instanceof InstagramPageUnavailable
          ? browserErrors[error.status]
          : "공개 프로필을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.",
    };
  }
}

export function discoverInstagram(
  username: string,
): Promise<DiscoveryResponse> {
  const existing = pending.get(username);
  if (existing) return existing;
  if (pending.size >= 2) {
    return Promise.resolve({
      ok: false,
      username,
      error: "다른 조회가 진행 중이에요. 잠시 후 다시 시도해 주세요.",
    });
  }
  const result = resolveDiscovery(username).finally(() =>
    pending.delete(username),
  );
  pending.set(username, result);
  return result;
}
