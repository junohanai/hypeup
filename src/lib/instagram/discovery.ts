import type { DiscoveryBenchmark } from "./discovery-benchmark";
export const DISCOVERY_QUERY_LENGTH = 240;
export const DISCOVERY_COMPARISON_LIMIT = 4;
export const DISCOVERY_BATCH_LIMIT = 5;
export const DISCOVERY_COMPARISON_GAP_MS = 2_200;

export type DiscoveryItem = {
  id: string;
  url: string;
  imageUrl: string | null;
  title?: string;
  kind: "post" | "reel";
  likes: number | null;
  comments: number | null;
  views: number | null;
};

export type DiscoveryResult = {
  source: "api" | "browser" | "lens";
  username: string;
  name?: string;
  avatarUrl: string | null;
  lensUsername?: string;
  followers: number | null;
  following: number | null;
  mediaCount: number | null;
  profileSample?: {
    collected: number;
    analyzed: number;
    totalApproximate?: boolean;
  };
  items: DiscoveryItem[];
  reelsUnavailable: boolean;
  coverage?: "complete" | "partial" | "portfolio";
};

export type DiscoveryAnalysis = {
  analyzedAt: string;
  cached: boolean;
};

export type DiscoveryResponse =
  | {
      ok: true;
      result: DiscoveryResult;
      analysis?: DiscoveryAnalysis;
      benchmark?: DiscoveryBenchmark;
    }
  | {
      ok: false;
      error: string;
      username?: string;
      reason?: "private" | "busy" | "restricted" | "rate_limited";
    };

export type DiscoveryProgress = {
  stage: "connecting" | "profile" | "collecting" | "summarizing";
  found?: number;
  measured?: number;
  total?: number | null;
  retrying?: boolean;
};

export type DiscoveryStreamEvent =
  | { type: "progress"; progress: DiscoveryProgress }
  | { type: "result"; response: DiscoveryResponse };

export type DiscoveryProgressListener = (progress: DiscoveryProgress) => void;

export function normalizeInstagramHandle(value: string): string | null {
  const input = value.trim();
  const profilePath =
    /^https:\/\/(?:www\.)?instagram\.com\/([a-z0-9_.]+)(?:\/reels)?\/?(?:[?#][^\s]*)?$/i.exec(
      input,
    );
  const handle = (profilePath?.[1] ?? input.replace(/^@/, "")).toLowerCase();
  return /^[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$/.test(handle) &&
    !handle.includes("..")
    ? handle
    : null;
}

export function instagramProfileUrl(handle: string): string {
  return `https://www.instagram.com/${encodeURIComponent(handle)}/`;
}

export function instagramImageUrl(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

const countNumber = String.raw`[\d][\d,]*(?:\.\d+)?(?:\s*[kmb천만억])?`;
const multipliers: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
  천: 1_000,
  만: 10_000,
  억: 100_000_000,
};

export function readUiCount(text: string | null | undefined): number | null {
  const match = /^(\d+(?:,\d{3})*(?:\.\d+)?)\s*([kmb천만억])?$/i.exec(
    text?.trim() ?? "",
  );
  if (!match) return null;
  const value = Math.round(
    Number(match[1].replaceAll(",", "")) *
      (multipliers[match[2]?.toLowerCase()] ?? 1),
  );
  return Number.isSafeInteger(value) ? value : null;
}

export function readLabeledCountSample(text: string, label: RegExp) {
  const units = `(?:${label.source})(?![a-z])`;
  const number = `(${countNumber})(?![\\d.])`;
  const preceding = new RegExp(`(?:^|[^\\d.,])${number}\\s*${units}`, "i");
  const following = new RegExp(`${units}\\s*[:：]?\\s*${number}`, "i");
  const raw = preceding.exec(text)?.[1] ?? following.exec(text)?.[1] ?? "";
  const count = readUiCount(raw);
  return count === null
    ? null
    : { count, approximate: /[kmb천만억]$/i.test(raw.trim()) };
}

export function readLabeledCount(text: string, label: RegExp): number | null {
  return readLabeledCountSample(text, label)?.count ?? null;
}
