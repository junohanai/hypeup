import { env } from "@/lib/env.server";
import {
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
    media?: {
      data?: PublicMedia[];
      paging?: { cursors?: { after?: string } };
    };
  };
  error?: { code?: number };
};

const instagram = "https://www.instagram.com";
const publicMediaFields =
  "permalink,media_product_type,media_type,media_url,thumbnail_url,like_count,comments_count,view_count";
const apiPageSize = 50;
const apiBudgetMs = 18_000;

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

  const deadline = Date.now() + apiBudgetMs;
  const fetchPage = async (after: string | null) => {
    const url = new URL(`https://graph.facebook.com/v27.0/${accountId}`);
    const cursor = after ? `.after(${after})` : "";
    const media = `media.limit(${apiPageSize})${cursor}{${publicMediaFields}}`;
    url.searchParams.set(
      "fields",
      `business_discovery.username(${username}){username,followers_count,media_count,${media}}`,
    );
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(
        Math.max(1, Math.min(5_000, deadline - Date.now())),
      ),
    });
    const data = (await response.json()) as GraphDiscovery;
    if (response.ok) return data.business_discovery ?? null;
    if (data.error?.code === 100) return null;
    throw new Error("Instagram Business Discovery is unavailable");
  };
  const profile = await fetchPage(null);
  if (profile?.username?.toLowerCase() !== username) return null;
  const items = new Map<string, DiscoveryItem>();
  const seen = new Set<string>();
  let coverage: DiscoveryResult["coverage"] =
    profile.media_count === 0 ? "complete" : "partial";
  let hasUnrecognizedMedia = false;
  let page = profile.media;
  while (page) {
    for (const media of page.data ?? []) {
      const item = apiItem(media);
      if (item) items.set(item.id, item);
      else hasUnrecognizedMedia = true;
    }
    const after: string | undefined = page.paging?.cursors?.after;
    const reachedTotal =
      profile.media_count !== undefined && items.size >= profile.media_count;
    if (!after || reachedTotal) {
      if (
        !hasUnrecognizedMedia &&
        (reachedTotal || profile.media_count === undefined)
      )
        coverage = "complete";
      break;
    }
    if (
      Date.now() >= deadline ||
      !/^[\w+/=-]{1,4096}$/.test(after) ||
      seen.has(after)
    )
      break;
    seen.add(after);
    const next = await fetchPage(after).catch(() => null);
    page = next?.username?.toLowerCase() === username ? next.media : undefined;
  }
  return {
    source: "api",
    username,
    avatarUrl: null,
    followers: profile.followers_count ?? null,
    following: null,
    mediaCount: profile.media_count ?? null,
    items: [...items.values()],
    reelsUnavailable: false,
    coverage,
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

function browserLookupEnabled() {
  const configured = env("IG_DISCOVERY_BROWSER_ENABLED");
  return configured === undefined
    ? Boolean(env("VERCEL"))
    : configured === "true";
}

async function resolveDiscovery(username: string): Promise<DiscoveryResponse> {
  let apiUnavailable = false;
  let browserError: string | null = null;
  try {
    const profile = await discoverThroughApi(username);
    if (profile) return { ok: true, result: profile };
  } catch {
    apiUnavailable = true;
  }
  if (browserLookupEnabled()) {
    try {
      const { getSignedInDiscoveryConfig, runSignedInDiscovery } =
        await import("./discovery-sandbox.server");
      if (getSignedInDiscoveryConfig()) {
        const outcome = await runSignedInDiscovery("lookup", username);
        if (outcome && "result" in outcome)
          return { ok: true, result: outcome.result };
        if (outcome && "outcome" in outcome && outcome.outcome === "private") {
          return { ok: false, username, error: browserErrors.private };
        }
        browserError =
          outcome?.state === "restricted"
            ? browserErrors.restricted
            : outcome?.state === "ready"
              ? browserErrors.unavailable
              : "Instagram 공개 조회를 지금 진행할 수 없어요. 잠시 후 다시 시도해 주세요.";
      } else {
        const { discoverThroughBrowser, InstagramPageUnavailable } =
          await import("./discovery-browser.server");
        try {
          return { ok: true, result: await discoverThroughBrowser(username) };
        } catch (error) {
          if (!(error instanceof InstagramPageUnavailable)) throw error;
          if (error.status === "private") {
            return { ok: false, username, error: browserErrors.private };
          }
          browserError = browserErrors[error.status];
        }
      }
    } catch (error) {
      console.warn(
        "Instagram public browser lookup unavailable",
        error instanceof Error ? error.name : "unknown",
      );
      browserError =
        "공개 프로필을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.";
    }
  }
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
  return {
    ok: false,
    username,
    error:
      browserError ??
      (apiUnavailable
        ? "Instagram 조회를 완료하지 못했어요. 잠시 후 다시 시도해 주세요."
        : env("IG_DISCOVERY_ACCESS_TOKEN") && env("IG_DISCOVERY_ACCOUNT_ID")
          ? "이 계정의 공개 지표를 가져오지 못했어요."
          : "이 계정의 외부 Instagram 지표를 조회할 수 없어요."),
  };
}

export function discoverInstagram(
  username: string,
): Promise<DiscoveryResponse> {
  const existing = pending.get(username);
  if (existing) return existing;
  if (pending.size >= (browserLookupEnabled() ? 1 : 2)) {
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
