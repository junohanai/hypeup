import { randomUUID } from "node:crypto";
import { env } from "@/lib/env.server";
import {
  claimDiscoveryAnalysis,
  readDiscoveryAnalysis,
  readDiscoveryAnalysisConflict,
  releaseDiscoveryAnalysis,
  saveDiscoveryAnalysis,
} from "./discovery-cache.server";
import {
  instagramImageUrl,
  type DiscoveryItem,
  type DiscoveryProgress,
  type DiscoveryProgressListener,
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
  onProgress: DiscoveryProgressListener,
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
  onProgress({ stage: "profile", total: profile.media_count ?? null });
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
    onProgress({
      stage: "collecting",
      total: profile.media_count ?? null,
      found: items.size,
      measured: [...items.values()].filter(
        (item) =>
          item.likes !== null || item.comments !== null || item.views !== null,
      ).length,
    });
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

type PendingSearch = {
  result: Promise<DiscoveryResponse | null>;
  listeners: Set<DiscoveryProgressListener>;
  latest?: DiscoveryProgress;
};
const pending = new Map<string, PendingSearch>();
const stageOrder = { connecting: 0, profile: 1, collecting: 2, summarizing: 3 };
const browserErrors = {
  private: "비공개 계정이라 게시물과 릴스 지표를 볼 수 없어요.",
  restricted:
    "이 프로필을 지금 조회할 수 없어요. Instagram에서 직접 확인해 주세요.",
  unavailable:
    "프로필 지표를 찾지 못했어요. 아이디와 계정 상태를 확인해 주세요.",
};

function browserLookupEnabled() {
  const configured = env("IG_DISCOVERY_BROWSER_ENABLED");
  return configured === undefined
    ? Boolean(env("VERCEL"))
    : configured === "true";
}

async function resolveDiscovery(
  username: string,
  onProgress: DiscoveryProgressListener,
  extended: boolean,
): Promise<DiscoveryResponse> {
  let apiUnavailable = false;
  let browserError: string | null = null;
  let browserReason: "busy" | "restricted" | undefined;
  try {
    const profile = await discoverThroughApi(username, onProgress);
    if (profile) return { ok: true, result: profile };
  } catch {
    apiUnavailable = true;
  }
  if (browserLookupEnabled()) {
    try {
      const { getSignedInDiscoveryConfig, runSignedInDiscovery } =
        await import("./discovery-sandbox.server");
      if (getSignedInDiscoveryConfig()) {
        const outcome = await runSignedInDiscovery(
          "lookup",
          username,
          extended ? onProgress : undefined,
        );
        if (outcome && "result" in outcome)
          return { ok: true, result: outcome.result };
        if (outcome && "outcome" in outcome && outcome.outcome === "private") {
          return {
            ok: false,
            username,
            error: browserErrors.private,
            reason: "private",
          };
        }
        if (outcome?.state === "busy" || outcome?.state === "restricted") {
          browserReason = outcome.state;
        }
        browserError =
          outcome?.state === "restricted"
            ? browserErrors.restricted
            : outcome?.state === "ready"
              ? browserErrors.unavailable
              : "지금은 Instagram 지표를 불러올 수 없어요. 잠시 후 다시 시도해 주세요.";
      } else {
        const { discoverThroughBrowser, InstagramPageUnavailable } =
          await import("./discovery-browser.server");
        try {
          return {
            ok: true,
            result: await discoverThroughBrowser(username, onProgress),
          };
        } catch (error) {
          if (!(error instanceof InstagramPageUnavailable)) throw error;
          if (error.status === "private") {
            return {
              ok: false,
              username,
              error: browserErrors.private,
              reason: "private",
            };
          }
          if (error.status === "restricted") browserReason = "restricted";
          browserError = browserErrors[error.status];
        }
      }
    } catch (error) {
      console.warn(
        "Instagram public browser lookup unavailable",
        error instanceof Error ? error.name : "unknown",
      );
      browserError = "프로필을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.";
    }
  }
  try {
    const { discoverPublishedLensProfile } =
      await import("./discovery-lens.server");
    const published = await discoverPublishedLensProfile(username);
    if (published) {
      onProgress({ stage: "profile" });
      return { ok: true, result: published };
    }
  } catch (error) {
    console.error(
      "Public creator lookup failed",
      error instanceof Error ? error.message : "unknown error",
    );
  }
  if (browserReason === "busy") return busySearch(username);
  if (browserReason === "restricted") {
    return {
      ok: false,
      username,
      error: browserErrors.restricted,
      reason: "restricted",
    };
  }
  return {
    ok: false,
    username,
    error:
      browserError ??
      (apiUnavailable
        ? "Instagram 조회를 완료하지 못했어요. 잠시 후 다시 시도해 주세요."
        : env("IG_DISCOVERY_ACCESS_TOKEN") && env("IG_DISCOVERY_ACCOUNT_ID")
          ? "이 계정의 지표를 가져오지 못했어요."
          : "이 계정의 Instagram 지표를 조회할 수 없어요."),
  };
}

function busySearch(username: string): DiscoveryResponse {
  return {
    ok: false,
    username,
    error: "다른 조회가 진행 중이에요. 잠시 후 다시 시도해 주세요.",
    reason: "busy",
  };
}

function cachedResponse(
  cached: NonNullable<Awaited<ReturnType<typeof readDiscoveryAnalysis>>>,
): DiscoveryResponse {
  return {
    ok: true,
    result: cached.result,
    analysis: { analyzedAt: cached.analyzedAt, cached: true },
  };
}

async function cachedSearch(
  username: string,
): Promise<DiscoveryResponse | null> {
  const cached = await readDiscoveryAnalysis(username).catch(() => null);
  return cached ? cachedResponse(cached) : null;
}

async function pendingResult(
  result: PendingSearch["result"],
  username: string,
  refresh: boolean,
): Promise<DiscoveryResponse> {
  const resolved = await result;
  if (resolved) return resolved;
  const conflict = await readDiscoveryAnalysisConflict(username, refresh).catch(
    () => null,
  );
  if (conflict?.cached) return cachedResponse(conflict.cached);
  if (conflict?.running) return busySearch(username);
  return {
    ok: false,
    username,
    error: "조회 결과를 가져오지 못했어요. 잠시 후 다시 시도해 주세요.",
  };
}

async function lookupInstagram(
  username: string,
  onProgress?: DiscoveryProgressListener,
  { refresh = false }: { refresh?: boolean } = {},
): Promise<DiscoveryResponse> {
  if (!refresh) {
    const cached = await cachedSearch(username);
    if (cached) return cached;
  }
  const existing = pending.get(username);
  if (existing) {
    const response = pendingResult(existing.result, username, refresh);
    if (!onProgress) return response;
    if (existing.latest) {
      try {
        onProgress(existing.latest);
      } catch {
        /* Closed reader. */
      }
    }
    existing.listeners.add(onProgress);
    return response.finally(() => existing.listeners.delete(onProgress));
  }
  if (pending.size >= (browserLookupEnabled() ? 1 : 2)) {
    return busySearch(username);
  }
  const listeners = new Set<DiscoveryProgressListener>(
    onProgress ? [onProgress] : [],
  );
  const search: PendingSearch = {
    listeners,
    result: Promise.resolve()
      .then(async () => {
        const publish: DiscoveryProgressListener = (progress) => {
          const latest = search.latest;
          if (latest && stageOrder[progress.stage] < stageOrder[latest.stage])
            return;
          if (
            latest &&
            latest.stage === progress.stage &&
            latest.found === progress.found &&
            latest.measured === progress.measured &&
            latest.total === progress.total &&
            latest.retrying === progress.retrying
          )
            return;
          search.latest = progress;
          for (const listener of search.listeners) {
            try {
              listener(progress);
            } catch {
              /* A closed reader does not break the shared lookup. */
            }
          }
        };
        const leaseId = randomUUID();
        const claimed = await claimDiscoveryAnalysis(
          username,
          leaseId,
          refresh,
        ).catch(() => null);
        if (claimed === false) return null;
        let release = claimed === true;
        let knownPrivate = false;
        try {
          publish({ stage: "connecting" });
          const response = await resolveDiscovery(
            username,
            publish,
            Boolean(onProgress),
          );
          if (!response.ok) {
            knownPrivate = response.reason === "private";
            return response;
          }
          if (search.latest?.stage !== "summarizing")
            publish({ stage: "summarizing" });
          const analyzedAt = new Date().toISOString();
          const savedAt = release
            ? await saveDiscoveryAnalysis(
                username,
                leaseId,
                response.result,
              ).catch(() => null)
            : null;
          if (savedAt) release = false;
          return {
            ...response,
            analysis: { analyzedAt: savedAt ?? analyzedAt, cached: false },
          };
        } finally {
          if (release)
            await releaseDiscoveryAnalysis(
              username,
              leaseId,
              knownPrivate,
            ).catch(() => undefined);
        }
      })
      .finally(() => pending.delete(username)),
  };
  pending.set(username, search);
  return pendingResult(search.result, username, refresh);
}

export async function discoverInstagram(
  username: string,
  onProgress?: DiscoveryProgressListener,
  options?: { refresh?: boolean },
): Promise<DiscoveryResponse> {
  const response = await lookupInstagram(username, onProgress, options);
  if (!response.ok) return response;
  const { withDiscoveryBenchmark } =
    await import("./discovery-benchmark.server");
  return withDiscoveryBenchmark(response);
}
