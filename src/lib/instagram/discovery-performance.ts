import type { DiscoveryResult } from "./discovery";

export type DiscoveryPerformanceKind = "all" | "post" | "reel";

export type DiscoveryDistribution = {
  sample: number;
  mean: number | null;
  q1: number | null;
  median: number | null;
  q3: number | null;
  adjustedMean: number | null;
  excluded: number;
};

export type DiscoveryPerformance = {
  metrics: Record<"likes" | "comments" | "views", DiscoveryDistribution>;
  audience: {
    likesPerThousand: number | null;
    commentsPerThousand: number | null;
  };
  rop: number | null;
  ropSample: number;
};

export const MIN_OUTLIER_SAMPLE = 8;

function knownCount(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function divide(total: bigint, divisor: bigint): number {
  return Number(total / divisor) + Number(total % divisor) / Number(divisor);
}

// Type 7 ranks (n − 1) × p. Quarter steps let us classify fence edges exactly.
function quartileTimesFour(sorted: number[], quarter: 1 | 2 | 3): bigint {
  const rankTimesFour = (sorted.length - 1) * quarter;
  const index = Math.floor(rankTimesFour / 4);
  const weight = BigInt(rankTimesFour % 4);
  const lower = BigInt(sorted[index]);
  const upper = BigInt(sorted[index + 1] ?? sorted[index]);
  return lower * 4n + (upper - lower) * weight;
}

function describe(values: number[]): DiscoveryDistribution {
  const sample = values.length;
  if (!sample) {
    return {
      sample,
      mean: null,
      q1: null,
      median: null,
      q3: null,
      adjustedMean: null,
      excluded: 0,
    };
  }

  values.sort((a, b) => a - b);
  const lowerQuartile = quartileTimesFour(values, 1);
  const upperQuartile = quartileTimesFour(values, 3);
  const range = upperQuartile - lowerQuartile;
  // Both fences and observations are expressed in eighths. An IQR of zero
  // gives one shared fence, so only observations equal to it are retained.
  const lowerFence = 2n * lowerQuartile - 3n * range;
  const upperFence = 2n * upperQuartile + 3n * range;
  const canAdjust = sample >= MIN_OUTLIER_SAMPLE;
  let total = 0n;
  let adjustedTotal = 0n;
  let kept = 0;
  for (const value of values) {
    const count = BigInt(value);
    total += count;
    if (canAdjust && count * 8n >= lowerFence && count * 8n <= upperFence) {
      adjustedTotal += count;
      kept++;
    }
  }
  return {
    sample,
    mean: divide(total, BigInt(sample)),
    q1: divide(lowerQuartile, 4n),
    median: divide(quartileTimesFour(values, 2), 4n),
    q3: divide(upperQuartile, 4n),
    adjustedMean: kept ? divide(adjustedTotal, BigInt(kept)) : null,
    excluded: canAdjust ? sample - kept : 0,
  };
}

export function summarizeDiscoveryPerformance(
  result: DiscoveryResult,
  kind: DiscoveryPerformanceKind = "all",
): DiscoveryPerformance {
  const likes: number[] = [];
  const comments: number[] = [];
  const views: number[] = [];
  let reactionTotal = 0n;
  let ropSample = 0;
  for (const item of result.items) {
    if (kind !== "all" && item.kind !== kind) continue;
    const {
      likes: likesCount,
      comments: commentsCount,
      views: viewsCount,
    } = item;
    const likesKnown = knownCount(likesCount);
    const commentsKnown = knownCount(commentsCount);
    if (likesKnown) likes.push(likesCount);
    if (commentsKnown) comments.push(commentsCount);
    if (knownCount(viewsCount)) views.push(viewsCount);
    if (likesKnown && commentsKnown) {
      reactionTotal += BigInt(likesCount) + BigInt(commentsCount);
      ropSample++;
    }
  }

  const metrics = {
    likes: describe(likes),
    comments: describe(comments),
    views: describe(views),
  };
  const followers =
    knownCount(result.followers) && result.followers > 0
      ? result.followers
      : null;
  function perThousand(median: number | null): number | null {
    return followers === null || median === null
      ? null
      : (median / followers) * 1000;
  }
  return {
    metrics,
    audience: {
      likesPerThousand: perThousand(metrics.likes.median),
      commentsPerThousand: perThousand(metrics.comments.median),
    },
    rop:
      followers === null || !ropSample
        ? null
        : divide(reactionTotal, BigInt(ropSample) * BigInt(followers)),
    ropSample,
  };
}
